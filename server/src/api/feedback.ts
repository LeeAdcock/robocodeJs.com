import express from 'express';
import auth, { AuthenticatedRequest } from '../middleware/auth';
import { feedbackRateLimit } from '../middleware/rateLimit';
import feedbackService, {
  FEEDBACK_KINDS,
  FeedbackKind,
} from '../services/FeedbackService';
import { MAX_FEEDBACK_LENGTH } from '../util/limits';
import { isUuid } from '../util/uuid';
import { VERSION } from '../util/version';
import { logger, LogEvent } from '../util/logger';

// POST /api/feedback: the navbar's "Feedback" form. Signed-in players only; the
// author comes from the session, never the body. Read in the admin panel
// (GET /api/admin/feedback).
const app = express();

const MAX_PAGE_LENGTH = 200;
const MAX_USER_AGENT_LENGTH = 300;

// Postgres text columns reject NUL, so drop control characters other than
// newline and tab rather than turn a stray one into a 500.
const stripControl = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

// The path only: query strings and fragments can carry things the player didn't
// mean to send, and the form doesn't mention them.
const cleanPage = (raw: unknown): string | null =>
  typeof raw === 'string' && raw.startsWith('/')
    ? stripControl(raw.split(/[?#]/)[0]).slice(0, MAX_PAGE_LENGTH)
    : null;

app.post(
  '/api/feedback',
  auth(true),
  feedbackRateLimit,
  async (req, res): Promise<void> => {
    const body = req.body ?? {};
    if (!FEEDBACK_KINDS.includes(body.kind)) {
      res.status(400).json({ error: 'Choose what kind of feedback this is.' });
      return;
    }
    const message =
      typeof body.message === 'string'
        ? stripControl(body.message.replace(/\r\n?/g, '\n')).trim()
        : '';
    if (!message) {
      res.status(400).json({ error: 'Please write a message.' });
      return;
    }
    if (message.length > MAX_FEEDBACK_LENGTH) {
      res.status(400).json({
        error: `Please keep it under ${MAX_FEEDBACK_LENGTH} characters.`,
      });
      return;
    }

    const userId = (req as unknown as AuthenticatedRequest).user.getId();
    const kind = body.kind as FeedbackKind;
    try {
      const feedbackId = await feedbackService.create({
        userId,
        kind,
        message,
        contactOk: body.contactOk === true,
        page: cleanPage(body.page),
        appId: isUuid(body.appId) ? body.appId : null,
        version: VERSION,
        userAgent:
          req.get('user-agent')?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
      });
      // Never the message: it is free text the player addressed to us, and logs
      // are read and kept under different rules than the database.
      logger.info(
        { event: LogEvent.FEEDBACK_SUBMITTED, feedbackId, userId, kind },
        'player feedback submitted'
      );
      res.status(201).json({ id: feedbackId });
    } catch (err: unknown) {
      logger.error(
        { event: LogEvent.HTTP_ERROR, path: req.path, err },
        'saving feedback failed'
      );
      res
        .status(500)
        .json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

export default app;
