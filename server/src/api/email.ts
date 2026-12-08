import express from 'express';
import userService from '../services/UserService';
import { verifyUnsubscribeToken } from '../util/email';
import { logger, LogEvent } from '../util/logger';
import type { Request, Response } from 'express';

const app = express();

// Unsubscribe / resubscribe for the weekly digest, without signing in: the
// signed `u` + `t` pair in the email's link is the authorization (util/email.ts).
//
// POST only. Mail clients send the RFC 8058 one-click POST to /unsubscribe
// straight from the List-Unsubscribe header; people reach it from the
// /unsubscribe page, which confirms before posting. A GET never changes
// anything, because link scanners in mail filters follow every GET link in an
// email and would unsubscribe people who never clicked.
//
// Both answer the same 404 for a bad token as for a missing account, so the
// endpoint can't be used to probe which user ids exist.
const handle =
  (enabled: boolean) =>
  async (req: Request, res: Response): Promise<void> => {
    const { u, t } = req.query;
    if (!verifyUnsubscribeToken(u, t)) {
      res.status(404).json({ error: 'This link is not valid.' });
      return;
    }
    try {
      const found = await userService.setEmailDigest(u, enabled);
      if (!found) {
        res.status(404).json({ error: 'This link is not valid.' });
        return;
      }
      logger.info(
        { event: LogEvent.EMAIL_DIGEST, userId: u, enabled, via: 'link' },
        enabled ? 'weekly digest resubscribed' : 'weekly digest unsubscribed'
      );
      res.json({ enabled });
    } catch (err) {
      logger.error(
        { event: LogEvent.HTTP_ERROR, err },
        'failed to change digest setting'
      );
      res
        .status(500)
        .json({ error: 'Something went wrong. Please try again.' });
    }
  };

app.post('/api/email/unsubscribe', handle(false));
app.post('/api/email/resubscribe', handle(true));

export default app;
