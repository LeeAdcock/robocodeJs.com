// The weekly email digest's pure logic: when it runs, what counts as news, and
// what the email says. No DB, no SES, no clock reads (every function takes `now`
// or its data as an argument) so the whole policy is unit-testable on its own.
// The loop and the database live in services/WeeklyDigestService.ts and
// services/DigestService.ts; the transport in util/email.ts.

import { ACHIEVEMENTS, MIN_RANKED_GAMES_FOR_RANK } from './achievements';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ── schedule ─────────────────────────────────────────────────────────────────

export interface DigestSchedule {
  // 0 = Sunday … 6 = Saturday, in UTC.
  dayOfWeek: number;
  // Hour of that day, in UTC.
  hourUtc: number;
}

// The most recent scheduled send time at or before `now`. Each slot is one
// "digest week"; its date (YYYY-MM-DD) is the week's key, so every instance that
// looks at the clock in the same week agrees on which digest is due.
export const latestSlot = (now: Date, schedule: DigestSchedule): Date => {
  const slot = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      schedule.hourUtc
    )
  );
  const back = (now.getUTCDay() - schedule.dayOfWeek + 7) % 7;
  slot.setUTCDate(slot.getUTCDate() - back);
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 7);
  return slot;
};

export const weekKey = (slot: Date): string => slot.toISOString().slice(0, 10);

// The digest due right now, if any. A slot is only honoured for `maxLateMs`
// after it passes: an instance that was down all Thursday shouldn't send
// "this week's" email on Tuesday, a day before the next one.
export const dueWeek = (
  now: Date,
  schedule: DigestSchedule,
  maxLateMs: number
): string | null => {
  const slot = latestSlot(now, schedule);
  return now.getTime() - slot.getTime() <= maxLateMs ? weekKey(slot) : null;
};

// Where a run's badge window starts: where the last finished run's window ended,
// but never further back than two weeks. Without the floor, a digest switched
// back on after months off would announce every badge earned in between.
export const windowStart = (windowEnd: Date, previousEnd?: Date): Date => {
  const floor = new Date(windowEnd.getTime() - 14 * DAY_MS);
  if (!previousEnd || previousEnd.getTime() < floor.getTime()) {
    return new Date(windowEnd.getTime() - 7 * DAY_MS);
  }
  return previousEnd;
};

// ── standings ────────────────────────────────────────────────────────────────

// One app's place on the global board (AppService.getBoardStandings), or the
// copy of it the last digest run saved (DigestService snapshots).
export interface Standing {
  appId: string;
  ownerUserId: string;
  name: string;
  rating: number;
  games: number;
  // Undefined when the per-owner board cap hides the app (its owner has better
  // bots on the board) — it has a rating but no rank.
  rank?: number;
}

export interface DigestThresholds {
  // Rating points gained since the last run.
  ratingGain: number;
  // Board places climbed since the last run.
  rankGain: number;
}

export const DEFAULT_THRESHOLDS: DigestThresholds = {
  ratingGain: 50,
  rankGain: 3,
};

// Crossing one of these is news by itself, however few places it took: the
// visible board, then the same tiers the rank badges use.
export const RANK_TIERS = [20, 10, 3, 1] as const;

export type StandingChangeKind = 'debut' | 'climb' | 'tier' | 'rating';

export interface StandingChange {
  appId: string;
  name: string;
  kinds: StandingChangeKind[];
  rating: number;
  previousRating?: number;
  rank?: number;
  previousRank?: number;
}

