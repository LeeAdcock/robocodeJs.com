import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

// Matchmaking eligibility against a real pg-mem database, because the rule under
// test lives in the SQL's WHERE clause.
vi.mock('../src/util/db', async () => {
  const { newDb } = await import('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { default: new Pool() };
});

import pool from '../src/util/db';
import appService from '../src/services/AppService';

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT = new Date(Date.now() - DAY_MS);
const STALE = new Date(Date.now() - 200 * DAY_MS);

let seq = 0;
const uuid = () => {
  seq += 1;
  return `aaaaaaaa-0000-0000-0000-${String(seq).padStart(12, '0')}`;
};

const addUser = async (lastActiveAt = RECENT) => {
  const id = uuid();
  await pool.query({
    text: 'INSERT INTO account(id, name, lastActiveAt, createdTimestamp) VALUES($1,$2,$3,$4)',
    values: [id, 'Owner', lastActiveAt, STALE],
  });
  return id;
};

const addApp = async (
  userId: string,
  rating: number,
  updated: Date,
  broken = false
) => {
  const id = uuid();
  await pool.query({
    text: 'INSERT INTO app(id, userId, name, source, rating, ratingGames, ratingWins, broken, updatedTimestamp) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    values: [id, userId, 'Bot', '// code', rating, 10, 5, broken, updated],
  });
  return id;
};

const poolIds = async () =>
  (await appService.getLadderCandidates()).map((c) => c.appId);

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account (
      id UUID PRIMARY KEY, name text, picture text, email text,
      lastActiveAt timestamp, createdTimestamp timestamp)`);
});

beforeEach(async () => {
  await pool.query('DELETE FROM app');
  await pool.query('DELETE FROM account');
});

describe('AppService.getLadderCandidates eligibility', () => {
  it('works with an empty board', async () => {
    expect(await poolIds()).toEqual([]);
  });

  it('keeps an unedited app in the pool at rank 10 but not at rank 11', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 11; i++)
      ids.push(await addApp(await addUser(), 2000 - i, STALE));

    expect((await poolIds()).sort()).toEqual(ids.slice(0, 10).sort());
  });

  it('keeps a top-10 app whose owner is inactive', async () => {
    const id = await addApp(await addUser(STALE), 2000, STALE);
    expect(await poolIds()).toEqual([id]);
  });

  it("drops an inactive owner's recently edited app outside the top 10", async () => {
    for (let i = 0; i < 10; i++) await addApp(await addUser(), 2000 - i, STALE);
    const id = await addApp(await addUser(STALE), 1000, RECENT);
    expect(await poolIds()).not.toContain(id);
  });

  it('still drops a broken app, however highly rated', async () => {
    await addApp(await addUser(), 2000, STALE, true);
    expect(await poolIds()).toEqual([]);
  });

  it("does not keep an owner's 4th bot, which the board does not rank", async () => {
    const owner = await addUser();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await addApp(owner, 2000 - i, STALE));

    expect((await poolIds()).sort()).toEqual(ids.slice(0, 3).sort());
  });

  it('keeps recently edited apps regardless of rank', async () => {
    for (let i = 0; i < 10; i++) await addApp(await addUser(), 2000 - i, STALE);
    const fresh = await addApp(await addUser(), 1000, RECENT);
    expect(await poolIds()).toContain(fresh);
  });
});
