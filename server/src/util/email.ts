import { createHmac, timingSafeEqual } from 'node:crypto';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { logger } from './logger';
import { PUBLIC_ORIGIN } from './publicOrigin';
import type { RenderedEmail } from './digest';

// Outbound email: the transport (Amazon SES in production, a log line in local
// dev) and the signed unsubscribe links every digest carries.
//
// Config (all read when the transport is built, so tests can set them):
//   EMAIL_FROM               the From address, e.g. "RobocodeJs <news@robocodejs.com>".
//                            Must be on an SES-verified domain.
//   EMAIL_UNSUBSCRIBE_SECRET HMAC key for unsubscribe links. Rotating it breaks
//                            every link already sent, so set it once.
//   EMAIL_TRANSPORT          "ses" (default) or "log" (print instead of sending).
//   EMAIL_SES_CONFIGURATION_SET  optional SES configuration set name. Don't turn
//                            on open or click tracking in it: the privacy policy
//                            promises no tracking pixels.
//   AWS_REGION               SES region (set by .ebextensions/options.config).

export interface OutboundEmail extends RenderedEmail {
  to: string;
  // RFC 8058 one-click unsubscribe target (a POST endpoint).
  listUnsubscribeUrl: string;
}

export interface EmailTransport {
  send(email: OutboundEmail): Promise<void>;
}

// RFC 2369 + RFC 8058 headers. Gmail and Yahoo require one-click unsubscribe
// from bulk senders, and mail clients use it to show their own unsubscribe
// button instead of a "report spam" one.
export const unsubscribeHeaders = (url: string) => [
  { Name: 'List-Unsubscribe', Value: `<${url}>` },
  { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
];

export const sesTransport = (
  client: Pick<SESv2Client, 'send'> = new SESv2Client({
    region: process.env.AWS_REGION || 'us-east-1',
  })
): EmailTransport => {
  const from = process.env.EMAIL_FROM;
  if (!from) throw new Error('EMAIL_FROM is not set');
  const configurationSet = process.env.EMAIL_SES_CONFIGURATION_SET || undefined;
  return {
    send: async (email) => {
      await client.send(
        new SendEmailCommand({
          FromEmailAddress: from,
          Destination: { ToAddresses: [email.to] },
          ConfigurationSetName: configurationSet,
          Content: {
            Simple: {
              Subject: { Data: email.subject, Charset: 'UTF-8' },
              Body: {
                Text: { Data: email.text, Charset: 'UTF-8' },
                Html: { Data: email.html, Charset: 'UTF-8' },
              },
              Headers: unsubscribeHeaders(email.listUnsubscribeUrl),
            },
          },
        })
      );
    },
  };
};

// Local dev: show what would have been sent. The body is logged in full; this
// transport is for a developer's own machine, never production.
export const logTransport = (): EmailTransport => ({
  send: async (email) => {
    logger.info(
      { subject: email.subject, listUnsubscribe: email.listUnsubscribeUrl },
      `email (not sent, EMAIL_TRANSPORT=log)\n${email.text}`
    );
  },
});

export const createTransport = (): EmailTransport =>
  process.env.EMAIL_TRANSPORT === 'log' ? logTransport() : sesTransport();

// ── unsubscribe links ────────────────────────────────────────────────────────

// A link that turns the digest off for one user without signing in. The token
// is an HMAC of the user id, so it can't be forged for someone else's account,
// and it doesn't expire: an unsubscribe link in a months-old email must still
// work.
const secret = (): string => {
  const s = process.env.EMAIL_UNSUBSCRIBE_SECRET;
  if (!s) throw new Error('EMAIL_UNSUBSCRIBE_SECRET is not set');
  return s;
};

export const unsubscribeToken = (userId: string): string =>
  createHmac('sha256', secret())
    .update(`digest-unsubscribe:${userId}`)
    .digest('base64url');

export const verifyUnsubscribeToken = (
  userId: unknown,
  token: unknown
): userId is string => {
  if (typeof userId !== 'string' || typeof token !== 'string') return false;
  if (!process.env.EMAIL_UNSUBSCRIBE_SECRET) return false;
  const expected = Buffer.from(unsubscribeToken(userId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
};

const query = (userId: string) =>
  `u=${encodeURIComponent(userId)}&t=${unsubscribeToken(userId)}`;

// The link in the email body: a page that confirms before it acts, because
// mail scanners follow GET links and would otherwise unsubscribe people.
export const unsubscribePageUrl = (userId: string): string =>
  `${PUBLIC_ORIGIN}/unsubscribe?${query(userId)}`;

// The List-Unsubscribe target: mail clients POST to it directly.
export const unsubscribeApiUrl = (userId: string): string =>
  `${PUBLIC_ORIGIN}/api/email/unsubscribe?${query(userId)}`;
