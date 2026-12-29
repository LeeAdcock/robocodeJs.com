import { randomUUID } from 'node:crypto';
import pool from '../util/db';
import { UserId } from '../types/user';

// Player feedback sent from the "Feedback" form in the navbar and read in the
// admin panel's Feedback tab. Each row holds what the player typed plus the
// little context the form tells them it attaches (page path, app id, site
// version, browser). Never bot source.
//
// Same lazy-DDL idiom as the other services (see the accepted "lazy DDL startup"
// risk in CLAUDE.md); Promise.resolve tolerates a mocked pool.query.
Promise.resolve(
  pool.query(`
    CREATE TABLE IF NOT EXISTS feedback (
      id UUID PRIMARY KEY,
      userId UUID,
      kind text,
      message text,
      contactOk boolean default false,
      page text,
      appId UUID,
      version text,
      userAgent text,
      status text default 'new',
      createdTimestamp timestamp default CURRENT_TIMESTAMP
    )
  `)
).catch(() => undefined);

export const FEEDBACK_KINDS = ['bug', 'idea', 'confusing', 'other'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_STATUSES = ['new', 'done', 'archived'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export interface NewFeedback {
  userId: UserId;
  kind: FeedbackKind;
  message: string;
  contactOk: boolean;
  page: string | null;
  appId: string | null;
  version: string;
  userAgent: string | null;
}

export interface FeedbackRow extends NewFeedback {
  id: string;
  status: FeedbackStatus;
  userName: string | null;
  // Present only when the player ticked "OK to follow up with me".
  email: string | null;
  createdTimestamp: string;
}

class FeedbackService {
  // Resolves to the new row's id. The timestamp is written explicitly because
  // pg-mem (local dev) evaluates DEFAULT CURRENT_TIMESTAMP once, at CREATE
  // TABLE, which would break the newest-first order there.
  create = async (f: NewFeedback): Promise<string> => {
    const id = randomUUID();
    await pool.query({
      text: `INSERT INTO feedback(id, userId, kind, message, contactOk, page, appId, version, userAgent, status, createdTimestamp)
             VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, 'new', $10)`,
      values: [
        id,
        f.userId,
        f.kind,
        f.message,
        f.contactOk,
        f.page,
        f.appId,
        f.version,
        f.userAgent,
        new Date(),
      ],
    });
    return id;
  };

  // One page of a status's feedback, newest first.
  list = async (
    status: FeedbackStatus,
    limit: number,
    offset: number
  ): Promise<FeedbackRow[]> => {
    const res = await pool.query({
      text: `SELECT f.id, f.userId as "userId", f.kind, f.message, f.contactOk as "contactOk",
               f.page, f.appId as "appId", f.version, f.userAgent as "userAgent", f.status,
               f.createdTimestamp as "createdTimestamp", a.name as "userName", a.email
             FROM feedback f LEFT JOIN account a ON a.id = f.userId
             WHERE f.status = $1
             ORDER BY f.createdTimestamp DESC, f.id
             LIMIT $2 OFFSET $3`,
      values: [status, limit, offset],
    });
    return res.rows.map((r) => ({
      ...r,
      email: r.contactOk ? r.email : null,
      createdTimestamp: new Date(r.createdTimestamp).toISOString(),
    }));
  };

  counts = async (): Promise<Record<FeedbackStatus, number>> => {
    const res = await pool.query(
      'SELECT status, COUNT(*) as count FROM feedback GROUP BY status'
    );
    const counts = { new: 0, done: 0, archived: 0 };
    for (const r of res.rows)
      if (r.status in counts)
        counts[r.status as FeedbackStatus] = Number(r.count);
    return counts;
  };

  // Resolves to false when there is no such feedback.
  setStatus = async (id: string, status: FeedbackStatus): Promise<boolean> => {
    const res = await pool.query({
      text: 'UPDATE feedback SET status=$2 WHERE id=$1',
      values: [id, status],
    });
    return (res.rowCount ?? 0) > 0;
  };
}

export default new FeedbackService();
