import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// End to end over a real (in-memory) Postgres: the digest's own SQL in
// DigestService, the board query in AppService, and the run/send claims that
// keep overlapping instances from emailing anyone twice. Only the email
// transport and the anniversary re-evaluation are faked.
vi.mock('../src/util/db', async () => {
  const { newDb } = await import('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { default: new Pool() };
});
vi.mock('../src/util/awardAchievements', () => ({
  evaluateAccountAchievements: vi.fn().mockResolvedValue([]),
}));

import pool from '../src/util/db';
import appService from '../src/services/AppService';
import { WelcomeEmailService } from '../src/services/WelcomeEmailService';
import { evaluateAccountAchievements } from '../src/util/awardAchievements';
import {
  WeeklyDigestService,
  DigestConfig,
} from '../src/services/WeeklyDigestService';
import type { OutboundEmail } from '../src/util/email';

const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CAROL = '33333333-3333-3333-3333-333333333333';
const BOB_APP = 'bbbbbbbb-0000-0000-0000-000000000001';
const CAROL_APP = 'cccccccc-0000-0000-0000-000000000001';

const CONFIG: DigestConfig = {
  schedule: { dayOfWeek: 4, hourUtc: 19 },
  thresholds: { ratingGain: 50, rankGain: 3 },
  checkIntervalMs: 60_000,
  maxLateMs: 24 * 60 * 60 * 1000,
  leaseMs: 30 * 60 * 1000,
  sendGapMs: 0,
  inactiveDays: 60,
  inactiveMaxDays: 90,
};

// Thursdays.
const WEEK1 = new Date('2026-12-10T19:05:00Z');
const WEEK2 = new Date('2026-12-17T19:05:00Z');

let now = WEEK1;
let outbox: OutboundEmail[] = [];
const transport = {
  send: vi.fn(async (e: OutboundEmail) => {
    outbox.push(e);
  }),
};
const instance = () =>
  new WeeklyDigestService(
    () => transport,
    () => now
  );

const q = (text: string, values: unknown[] = []) =>
  pool.query({ text, values });

beforeAll(async () => {
  process.env.EMAIL_UNSUBSCRIBE_SECRET = 'test-secret';
  await q(`CREATE TABLE IF NOT EXISTS account (
    id UUID, name text, picture text, email text, lastActiveAt timestamp,
    emailDigestOptOut boolean default false,
    createdTimestamp timestamp, PRIMARY KEY (id))`);
  await q(`CREATE TABLE IF NOT EXISTS achievement (
    userId UUID, achievementId text, appId UUID, unlockedTimestamp timestamp,
    PRIMARY KEY (userId, achievementId))`);
  // Let the services' own import-time DDL (app, email_digest*, ...) land.
  await new Promise((r) => setTimeout(r, 50));

  const joined = new Date('2026-06-01T00:00:00Z');
  for (const [id, name] of [
    [ALICE, 'Alice'],
    [BOB, 'Bob'],
    [CAROL, 'Carol'],
  ]) {
    await q(
      'INSERT INTO account(id, name, email, createdTimestamp) VALUES ($1,$2,$3,$4)',
      [id, name, `${name.toLowerCase()}@example.test`, joined]
    );
  }
  await q(
    `INSERT INTO app(id, userId, name, rating, ratingGames, ratingWins, deleted, broken)
     VALUES ($1,$2,'BobBot',1500,40,20,false,false), ($3,$4,'CarolBot',1600,40,25,false,false)`,
    [BOB_APP, BOB, CAROL_APP, CAROL]
  );
});

beforeEach(() => {
  outbox = [];
  transport.send.mockClear();
});

describe('weekly digest, end to end', () => {
  it('week 1: emails a badge earner, records the rank baseline, and sends nothing else', async () => {
    now = WEEK1;
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [ALICE, 'first-kill', new Date('2026-12-08T12:00:00Z')]
    );
    // Earned before the window: not news.
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [ALICE, 'kills-100', new Date('2026-11-01T12:00:00Z')]
    );

    const result = await instance().checkOnce(CONFIG);

    expect(result).toMatchObject({ weekKey: '2026-12-10', sent: 1 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe('alice@example.test');
    expect(outbox[0].subject).toBe('You earned First Kill on RobocodeJs');
    expect(outbox[0].text).not.toContain('Centurion');
    // First digest ever: it says why it arrived.
    expect(outbox[0].text).toContain('weekly summary');
    expect(outbox[0].listUnsubscribeUrl).toContain(`u=${ALICE}`);

    const snap = await q('SELECT appId FROM email_app_snapshot');
    expect(snap.rows).toHaveLength(2);
  });

  it('does not run the same week twice, from this or another instance', async () => {
    now = new Date(WEEK1.getTime() + 20 * 60 * 1000);
    expect(await instance().checkOnce(CONFIG)).toBeNull();
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('does nothing outside the send window', async () => {
    now = new Date('2026-12-15T10:00:00Z');
    expect(await instance().checkOnce(CONFIG)).toBeNull();
  });

  it('week 2: reports a significant climb, skips opted-out users, drops the intro', async () => {
    now = WEEK2;
    // Bob's bot gained 80 points and passed Carol's.
    await q('UPDATE app SET rating = 1680 WHERE id = $1', [BOB_APP]);
    // Alice earns another badge but has unsubscribed.
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [ALICE, 'shots-1000', new Date('2026-12-15T12:00:00Z')]
    );
    await q('UPDATE account SET emailDigestOptOut = true WHERE id = $1', [
      ALICE,
    ]);
    // Bob also earned a ladder badge, credited to his bot.
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,$3,$4)',
      [BOB, 'ladder-first-win', BOB_APP, new Date('2026-12-16T12:00:00Z')]
    );

    const result = await instance().checkOnce(CONFIG);

    expect(result).toMatchObject({ weekKey: '2026-12-17', sent: 1 });
    expect(outbox.map((e) => e.to)).toEqual(['bob@example.test']);
    const text = outbox[0].text;
    expect(text).toContain('First Blood');
    expect(text).toContain('earned by BobBot');
    expect(text).toContain('BobBot took the top spot from #2 to #1');
    expect(text).toContain('up 180');
    // Bob's first digest, so the intro still shows; Alice's would not have.
    expect(text).toContain('weekly summary');
  });

  it('resumes an abandoned run without re-emailing anyone it already reached', async () => {
    const week3 = new Date('2026-12-24T19:05:00Z');
    // An instance claimed week 3, emailed Carol, then died before finishing.
    await q(
      `INSERT INTO email_digest_run(weekKey, token, claimedAt, windowStart, windowEnd)
       VALUES ('2026-12-24', 'dead', $1, $2, $1)`,
      [week3, WEEK2]
    );
    await q(
      `INSERT INTO email_digest(userId, weekKey, token, status, createdAt)
       VALUES ($1, '2026-12-24', 'dead', 'sent', $2)`,
      [CAROL, week3]
    );
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [CAROL, 'first-kill', new Date('2026-12-22T12:00:00Z')]
    );

    // Still inside the dead run's lease: hands off.
    now = new Date(week3.getTime() + 10 * 60 * 1000);
    expect(await instance().checkOnce(CONFIG)).toBeNull();

    // Lease lapsed: take over and finish, skipping Carol.
    now = new Date(week3.getTime() + 45 * 60 * 1000);
    const result = await instance().checkOnce(CONFIG);
    expect(result).toMatchObject({ weekKey: '2026-12-24', sent: 0 });
    expect(transport.send).not.toHaveBeenCalled();

    const run = await q(
      'SELECT finishedAt as "finishedAt" FROM email_digest_run WHERE weekKey = \'2026-12-24\''
    );
    expect(run.rows[0].finishedAt).toBeTruthy();
  });

  it('re-evaluates account badges only for accounts a year old or more', async () => {
    const evaluate = vi.mocked(evaluateAccountAchievements);
    evaluate.mockClear();
    await q('UPDATE account SET createdTimestamp = $2 WHERE id = $1', [
      CAROL,
      new Date('2025-01-01T00:00:00Z'),
    ]);
    now = new Date('2026-12-31T19:05:00Z');
    await instance().checkOnce(CONFIG);
    expect(evaluate.mock.calls.map((c) => c[0])).toEqual([CAROL]);
  });

  it('counts a failed send as failed and does not retry it', async () => {
    transport.send.mockRejectedValueOnce(new Error('SES throttled'));
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [BOB, 'first-kill', new Date('2027-01-05T12:00:00Z')]
    );
    now = new Date('2027-01-07T19:05:00Z');
    expect(await instance().checkOnce(CONFIG)).toMatchObject({
      sent: 0,
      failed: 1,
    });
    const row = await q(
      "SELECT status FROM email_digest WHERE userId = $1 AND weekKey = '2027-01-07'",
      [BOB]
    );
    expect(row.rows[0].status).toBe('failed');
  });
});

