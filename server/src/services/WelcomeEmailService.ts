import digestService from './DigestService';
import { renderWelcome } from '../util/digest';
import {
  EmailTransport,
  createTransport,
  unsubscribeApiUrl,
  unsubscribePageUrl,
} from '../util/email';
import { PUBLIC_ORIGIN } from '../util/publicOrigin';
import { logger, LogEvent } from '../util/logger';
import type User from '../types/user';

// The welcome email, sent once when an account is created (middleware/auth.ts).
//
// Off unless EMAIL_WELCOME_ENABLED=true (and the same EMAIL_FROM /
// EMAIL_UNSUBSCRIBE_SECRET the digest needs). Sent from the sign-up request
// itself, fire-and-forget, so a new user hears from us straight away and a
// slow or failing SES never delays or fails their sign-in. Claimed in
// email_event first, so it goes out at most once per account however many
// instances or retries are involved; a failed send is not retried.
//
// It honours the same opt-out as every other email, though a brand-new account
// can't have used it yet.
export class WelcomeEmailService {
  private transport: EmailTransport | undefined;

  constructor(
    private readonly makeTransport: () => EmailTransport = createTransport,
    private readonly clock: () => Date = () => new Date()
  ) {}

  enabled = (): boolean =>
    process.env.EMAIL_WELCOME_ENABLED === 'true' &&
    !!process.env.EMAIL_UNSUBSCRIBE_SECRET &&
    (!!process.env.EMAIL_FROM || process.env.EMAIL_TRANSPORT === 'log');

  // Never throws. Resolves to whether an email was sent.
  send = async (user: User): Promise<boolean> => {
    if (!this.enabled()) return false;
    const userId = user.getId();
    const to = user.getEmail();
    if (!to) return false;
    let token: string | null = null;
    try {
      if (!(await digestService.canEmail(userId))) return false;
      token = await digestService.claimEvent(
        userId,
        'welcome',
        '',
        this.clock()
      );
      if (!token) return false;

      const email = renderWelcome(user.getName(), {
        homeUrl: `${PUBLIC_ORIGIN}/`,
        learnUrl: `${PUBLIC_ORIGIN}/learn`,
        docsUrl: `${PUBLIC_ORIGIN}/learn/docs`,
        leaderboardUrl: `${PUBLIC_ORIGIN}/leaderboard`,
        profileUrl: `${PUBLIC_ORIGIN}/profile`,
        unsubscribeUrl: unsubscribePageUrl(userId),
      });
      this.transport ??= this.makeTransport();
      await this.transport.send({
        ...email,
        to,
        listUnsubscribeUrl: unsubscribeApiUrl(userId),
      });
      await digestService.markEvent(userId, 'welcome', '', token, 'sent');
      logger.info(
        { event: LogEvent.EMAIL_DIGEST, kind: 'welcome', userId },
        'welcome email sent'
      );
      return true;
    } catch (err) {
      if (token) {
        await digestService
          .markEvent(userId, 'welcome', '', token, 'failed')
          .catch(() => undefined);
      }
      logger.warn(
        { event: LogEvent.EMAIL_DIGEST, kind: 'welcome', err, userId },
        'welcome email failed'
      );
      return false;
    }
  };
}

export default new WelcomeEmailService();
