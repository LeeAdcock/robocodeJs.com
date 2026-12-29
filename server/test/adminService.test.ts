import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

// AdminService (GitHub #469) against a real pg-mem database, not a mocked pool:
// what matters is that its SQL actually runs on the dev/test engine (no FILTER,
// window functions or length()) and that the aggregates come out right. The
// tables mirror the services' own DDL, trimmed to the columns read here, except
// ranked_match, which RankedMatchService creates itself on import.
vi.mock('../src/util/db', async () => {
  const { newDb } = await import('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { default: new Pool() };
});

import pool from '../src/util/db';
import adminService, {
  ADMIN_TOURNAMENTS_LIMIT,
} from '../src/services/AdminService';
// Imported for its DDL too: the tournament tables here are the real ones.
import tournamentService from '../src/services/TournamentService';
import rankedMatchService from '../src/services/RankedMatchService';
import { DEMO_USER_ID } from '../src/types/user';
import { STARTER_BOTS } from '../src/util/starterBots';

const NOW = new Date('2026-10-31T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const ALICE_ARENA = 'aaaaaaaa-0000-0000-0000-000000000001';
const app = (n: number) => `bbbbbbbb-0000-0000-0000-00000000000${n}`;

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE account (id UUID PRIMARY KEY, name text, picture text, email text,
      lastActiveAt timestamp, createdTimestamp timestamp default CURRENT_TIMESTAMP);
    CREATE TABLE app (id UUID PRIMARY KEY, userId UUID, source text default '', name text,
      deleted boolean default false, rating real default 1500, ratingGames integer default 0,
      ratingWins integer default 0, broken boolean default false, isPublic boolean default false,
      createdTimestamp timestamp default CURRENT_TIMESTAMP, updatedTimestamp timestamp default CURRENT_TIMESTAMP);
    CREATE TABLE arena (id UUID PRIMARY KEY, userId UUID, createdTimestamp timestamp default CURRENT_TIMESTAMP);
    CREATE TABLE arena_member (arenaId UUID, appId UUID, enabled BOOLEAN NOT NULL DEFAULT true,
      PRIMARY KEY (arenaId, appId));
    CREATE TABLE identity (userId UUID, source text, sourceId text,
      createdTimestamp timestamp default CURRENT_TIMESTAMP, PRIMARY KEY (source, sourceId));
    CREATE TABLE oauth_client (clientId text PRIMARY KEY, info text);
    CREATE TABLE oauth_token (tokenHash text PRIMARY KEY, userId UUID, clientId text, kind text,
      expiresAt bigint, createdTimestamp timestamp default CURRENT_TIMESTAMP);
    CREATE TABLE achievement (userId UUID, achievementId text, appId UUID,
      unlockedTimestamp timestamp default CURRENT_TIMESTAMP, PRIMARY KEY (userId, achievementId));
    CREATE TABLE user_counter (userId UUID, counter text, value bigint default 0, PRIMARY KEY (userId, counter));
  `);

  const q = (text: string, values: unknown[]) => pool.query({ text, values });
  // Alice: active, edited one app; Bob: signed up yesterday, starters only.
  await q(
    'INSERT INTO account(id, name, email, lastActiveAt, createdTimestamp) VALUES ($1,$2,$3,$4,$5)',
    [ALICE, 'Alice', 'alice@x', daysAgo(0.5), daysAgo(20)]
  );
  await q(
    'INSERT INTO account(id, name, email, lastActiveAt, createdTimestamp) VALUES ($1,$2,$3,$4,$5)',
    [BOB, 'Bob', 'bob@x', null, daysAgo(1.5)]
  );
  await q('INSERT INTO account(id, name, createdTimestamp) VALUES ($1,$2,$3)', [
    DEMO_USER_ID,
    'Demo',
    daysAgo(0.1),
  ]);

  const starter = STARTER_BOTS[0].source;
  await q(
    'INSERT INTO app(id, userId, name, source, updatedTimestamp, broken) VALUES ($1,$2,$3,$4,$5,$6)',
    [app(1), ALICE, 'Mine', '// my code', daysAgo(2), true]
  );
  await q(
    'INSERT INTO app(id, userId, name, source, updatedTimestamp) VALUES ($1,$2,$3,$4,$5)',
    [app(2), ALICE, 'Seed', starter, daysAgo(20)]
  );
  await q(
    'INSERT INTO app(id, userId, name, source, deleted) VALUES ($1,$2,$3,$4,true)',
    [app(3), ALICE, 'Gone', '// x']
  );
  await q(
    'INSERT INTO app(id, userId, name, source, updatedTimestamp) VALUES ($1,$2,$3,$4,$5)',
    [app(4), BOB, 'Seed', starter, daysAgo(1.5)]
  );
  await q('INSERT INTO app(id, userId, name, source) VALUES ($1,$2,$3,$4)', [
    app(5),
    DEMO_USER_ID,
    'Demo',
    '// demo',
  ]);

  await q('INSERT INTO arena(id, userId) VALUES ($1,$2)', [ALICE_ARENA, ALICE]);
  await q(
    'INSERT INTO arena_member(arenaId, appId, enabled) VALUES ($1,$2,true),($1,$3,false)',
    [ALICE_ARENA, app(1), app(2)]
  );
  await q('INSERT INTO identity(userId, source, sourceId) VALUES ($1,$2,$3)', [
    ALICE,
    'google',
    'g-alice',
  ]);
  await q('INSERT INTO oauth_client(clientId, info) VALUES ($1,$2)', [
    'c1',
    JSON.stringify({ client_name: 'VS Code', client_secret: 'shh' }),
  ]);
  const future = NOW.getTime() + 86_400_000;
  await q(
    'INSERT INTO oauth_token(tokenHash, userId, clientId, kind, expiresAt) VALUES ($1,$2,$3,$4,$5)',
    ['h1', ALICE, 'c1', 'refresh', future]
  );
  await q(
    'INSERT INTO oauth_token(tokenHash, userId, clientId, kind, expiresAt) VALUES ($1,$2,$3,$4,$5)',
    ['h2', ALICE, 'c1', 'access', future]
  );
  await q(
    'INSERT INTO oauth_token(tokenHash, userId, clientId, kind, expiresAt) VALUES ($1,$2,$3,$4,$5)',
    ['h3', BOB, 'c1', 'refresh', NOW.getTime() - 1]
  );
  await q('INSERT INTO achievement(userId, achievementId) VALUES ($1,$2)', [
    ALICE,
    'first-blood',
  ]);
  await q(
    'INSERT INTO user_counter(userId, counter, value) VALUES ($1,$2,$3)',
    [ALICE, 'kills', 7]
  );
});

describe('AdminService (pg-mem)', () => {
  it('overview counts people, not the demo account', async () => {
    const o = await adminService.overview(NOW);
    expect(o.users).toEqual({
      total: 2,
      signups: { day: 0, week: 1, month: 2 },
      active: { day: 1, week: 1, month: 1 },
    });
    expect(o.apps).toEqual({ total: 3, updatedWeek: 2 });
    expect(o.arenas).toEqual({ total: 1 });
    // Only Alice holds a live refresh token; Bob's has expired.
    expect(o.mcp).toEqual({ users: 1 });
  });

  it('users() folds per-user aggregates, telling edited apps from starters', async () => {
    const users = await adminService.users(NOW);
    const byId = Object.fromEntries(users.map((u) => [u.id, u]));
    expect(Object.keys(byId).sort()).toEqual([ALICE, BOB]);
    expect(byId[ALICE]).toEqual(
      expect.objectContaining({
        apps: 2,
        editedApps: 1,
        arenas: 1,
        mcpClients: 1,
        email: 'alice@x',
      })
    );
    expect(byId[BOB]).toEqual(
      expect.objectContaining({
        apps: 1,
        editedApps: 0,
        arenas: 0,
        mcpClients: 0,
        lastActiveAt: null,
      })
    );
  });

  it('userDetail() returns metadata only: no source, token hash or client secret', async () => {
    const d = await adminService.userDetail(ALICE, NOW);
    expect(d).toBeDefined();
    expect(d!.apps.map((a) => [a.name, a.starter, a.broken]).sort()).toEqual([
      ['Mine', false, true],
      ['Seed', true, false],
    ]);
    expect(d!.arenas).toEqual([
      expect.objectContaining({
        id: ALICE_ARENA,
        members: 2,
        enabledMembers: 1,
      }),
    ]);
    expect(d!.identities.map((i) => i.source)).toEqual(['google']);
    expect(d!.achievements.map((a) => a.id)).toEqual(['first-blood']);
    expect(d!.counters).toEqual({ kills: 7 });
    expect(d!.tokens.map((t) => [t.clientName, t.kind]).sort()).toEqual([
      ['VS Code', 'access'],
      ['VS Code', 'refresh'],
    ]);

    const json = JSON.stringify(d);
    expect(json).not.toContain('// my code');
    expect(json).not.toContain(STARTER_BOTS[0].source.slice(0, 40));
    expect(json).not.toContain('shh');
    expect(json).not.toContain('"h1"');
  });

  describe('personal tournaments', () => {
    const CAROL = '33333333-3333-3333-3333-333333333333';
    const t = (n: number) =>
      `eeeeeeee-0000-0000-0000-${String(n).padStart(12, '0')}`;
    const tournament = (
      id: string,
      name: string,
      owner: string,
      created: Date,
      endsAt: Date | null = null
    ) =>
      pool.query({
        text: 'INSERT INTO tournament(id, name, ownerUserId, createdTimestamp, endsAt) VALUES ($1,$2,$3,$4,$5)',
        values: [id, name, owner, created, endsAt],
      });

    beforeEach(async () => {
      await pool.query('DELETE FROM tournament_member');
      await pool.query('DELETE FROM tournament');
    });

    const seed = async () => {
      // Alice: one current, one ended (which she has left). Bob: one ended,
      // joined by Alice. Carol: one neither of them is in.
      await tournament(t(1), 'Current', ALICE, daysAgo(2), daysAgo(-5));
      await tournament(t(2), 'Old', ALICE, daysAgo(20), daysAgo(1));
      await tournament(t(3), 'Bobs', BOB, daysAgo(1), daysAgo(0.5));
      await tournament(t(4), 'Other', CAROL, daysAgo(60));
      await tournamentService.join(t(1), ALICE);
      await tournamentService.join(t(1), BOB);
      await tournamentService.join(t(1), CAROL);
      await tournamentService.join(t(2), BOB);
      await tournamentService.join(t(3), ALICE);
      await tournamentService.join(t(3), BOB);
      await tournamentService.join(t(4), CAROL);
    };

    it('overview() counts tournaments, creators and memberships', async () => {
      await seed();
      await tournament(t(5), 'Demo', DEMO_USER_ID, daysAgo(1));
      await tournamentService.join(t(5), DEMO_USER_ID);
      expect((await adminService.overview(NOW)).tournaments).toEqual({
        total: 4,
        created: { week: 2, month: 3 },
        creators: 3,
        ended: 2,
        memberships: 7,
        joinedByOthers: 4,
      });
      // Deleting leaves nothing to count, which is why the UI says so.
      await tournamentService.delete(t(1));
      expect((await adminService.overview(NOW)).tournaments).toMatchObject({
        total: 3,
        created: { week: 1, month: 2 },
        memberships: 4,
      });
    });

    it('overview() is all zeros with no tournaments', async () => {
      expect((await adminService.overview(NOW)).tournaments).toEqual({
        total: 0,
        created: { week: 0, month: 0 },
        creators: 0,
        ended: 0,
        memberships: 0,
        joinedByOthers: 0,
      });
    });

    it('userDetail() lists created before joined, and only their own', async () => {
      await seed();
      const d = (await adminService.userDetail(ALICE, NOW))!;
      expect(d.tournamentsTruncated).toBe(false);
      expect(d.tournaments).toEqual([
        {
          id: t(1),
          name: 'Current',
          createdTimestamp: daysAgo(2).toISOString(),
          endsAt: daysAgo(-5).toISOString(),
          ended: false,
          isOwner: true,
          joined: true,
          members: 3,
        },
        expect.objectContaining({
          id: t(2),
          ended: true,
          isOwner: true,
          joined: false, // created it, then left
          members: 1,
        }),
        // Newer than both of hers, but joined ones come after created ones.
        expect.objectContaining({
          id: t(3),
          ended: true,
          isOwner: false,
          joined: true,
          members: 2,
        }),
      ]);
    });

    it('userDetail() is an empty list for a user with none', async () => {
      await tournament(t(4), 'Other', CAROL, daysAgo(60));
      const d = (await adminService.userDetail(BOB, NOW))!;
      expect(d.tournaments).toEqual([]);
      expect(d.tournamentsTruncated).toBe(false);
    });

    it('writes nothing: an ended tournament’s final board stays unset', async () => {
      await seed();
      const query = vi.spyOn(pool, 'query');
      await adminService.overview(NOW);
      await adminService.userDetail(ALICE, NOW);
      const sql = query.mock.calls.map(
        ([q]) => (q as unknown as { text: string }).text
      );
      query.mockRestore();
      expect(sql.length).toBeGreaterThan(0);
      for (const s of sql) expect(s).toMatch(/^\s*SELECT/);
      expect((await tournamentService.get(t(3)))!.finalBoard).toBeNull();
    });

    it('bounds the list, keeping created ones, in a fixed number of queries', async () => {
      await tournament(t(0), 'Mine', ALICE, daysAgo(90));
      for (let i = 1; i <= ADMIN_TOURNAMENTS_LIMIT; i++) {
        await tournament(t(i), `T${i}`, BOB, daysAgo(i / 10));
        await tournamentService.join(t(i), ALICE);
      }
      const query = vi.spyOn(pool, 'query');
      const d = (await adminService.userDetail(ALICE, NOW))!;
      const n = query.mock.calls.filter(([q]) =>
        (q as unknown as { text: string }).text.includes('tournament')
      ).length;
      query.mockRestore();
      expect(n).toBe(2);
      expect(d.tournaments).toHaveLength(ADMIN_TOURNAMENTS_LIMIT);
      expect(d.tournamentsTruncated).toBe(true);
      expect(d.tournaments[0].id).toBe(t(0));
    });
  });

  it('userDetail() is undefined for an unknown user or the demo account', async () => {
    expect(
      await adminService.userDetail('99999999-9999-9999-9999-999999999999', NOW)
    ).toBeUndefined();
    expect(await adminService.userDetail(DEMO_USER_ID, NOW)).toBeUndefined();
  });

  it('signupsByDay() zero-fills UTC days, oldest first', async () => {
    const days = await adminService.signupsByDay(3, NOW);
    expect(days).toEqual([
      { date: '2026-10-29', count: 0 },
      { date: '2026-10-30', count: 1 }, // Bob, 1.5 days before noon on the 31st
      { date: '2026-10-31', count: 0 },
    ]);
  });

  it('ladderApps() lists live non-demo apps with eligibility inputs', async () => {
    const apps = await adminService.ladderApps();
    const byName = Object.fromEntries(
      apps.map((a) => [`${a.ownerName}/${a.name}`, a])
    );
    expect(Object.keys(byName).sort()).toEqual([
      'Alice/Mine',
      'Alice/Seed',
      'Bob/Seed',
    ]);
    expect(byName['Alice/Mine']).toEqual(
      expect.objectContaining({ broken: true, starter: false, empty: false })
    );
    expect(byName['Bob/Seed']).toEqual(
      expect.objectContaining({ starter: true })
    );
    // Bob was never active, so his signup stands in for activity.
    expect(byName['Bob/Seed'].ownerActiveAt).toBe(daysAgo(1.5).toISOString());
    expect(JSON.stringify(apps)).not.toContain('// my code');
  });

  it('appSource() returns one app with its source and owner, deleted ones included', async () => {
    const mine = await adminService.appSource(app(1));
    expect(mine).toMatchObject({
      id: app(1),
      name: 'Mine',
      userId: ALICE,
      ownerName: 'Alice',
      ownerEmail: 'alice@x',
      deleted: false,
      isPublic: false,
      broken: true,
      source: '// my code',
      updatedTimestamp: daysAgo(2).toISOString(),
    });
    // A fault in the logs can outlive the app, so deleted apps stay readable.
    expect(await adminService.appSource(app(3))).toMatchObject({
      deleted: true,
      source: '// x',
    });
    expect(
      await adminService.appSource('dddddddd-0000-0000-0000-000000000000')
    ).toBeUndefined();
  });

  it('outcomesSince() tells unrated matches from rated wins and draws', async () => {
    const m = (n: number) => `cccccccc-0000-0000-0000-00000000000${n}`;
    const ins = (
      id: string,
      winner: string | null,
      dA: number,
      dB: number,
      at: Date
    ) =>
      pool.query({
        text: 'INSERT INTO ranked_match(id, appA, appB, winnerId, deltaA, deltaB, createdTimestamp) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        values: [id, app(1), app(4), winner, dA, dB, at],
      });
    await ins(m(1), app(1), 12, -12, daysAgo(0.01)); // rated win
    await ins(m(2), null, 3, -3, daysAgo(0.02)); // rated draw (ratings moved)
    await ins(m(3), null, 0, 0, daysAgo(0.03)); // unrated (timeout)
    await ins(m(4), null, 0, 0, daysAgo(3)); // outside the window

    expect(await rankedMatchService.outcomesSince(daysAgo(1))).toEqual({
      total: 3,
      unrated: 1,
    });
    expect(await rankedMatchService.outcomesSince(NOW)).toEqual({
      total: 0,
      unrated: 0,
    });
  });

  it('unratedCountsByApp() counts only void matches, on both sides (pg-mem)', async () => {
    // From outcomesSince above: m1 rated win, m2 rated draw, m3/m4 unrated —
    // all app(1) vs app(4).
    const counts = await rankedMatchService.unratedCountsByApp();
    expect(counts.get(app(1))).toBe(2);
    expect(counts.get(app(4))).toBe(2);
    expect(counts.has(app(2))).toBe(false);
  });

  it('resetAppLadder() clears broken and the app’s match history, keeping its rating', async () => {
    // outcomesSince above left four app(1)-vs-app(4) rows; app(1) is broken.
    const before = await adminService.appSource(app(1));
    expect(before).toMatchObject({ broken: true, ladderMatches: 4 });

    expect(await adminService.resetAppLadder(app(1))).toEqual({
      appId: app(1),
      userId: ALICE,
      wasBroken: true,
      matchesCleared: 4,
    });
    const after = await adminService.appSource(app(1));
    expect(after).toMatchObject({
      broken: false,
      ladderMatches: 0,
      rating: before!.rating,
      ratingGames: before!.ratingGames,
      // Not an edit: the "code changed" timestamp is untouched.
      updatedTimestamp: before!.updatedTimestamp,
    });
    // The opponent's history went with it (it was the same rows).
    expect((await adminService.appSource(app(4)))!.ladderMatches).toBe(0);

    // Deleted and unknown apps are refused.
    expect(await adminService.resetAppLadder(app(3))).toBeUndefined();
    expect(
      await adminService.resetAppLadder('dddddddd-0000-0000-0000-000000000000')
    ).toBeUndefined();
  });
});
