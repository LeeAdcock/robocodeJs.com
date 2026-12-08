import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../src/services/UserService', () => ({
  default: { setEmailDigest: vi.fn() },
}));

import userService from '../src/services/UserService';
import emailRouter from '../src/api/email';
import {
  sesTransport,
  unsubscribeToken,
  verifyUnsubscribeToken,
  unsubscribeApiUrl,
  unsubscribePageUrl,
} from '../src/util/email';

const setEmailDigest = vi.mocked(userService.setEmailDigest);
const USER = '11111111-1111-1111-1111-111111111111';

beforeEach(() => {
  process.env.EMAIL_UNSUBSCRIBE_SECRET = 'test-secret';
  process.env.EMAIL_FROM = 'RobocodeJs <news@robocodejs.com>';
  setEmailDigest.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  delete process.env.EMAIL_UNSUBSCRIBE_SECRET;
  delete process.env.EMAIL_FROM;
});

describe('unsubscribe tokens', () => {
  it('verifies its own token and rejects tampering', () => {
    const t = unsubscribeToken(USER);
    expect(verifyUnsubscribeToken(USER, t)).toBe(true);
    expect(verifyUnsubscribeToken(USER, t.slice(1))).toBe(false);
    expect(verifyUnsubscribeToken('someone-else', t)).toBe(false);
    expect(verifyUnsubscribeToken(USER, undefined)).toBe(false);
    expect(verifyUnsubscribeToken([USER], t)).toBe(false);
  });

  it('depends on the secret', () => {
    const t = unsubscribeToken(USER);
    process.env.EMAIL_UNSUBSCRIBE_SECRET = 'rotated';
    expect(verifyUnsubscribeToken(USER, t)).toBe(false);
  });

  it('rejects everything when no secret is configured', () => {
    const t = unsubscribeToken(USER);
    delete process.env.EMAIL_UNSUBSCRIBE_SECRET;
    expect(verifyUnsubscribeToken(USER, t)).toBe(false);
  });

  it('builds a confirm-page link for the body and an API link for the header', () => {
    expect(unsubscribePageUrl(USER)).toMatch(/\/unsubscribe\?u=.+&t=.+/);
    expect(unsubscribeApiUrl(USER)).toMatch(
      /\/api\/email\/unsubscribe\?u=.+&t=.+/
    );
  });
});

describe('sesTransport', () => {
  it('sends text + HTML with one-click unsubscribe headers', async () => {
    const send = vi.fn().mockResolvedValue({});
    await sesTransport({ send } as never).send({
      to: 'ada@example.test',
      subject: 'Hi',
      text: 'plain',
      html: '<p>html</p>',
      listUnsubscribeUrl:
        'https://robocodejs.com/api/email/unsubscribe?u=1&t=2',
    });
    const input = send.mock.calls[0][0].input;
    expect(input.FromEmailAddress).toBe('RobocodeJs <news@robocodejs.com>');
    expect(input.Destination.ToAddresses).toEqual(['ada@example.test']);
    expect(input.Content.Simple.Body.Text.Data).toBe('plain');
    expect(input.Content.Simple.Body.Html.Data).toBe('<p>html</p>');
    expect(input.Content.Simple.Headers).toEqual([
      {
        Name: 'List-Unsubscribe',
        Value: '<https://robocodejs.com/api/email/unsubscribe?u=1&t=2>',
      },
      { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
    ]);
  });

  it('refuses to build without a From address', () => {
    delete process.env.EMAIL_FROM;
    expect(() => sesTransport({ send: vi.fn() } as never)).toThrow(
      /EMAIL_FROM/
    );
  });
});

describe('POST /api/email/unsubscribe and /resubscribe', () => {
  const app = express().use(emailRouter);
  const qs = () => ({ u: USER, t: unsubscribeToken(USER) });

  it('turns the digest off with a valid link (RFC 8058 one-click body included)', async () => {
    const res = await request(app)
      .post('/api/email/unsubscribe')
      .query(qs())
      .type('form')
      .send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
    expect(setEmailDigest).toHaveBeenCalledWith(USER, false);
  });

  it('turns it back on', async () => {
    const res = await request(app).post('/api/email/resubscribe').query(qs());
    expect(res.status).toBe(200);
    expect(setEmailDigest).toHaveBeenCalledWith(USER, true);
  });

  it('404s a bad token without touching the account', async () => {
    const res = await request(app)
      .post('/api/email/unsubscribe')
      .query({ u: USER, t: 'forged' });
    expect(res.status).toBe(404);
    expect(setEmailDigest).not.toHaveBeenCalled();
  });

  it('404s a valid token for a missing account the same way', async () => {
    setEmailDigest.mockResolvedValue(false);
    const res = await request(app).post('/api/email/unsubscribe').query(qs());
    expect(res.status).toBe(404);
  });

  it('never changes anything on GET (mail scanners follow links)', async () => {
    const res = await request(app).get('/api/email/unsubscribe').query(qs());
    expect(res.status).toBe(404);
    expect(setEmailDigest).not.toHaveBeenCalled();
  });
});