// Which of a user's apps moved enough since the last run to be worth an email.
//
// Only apps past MIN_RANKED_GAMES_FOR_RANK count, on both sides of the
// comparison — the same placement gate the rank badges use, because Elo's
// placement boost makes a new bot's rating swing hard on a few lucky draws.
// An app that crosses that gate this week is a `debut`, reported only if it
// lands on the visible board; on the very first run (`seeded` false) there is
// no baseline at all, so nothing is a debut and the run just records one.
//
// Only improvements: a drop is never news here.
export const standingChanges = (
  current: Standing[],
  previous: Map<string, Standing>,
  seeded: boolean,
  thresholds: DigestThresholds = DEFAULT_THRESHOLDS
): StandingChange[] => {
  const changes: StandingChange[] = [];
  for (const now of current) {
    if (now.games < MIN_RANKED_GAMES_FOR_RANK) continue;
    const before = previous.get(now.appId);
    const established = before && before.games >= MIN_RANKED_GAMES_FOR_RANK;
    const kinds: StandingChangeKind[] = [];

    if (!established) {
      if (seeded && now.rank !== undefined && now.rank <= RANK_TIERS[0]) {
        kinds.push('debut');
      }
    } else {
      if (now.rating - before.rating >= thresholds.ratingGain) {
        kinds.push('rating');
      }
      if (now.rank !== undefined && before.rank !== undefined) {
        if (before.rank - now.rank >= thresholds.rankGain) kinds.push('climb');
        if (RANK_TIERS.some((t) => now.rank! <= t && before.rank! > t)) {
          kinds.push('tier');
        }
      }
    }

    if (kinds.length > 0) {
      changes.push({
        appId: now.appId,
        name: now.name,
        kinds,
        rating: Math.round(now.rating),
        previousRating: established ? Math.round(before.rating) : undefined,
        rank: now.rank,
        previousRank: established ? before.rank : undefined,
      });
    }
  }
  // Best placed first: the top of the email is the biggest news.
  return changes.sort(
    (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.rating - a.rating
  );
};

// ── content ──────────────────────────────────────────────────────────────────

export interface DigestBadge {
  achievementId: string;
  // The bot that earned it: set only for ladder badges (see AchievementService).
  appName?: string;
}

export interface DigestContent {
  recipientName?: string;
  badges: DigestBadge[];
  standings: StandingChange[];
  // True when this user has never been sent a digest: the email then says why
  // it arrived, since the digest is on by default.
  firstDigest: boolean;
}

export interface DigestLinks {
  profileUrl: string;
  leaderboardUrl: string;
  unsubscribeUrl: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export const hasNews = (content: DigestContent): boolean =>
  content.badges.length > 0 || content.standings.length > 0;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

// Bot names are user-written: strip anything that could break a header line or
// a layout before they go anywhere near the subject.
const clean = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const catalogById = new Map(ACHIEVEMENTS.map((a) => [a.id, a]));

// The order badges appear in: ranked ones first (earned while you were away,
// so the actual news), then career, then account.
const SCOPE_ORDER = { ladder: 0, sandbox: 1, account: 2 } as const;

// Retired badge ids (no longer in the catalog) are dropped rather than shown as
// a bare slug.
export const knownBadges = (badges: DigestBadge[]): DigestBadge[] =>
  badges
    .filter((b) => catalogById.has(b.achievementId))
    .sort(
      (a, b) =>
        SCOPE_ORDER[catalogById.get(a.achievementId)!.scope] -
        SCOPE_ORDER[catalogById.get(b.achievementId)!.scope]
    );

const describeStanding = (c: StandingChange): string => {
  const name = clean(c.name);
  const ratingNote =
    c.previousRating !== undefined && c.kinds.includes('rating')
      ? ` (rating ${c.rating}, up ${c.rating - c.previousRating})`
      : ` (rating ${c.rating})`;
  if (c.kinds.includes('debut')) {
    return `${name} entered the rankings at #${c.rank}${ratingNote}.`;
  }
  if (
    c.rank !== undefined &&
    c.previousRank !== undefined &&
    c.rank < c.previousRank
  ) {
    const lead = c.rank === 1 ? `${name} took the top spot` : `${name} climbed`;
    return `${lead} from #${c.previousRank} to #${c.rank}${ratingNote}.`;
  }
  return c.previousRating !== undefined
    ? `${name} gained ${c.rating - c.previousRating} rating points, now ${c.rating}${c.rank !== undefined ? ` at #${c.rank}` : ''}.`
    : `${name} is rated ${c.rating}.`;
};

const subjectFor = (badges: DigestBadge[], standings: StandingChange[]) => {
  const top = standings[0];
  if (badges.length === 0 && top) {
    return top.rank !== undefined
      ? `${clean(top.name)} is now #${top.rank} on RobocodeJs`
      : `${clean(top.name)} is climbing on RobocodeJs`;
  }
  if (badges.length === 1) {
    const badge = catalogById.get(badges[0].achievementId)!;
    return `You earned ${badge.name} on RobocodeJs`;
  }
  return `You earned ${plural(badges.length, 'new badge')} on RobocodeJs`;
};

export const renderDigest = (
  content: DigestContent,
  links: DigestLinks
): RenderedEmail => {
  const badges = knownBadges(content.badges);
  const standings = content.standings;
  const name = content.recipientName ? clean(content.recipientName) : '';
  const greeting = name ? `Hi ${name},` : 'Hi,';

  const badgeLines = badges.map((b) => {
    const a = catalogById.get(b.achievementId)!;
    const by = b.appName ? ` (earned by ${clean(b.appName)})` : '';
    return { icon: a.icon, name: a.name, text: `${a.description}${by}` };
  });
  const standingLines = standings.map(describeStanding);

  const intro = content.firstDigest
    ? 'This is your RobocodeJs weekly summary. We send it on Thursdays, only in weeks when your bots have done something worth telling you about.'
    : 'Here is what your bots got up to this week.';
  const footer =
    'You are getting this email because you have a RobocodeJs account. It only arrives in weeks with news.';

  const text = [
    greeting,
    '',
    intro,
    ...(badgeLines.length
      ? [
          '',
          `NEW BADGES (${badgeLines.length})`,
          ...badgeLines.map((b) => `- ${b.icon} ${b.name}: ${b.text}`),
          `See all your badges: ${links.profileUrl}`,
        ]
      : []),
    ...(standingLines.length
      ? [
          '',
          'RANKINGS',
          ...standingLines.map((l) => `- ${l}`),
          `See the rankings: ${links.leaderboardUrl}`,
        ]
      : []),
    '',
    '--',
    footer,
    `Unsubscribe: ${links.unsubscribeUrl}`,
    `Or turn it off on your badges page: ${links.profileUrl}`,
    '',
  ].join('\n');

  // Plain, inline-styled HTML: email clients ignore <style> blocks and external
  // CSS. No images and no tracking of any kind (the privacy policy promises no
  // tracking pixels).
  const p = (inner: string) => `<p style="margin:0 0 14px 0">${inner}</p>`;
  const a = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:#2a6fdb">${escapeHtml(label)}</a>`;
  const h2 = (label: string) =>
    `<h2 style="font-size:16px;margin:22px 0 8px 0">${escapeHtml(label)}</h2>`;
  const html = [
    '<!DOCTYPE html>',
    '<html><body style="margin:0;padding:0">',
    '<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#222;max-width:560px;margin:0 auto;padding:20px">',
    p(escapeHtml(greeting)),
    p(escapeHtml(intro)),
    ...(badgeLines.length
      ? [
          h2(`New badges (${badgeLines.length})`),
          '<ul style="padding-left:20px;margin:0 0 14px 0">',
          ...badgeLines.map(
            (b) =>
              `<li style="margin-bottom:6px">${escapeHtml(b.icon)} <strong>${escapeHtml(b.name)}</strong>: ${escapeHtml(b.text)}</li>`
          ),
          '</ul>',
          p(a(links.profileUrl, 'See all your badges')),
        ]
      : []),
    ...(standingLines.length
      ? [
          h2('Rankings'),
          '<ul style="padding-left:20px;margin:0 0 14px 0">',
          ...standingLines.map(
            (l) => `<li style="margin-bottom:6px">${escapeHtml(l)}</li>`
          ),
          '</ul>',
          p(a(links.leaderboardUrl, 'See the rankings')),
        ]
      : []),
    `<p style="margin:28px 0 0 0;font-size:12px;color:#777">${escapeHtml(footer)} ${a(links.unsubscribeUrl, 'Unsubscribe')} or turn it off on your ${a(links.profileUrl, 'badges page')}.</p>`,
    '</div>',
    '</body></html>',
  ].join('\n');

  return { subject: clean(subjectFor(badges, standings)), text, html };
};
