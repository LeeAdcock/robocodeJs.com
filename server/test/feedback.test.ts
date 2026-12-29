import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// Player feedback end to end against pg-mem: the submit route, then the admin
// routes that read and triage it.
vi.mock('../src/util/db', async () => {
  const { newDb } = await import('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { default: new Pool() };
});
// The acting user comes from a test header, with the real gate semantics.
vi.mock('../src/middleware/auth', () => ({
  default:
    (required: boolean) =>
    (
      req: { headers: Record<string, string>; user?: unknown },
      res: { status: (n: number) => { json: (b: unknown) => void } },
      next: () => void
    ) => {
      const id = req.headers['x-test-user'];
      if (id)
        req.user = {
          getId: () => id,
          getEmail: () =>
            id === '11111111-1111-1111-1111-111111111111'
              ? 'alice@x.com'
              : 'bob@x.com',
        };
      else if (required) {
        res.status(401).json({ error: 'Sign in required.' });
        return;
      }
      next();
    },
}));
vi.mock('../src/services/AdminService', () => ({ default: {} }));
vi.mock('../src/services/LadderService', () => ({ default: {} }));
vi.mock('../src/services/RankedMatchService', () => ({ default: {} }));
vi.mock('../src/util/metrics', () => ({ collectMetrics: vi.fn() }));

import pool from '../src/util/db';
import feedbackRouter from '../src/api/feedback';
import adminRouter from '../src/api/admin';
import { MAX_FEEDBACK_LENGTH } from '../src/util/limits';
import { VERSION } from '../src/util/version';
import { logger } from '../src/util/logger';

const ALICE = '11111111-1111-1111-1111-111111111111'; // the admin
const BOB = '22222222-2222-2222-2222-222222222222';
const APP = 'aaaaaaaa-0000-0000-0000-000000000001';

const server = express();
server.use(express.json());
server.use(feedbackRouter);
server.use(adminRouter);
server.use((_req, res) => {
  res.type('html').send('shell');
});

const send = (body: object, user: string | null = BOB) => {
  const r = request(server).post('/api/feedback').set('User-Agent', 'UA/1');
  if (user) r.set('x-test-user', user);
  return r.send(body);
};
const list = (query = '') =>
  request(server).get(`/api/admin/feedback${query}`).set('x-test-user', ALICE);
const setStatus = (id: string, status: unknown, user = ALICE) =>
  request(server)
    .post(`/api/admin/feedback/${id}/status`)
    .set('x-test-user', user)
    .send({ status });

beforeAll(async () => {
  process.env.ADMIN_EMAILS = 'alice@x.com';
  await pool.query(
    'CREATE TABLE account (id UUID PRIMARY KEY, name text, email text)'
  );
  await pool.query({
    text: 'INSERT INTO account(id, name, email) VALUES($1,$2,$3)',
    values: [BOB, 'Bob', 'bob@x.com'],
  });
});
beforeEach(async () => {
  await pool.query('DELETE FROM feedback');
});

describe('POST /api/feedback', () => {
  it('requires sign-in', async () => {
    expect((await send({ kind: 'bug', message: 'x' }, null)).status).toBe(401);
  });

  it('stores the message with its context, authored by the session user', async () => {
    const res = await send({
      kind: 'bug',
      message: '  line one\r\nline two\u0000  ',
      contactOk: true,
      page: `/user/${BOB}/app/${APP}?token=secret#frag`,
      appId: APP,
      userId: ALICE,
    });
    expect(res.status).toBe(201);
    const { items } = (await list()).body;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: res.body.id,
      userId: BOB,
      userName: 'Bob',
      email: 'bob@x.com',
      kind: 'bug',
      message: 'line one\nline two',
      page: `/user/${BOB}/app/${APP}`,
      appId: APP,
      version: VERSION,
      userAgent: 'UA/1',
      status: 'new',
    });
  });

  it.each([
    ['an unknown kind', { kind: 'rant', message: 'x' }],
    ['a missing kind', { message: 'x' }],
    ['a blank message', { kind: 'bug', message: ' \n ' }],
    ['a non-string message', { kind: 'bug', message: { a: 1 } }],
    [
      'an over-long message',
      { kind: 'bug', message: 'x'.repeat(MAX_FEEDBACK_LENGTH + 1) },
    ],
  ])('rejects %s', async (_name, body) => {
    expect((await send(body)).status).toBe(400);
    expect((await list()).body.items).toHaveLength(0);
  });

  it('drops malformed context rather than refusing the feedback', async () => {
    const res = await send({
      kind: 'idea',
      message: 'x',
      page: 'https://evil.example',
      appId: 'nope',
      contactOk: 'yes',
    });
    expect(res.status).toBe(201);
    expect((await list()).body.items[0]).toMatchObject({
      page: null,
      appId: null,
      contactOk: false,
    });
  });

  it('logs the submission without the message', async () => {
    const info = vi.spyOn(logger, 'info');
    await send({ kind: 'bug', message: 'very private words' });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'feedback.submitted', userId: BOB }),
      expect.any(String)
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain('private words');
    info.mockRestore();
  });
});

describe('admin feedback', () => {
  it('is invisible to a non-admin', async () => {
    const { id } = (await send({ kind: 'bug', message: 'x' })).body;
    const read = await request(server)
      .get('/api/admin/feedback')
      .set('x-test-user', BOB);
    expect(read.text).toBe('shell');
    expect((await setStatus(id, 'done', BOB)).text).toBe('shell');
    expect((await list()).body.counts).toEqual({
      new: 1,
      done: 0,
      archived: 0,
    });
  });

  it("withholds the sender's email unless they agreed to contact", async () => {
    await send({ kind: 'bug', message: 'x' });
    const res = await list();
    expect(res.body.items[0].email).toBeNull();
    expect(res.text).not.toContain('bob@x.com');
  });

  it('lists newest first', async () => {
    for (const message of ['first', 'second', 'third']) {
      await send({ kind: 'idea', message });
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (await list()).body.items.map((i: { message: string }) => i.message)
    ).toEqual(['third', 'second', 'first']);
  });

  it('moves feedback between statuses', async () => {
    const { id } = (await send({ kind: 'bug', message: 'x' })).body;
    expect((await setStatus(id, 'done')).body).toEqual({ id, status: 'done' });
    expect((await list()).body.items).toHaveLength(0);
    const done = (await list('?status=done')).body;
    expect(done.items[0].id).toBe(id);
    expect(done.counts).toEqual({ new: 0, done: 1, archived: 0 });
  });

  it('rejects an unknown status or id', async () => {
    const { id } = (await send({ kind: 'bug', message: 'x' })).body;
    expect((await setStatus(id, 'binned')).status).toBe(400);
    expect((await setStatus('nope', 'done')).status).toBe(404);
    expect((await setStatus(APP, 'done')).status).toBe(404);
  });
});