const DAVE = '44444444-4444-4444-4444-444444444444';
const EVE = '55555555-5555-5555-5555-555555555555';
const DAVE_APP = 'dddddddd-0000-0000-0000-000000000001';
const DAY = 24 * 60 * 60 * 1000;

describe('the two-month reminder', () => {
  const RUN = new Date('2027-01-14T19:05:00Z'); // a Thursday

  beforeAll(async () => {
    await q(
      'INSERT INTO account(id, name, email, createdTimestamp, lastActiveAt) VALUES ($1,$2,$3,$4,$5), ($6,$7,$8,$4,$9)',
      [
        DAVE,
        'Dave',
        'dave@example.test',
        new Date('2026-01-01T00:00:00Z'),
        new Date(RUN.getTime() - 70 * DAY),
        EVE,
        'Eve',
        'eve@example.test',
        // Gone for over a year: never reminded.
        new Date(RUN.getTime() - 400 * DAY),
      ]
    );
    await q(
      `INSERT INTO app(id, userId, name, rating, ratingGames, ratingWins, deleted, broken)
       VALUES ($1,$2,'DaveBot',1550,30,15,false,false)`,
      [DAVE_APP, DAVE]
    );
    // Dave's bot is still in ranked play.
    vi.spyOn(appService, 'getLadderCandidates').mockResolvedValue([
      {
        appId: DAVE_APP,
        userId: DAVE,
        rating: 1550,
        ratingGames: 30,
        source: 'bot.turn(1)',
        updatedTimestamp: new Date(RUN.getTime() - 70 * DAY),
      },
    ]);
  });

  it('reminds someone lapsing now, once, with where their bots stand', async () => {
    now = RUN;
    const result = await instance().checkOnce(CONFIG);
    expect(result).toMatchObject({ reminders: 1 });
    const toDave = outbox.filter((e) => e.to === 'dave@example.test');
    expect(toDave).toHaveLength(1);
    expect(toDave[0].subject).toBe(
      'Your bots are still competing on RobocodeJs'
    );
    expect(toDave[0].text).toMatch(/Your best bot, DaveBot, is ranked #\d+/);
    expect(outbox.some((e) => e.to === 'eve@example.test')).toBe(false);
  });

  it('does not remind again for the same absence', async () => {
    now = new Date(RUN.getTime() + 7 * DAY);
    const result = await instance().checkOnce(CONFIG);
    expect(result).toMatchObject({ reminders: 0 });
    expect(outbox.some((e) => e.to === 'dave@example.test')).toBe(false);
    const row = await q(
      "SELECT status FROM email_digest WHERE userId = $1 AND weekKey = '2027-01-21'",
      [DAVE]
    );
    expect(row.rows[0].status).toBe('skipped');
  });

  it('still sends the ordinary digest when there is news', async () => {
    await q(
      'INSERT INTO achievement(userId, achievementId, appId, unlockedTimestamp) VALUES ($1,$2,NULL,$3)',
      [DAVE, 'first-kill', new Date(RUN.getTime() + 13 * DAY)]
    );
    now = new Date(RUN.getTime() + 14 * DAY);
    await instance().checkOnce(CONFIG);
    const toDave = outbox.filter((e) => e.to === 'dave@example.test');
    expect(toDave).toHaveLength(1);
    expect(toDave[0].subject).toBe('You earned First Kill on RobocodeJs');
  });

  it('reminds again after the user comes back and drifts off again', async () => {
    const later = new Date('2027-06-10T19:05:00Z'); // a Thursday
    await q('UPDATE account SET lastActiveAt = $2 WHERE id = $1', [
      DAVE,
      new Date(later.getTime() - 65 * DAY),
    ]);
    now = later;
    const result = await instance().checkOnce(CONFIG);
    expect(result).toMatchObject({ reminders: 1 });
  });
});

describe('the welcome email', () => {
  const FRANK = '66666666-6666-6666-6666-666666666666';
  const user = (id: string, email = 'frank@example.test') =>
    ({
      getId: () => id,
      getName: () => 'Frank',
      getEmail: () => email,
    }) as never;
  const welcome = () =>
    new WelcomeEmailService(
      () => transport,
      () => new Date('2027-07-01T00:00:00Z')
    );

  beforeAll(async () => {
    await q(
      'INSERT INTO account(id, name, email, createdTimestamp) VALUES ($1,$2,$3,$4)',
      [FRANK, 'Frank', 'frank@example.test', new Date('2027-07-01T00:00:00Z')]
    );
  });

  it('is off unless EMAIL_WELCOME_ENABLED is set', async () => {
    delete process.env.EMAIL_WELCOME_ENABLED;
    expect(await welcome().send(user(FRANK))).toBe(false);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('sends once per account', async () => {
    process.env.EMAIL_WELCOME_ENABLED = 'true';
    process.env.EMAIL_TRANSPORT = 'log';
    try {
      expect(await welcome().send(user(FRANK))).toBe(true);
      expect(await welcome().send(user(FRANK))).toBe(false);
      expect(outbox).toHaveLength(1);
      expect(outbox[0].subject).toBe('Welcome to RobocodeJs');
      expect(outbox[0].listUnsubscribeUrl).toContain(`u=${FRANK}`);
    } finally {
      delete process.env.EMAIL_WELCOME_ENABLED;
      delete process.env.EMAIL_TRANSPORT;
    }
  });

  it('respects the opt-out and never throws on a send failure', async () => {
    process.env.EMAIL_WELCOME_ENABLED = 'true';
    process.env.EMAIL_TRANSPORT = 'log';
    try {
      const GINA = '77777777-7777-7777-7777-777777777777';
      const HAL = '88888888-8888-8888-8888-888888888888';
      await q(
        'INSERT INTO account(id, name, email, emailDigestOptOut) VALUES ($1,$2,$3,true), ($4,$5,$6,false)',
        [GINA, 'Gina', 'gina@example.test', HAL, 'Hal', 'hal@example.test']
      );
      expect(await welcome().send(user(GINA, 'gina@example.test'))).toBe(false);

      transport.send.mockRejectedValueOnce(new Error('SES down'));
      expect(await welcome().send(user(HAL, 'hal@example.test'))).toBe(false);
      const row = await q(
        "SELECT status FROM email_event WHERE userId = $1 AND kind = 'welcome'",
        [HAL]
      );
      expect(row.rows[0].status).toBe('failed');
    } finally {
      delete process.env.EMAIL_WELCOME_ENABLED;
      delete process.env.EMAIL_TRANSPORT;
    }
  });
});
