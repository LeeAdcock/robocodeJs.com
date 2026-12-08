import { randomUUID } from 'node:crypto';
import pool from '../util/db';
import { DEMO_USER_ID, UserId } from '../types/user';
import type { Standing } from '../util/digest';

// Persistence for the weekly email digest (see WeeklyDigestService). Three new
// tables, so this needs no migration (#142) to land:
//
//  email_digest_run   one row per digest week. Claimed before a run starts, so
//                     only one instance runs a given week even with several
//                     instances up (ASG scale-out, or old + new overlapping in an
//                     Immutable deploy). A lease, like ladder_claim: an
//                     unfinished claim older than the TTL can be taken over, so a
//                     run killed by a deploy is finished by the next instance.
//                     It also records the run's badge window, so a resumed run
//                     reports the same badges, and the next run starts where this
//                     one ended.
//
//  email_digest       one row per (user, week): written BEFORE the send and read
//                     back by token, so a resumed or overlapping run can never
//                     email anyone twice. Doubles as the "has this user ever had
//                     a digest" record that switches on the first-email intro.
//
//  email_event        one row per one-off email (the welcome email, and one
//                     "it's been a while" reminder per lapse, keyed by the
//                     lapse's last-active date): claimed before sending, read
//                     back by token, exactly like email_digest.
//
//  email_app_snapshot each ranked app's rating, rank and games as of the last
//                     finished run: the baseline "significant improvement" is
//                     measured against. Overwritten at the end of every run.
//
// Every timestamp is written from the caller's clock: pg-mem (local dev)
// evaluates DEFAULT CURRENT_TIMESTAMP once at CREATE TABLE, not per insert.
// Same lazy-DDL idiom as the other services; Promise.resolve tolerates a mocked
// pool.query.
Promise.resolve(
  pool.query(`
    CREATE TABLE IF NOT EXISTS email_digest_run (
      weekKey text PRIMARY KEY,
      token text,
      claimedAt timestamp,
      windowStart timestamp,
      windowEnd timestamp,
      finishedAt timestamp,
      sent integer
    )
  `)
)
  .then(() =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS email_digest (
        userId UUID,
        weekKey text,
        token text,
        status text,
        createdAt timestamp,
        PRIMARY KEY (userId, weekKey)
      )
    `)
  )
  .then(() =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS email_event (
        userId UUID,
        kind text,
        eventKey text,
        token text,
        status text,
        createdAt timestamp,
        PRIMARY KEY (userId, kind, eventKey)
      )
    `)
  )
  .then(() =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS email_app_snapshot (
        appId UUID PRIMARY KEY,
        rating real,
        rank integer,
        games integer,
        takenAt timestamp
      )
    `)
  )
  .catch(() => undefined);

export interface DigestRun {
  weekKey: string;
  token: string;
  windowStart: Date;
  windowEnd: Date;
}

export interface DigestRecipient {
  userId: UserId;
  name?: string;
  email: string;
  createdTimestamp?: Date;
  // Last authenticated request (throttled to hourly), or undefined for an
  // account that predates the column.
  lastActiveAt?: Date;
}

export type EmailEventKind = 'welcome' | 'inactive';

export interface WindowBadge {
  userId: UserId;
  achievementId: string;
  appName?: string;
}

export type SendStatus = 'sent' | 'failed' | 'skipped';

const toDate = (v: unknown): Date | undefined =>
  v === null || v === undefined ? undefined : new Date(v as string | Date);

class DigestService {
  // Claim `weekKey` for this instance. Resolves to the run, or null when another
  // instance holds a live claim or the week already finished.
  //
  // A fresh claim's window ends `now` and starts where the last finished run's
  // ended (computed by the caller via `startFor`). A takeover of an expired claim
  // keeps the window the dead run recorded, so the badges it covers are the same.
  //
  // Success is read back by token, not trusted from RETURNING (pg-mem returns
  // conflicting rows from RETURNING under DO NOTHING — see LadderClaimService).
  claimRun = async (
    weekKey: string,
    now: Date,
    staleBefore: Date,
    startFor: (windowEnd: Date, previousEnd?: Date) => Date
  ): Promise<DigestRun | null> => {
    const token = randomUUID();
    const prev = await pool.query({
      text: `SELECT windowEnd as "windowEnd" FROM email_digest_run
             WHERE finishedAt IS NOT NULL AND weekKey <> $1
             ORDER BY windowEnd DESC LIMIT 1`,
      values: [weekKey],
    });
    const windowStart = startFor(now, toDate(prev?.rows?.[0]?.windowEnd));

    await pool.query({
      text: `INSERT INTO email_digest_run(weekKey, token, claimedAt, windowStart, windowEnd)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT (weekKey) DO NOTHING`,
      values: [weekKey, token, now, windowStart, now],
    });
    // Take over an abandoned run: unfinished, and its lease has lapsed.
    await pool.query({
      text: `UPDATE email_digest_run SET token = $2, claimedAt = $3
             WHERE weekKey = $1 AND finishedAt IS NULL AND claimedAt < $4`,
      values: [weekKey, token, now, staleBefore],
    });

    const res = await pool.query({
      text: `SELECT token, windowStart as "windowStart", windowEnd as "windowEnd", finishedAt as "finishedAt"
             FROM email_digest_run WHERE weekKey = $1`,
      values: [weekKey],
    });
    const row = res?.rows?.[0];
    if (!row || row.token !== token || row.finishedAt) return null;
    return {
      weekKey,
      token,
      windowStart: toDate(row.windowStart)!,
      windowEnd: toDate(row.windowEnd)!,
    };
  };

  // Keep a long run's lease alive.
  renewRun = async (run: DigestRun, now: Date): Promise<void> => {
    await pool.query({
      text: 'UPDATE email_digest_run SET claimedAt = $3 WHERE weekKey = $1 AND token = $2',
      values: [run.weekKey, run.token, now],
    });
  };

  // Mark the week done. `windowEnd` is where the run's badge query actually
  // stopped, which is where next week's window starts.
  finishRun = async (
    run: DigestRun,
    now: Date,
    sent: number,
    windowEnd: Date
  ): Promise<void> => {
    await pool.query({
      text: 'UPDATE email_digest_run SET finishedAt = $3, sent = $4, windowEnd = $5 WHERE weekKey = $1 AND token = $2',
      values: [run.weekKey, run.token, now, sent, windowEnd],
    });
  };

  // Accounts that may receive a digest: an address on file, not opted out, not
  // the shared demo user.
  recipients = async (): Promise<DigestRecipient[]> => {
    const res = await pool.query({
      text: `SELECT id, name, email, createdTimestamp as "createdTimestamp", lastActiveAt as "lastActiveAt" FROM account
             WHERE email IS NOT NULL AND email <> ''
               AND NOT COALESCE(emailDigestOptOut, false)
               AND id <> $1`,
      values: [DEMO_USER_ID],
    });
    return (res?.rows ?? []).map((row) => ({
      userId: row.id as UserId,
      name: (row.name as string | null) ?? undefined,
      email: row.email as string,
      createdTimestamp: toDate(row.createdTimestamp),
      lastActiveAt: toDate(row.lastActiveAt),
    }));
  };

  // Whether one account may receive email: has an address and hasn't opted out.
  // For the welcome email, which is sent outside the weekly run.
  canEmail = async (userId: UserId): Promise<boolean> => {
    const res = await pool.query({
      text: `SELECT 1 FROM account WHERE id = $1 AND email IS NOT NULL AND email <> ''
               AND NOT COALESCE(emailDigestOptOut, false) AND id <> $2`,
      values: [userId, DEMO_USER_ID],
    });
    return (res?.rows ?? []).length > 0;
  };

  // Claim a one-off email. Same contract as claimSend: the token on success,
  // null if this (user, kind, key) was ever claimed before.
  claimEvent = async (
    userId: UserId,
    kind: EmailEventKind,
    eventKey: string,
    now: Date
  ): Promise<string | null> => {
    const token = randomUUID();
    await pool.query({
      text: `INSERT INTO email_event(userId, kind, eventKey, token, status, createdAt)
             VALUES ($1, $2, $3, $4, 'claimed', $5) ON CONFLICT (userId, kind, eventKey) DO NOTHING`,
      values: [userId, kind, eventKey, token, now],
    });
    const res = await pool.query({
      text: 'SELECT token FROM email_event WHERE userId = $1 AND kind = $2 AND eventKey = $3',
      values: [userId, kind, eventKey],
    });
    return res?.rows?.[0]?.token === token ? token : null;
  };

  markEvent = async (
    userId: UserId,
    kind: EmailEventKind,
    eventKey: string,
    token: string,
    status: SendStatus
  ): Promise<void> => {
    await pool.query({
      text: 'UPDATE email_event SET status = $5 WHERE userId = $1 AND kind = $2 AND eventKey = $3 AND token = $4',
      values: [userId, kind, eventKey, token, status],
    });
  };

  // Badges unlocked inside (start, end], with the earning bot's name where one
  // bot earned it.
  badgesBetween = async (start: Date, end: Date): Promise<WindowBadge[]> => {
    const res = await pool.query({
      text: `SELECT achievement.userId as "userId", achievement.achievementId as "achievementId",
                    app.name as "appName"
             FROM achievement LEFT JOIN app ON app.id = achievement.appId
             WHERE achievement.unlockedTimestamp > $1 AND achievement.unlockedTimestamp <= $2`,
      values: [start, end],
    });
    return (res?.rows ?? []).map((row) => ({
      userId: row.userId as UserId,
      achievementId: row.achievementId as string,
      appName: (row.appName as string | null) ?? undefined,
    }));
  };

  // Users who have been sent at least one digest before this week.
  previouslySent = async (weekKey: string): Promise<Set<UserId>> => {
    const res = await pool.query({
      text: 'SELECT DISTINCT userId as "userId" FROM email_digest WHERE status = \'sent\' AND weekKey <> $1',
      values: [weekKey],
    });
    return new Set((res?.rows ?? []).map((row) => row.userId as UserId));
  };

  // Claim the right to email `userId` this week. False if this week's digest for
  // them was already claimed (sent, failed, or in flight on another instance).
  // A failed send is not retried: a duplicate email is worse than a missed one.
  claimSend = async (
    userId: UserId,
    weekKey: string,
    now: Date
  ): Promise<string | null> => {
    const token = randomUUID();
    await pool.query({
      text: `INSERT INTO email_digest(userId, weekKey, token, status, createdAt)
             VALUES ($1, $2, $3, 'claimed', $4) ON CONFLICT (userId, weekKey) DO NOTHING`,
      values: [userId, weekKey, token, now],
    });
    const res = await pool.query({
      text: 'SELECT token FROM email_digest WHERE userId = $1 AND weekKey = $2',
      values: [userId, weekKey],
    });
    return res?.rows?.[0]?.token === token ? token : null;
  };

  markSend = async (
    userId: UserId,
    weekKey: string,
    token: string,
    status: SendStatus
  ): Promise<void> => {
    await pool.query({
      text: 'UPDATE email_digest SET status = $4 WHERE userId = $1 AND weekKey = $2 AND token = $3',
      values: [userId, weekKey, token, status],
    });
  };

  // The baseline from the last finished run.
  snapshot = async (): Promise<Map<string, Standing>> => {
    const res = await pool.query(
      'SELECT appId as "appId", rating, rank, games FROM email_app_snapshot'
    );
    return new Map(
      (res?.rows ?? []).map((row) => [
        row.appId as string,
        {
          appId: row.appId as string,
          ownerUserId: '',
          name: '',
          rating: Number(row.rating),
          games: Number(row.games),
          rank:
            row.rank === null || row.rank === undefined
              ? undefined
              : Number(row.rank),
        },
      ])
    );
  };

  // Replace the baseline with the current board. Apps no longer on the board
  // (deleted, broken) are dropped, so returning later counts as a debut.
  saveSnapshot = async (standings: Standing[], now: Date): Promise<void> => {
    const BATCH = 200;
    for (let i = 0; i < standings.length; i += BATCH) {
      const values: unknown[] = [now];
      const tuples = standings.slice(i, i + BATCH).map((s) => {
        values.push(s.appId, s.rating, s.rank ?? null, s.games);
        const n = values.length;
        return `($${n - 3}, $${n - 2}, $${n - 1}, $${n}, $1)`;
      });
      await pool.query({
        text: `INSERT INTO email_app_snapshot(appId, rating, rank, games, takenAt)
               VALUES ${tuples.join(', ')}
               ON CONFLICT (appId) DO UPDATE SET rating = EXCLUDED.rating, rank = EXCLUDED.rank,
                 games = EXCLUDED.games, takenAt = EXCLUDED.takenAt`,
        values,
      });
    }
    await pool.query({
      text: 'DELETE FROM email_app_snapshot WHERE takenAt < $1',
      values: [now],
    });
  };
}

export default new DigestService();
