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
// Only improvements: a drop is never news here. A rank climb also needs the bot
// to have played since the last run (see below).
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
      // A climb only counts if the bot actually played since the last run.
      // Otherwise a long-idle bot drifts up as others leave the board, and
      // "your bot climbed" would be news about everyone else.
      const played = now.games > before.games;
      if (played && now.rank !== undefined && before.rank !== undefined) {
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

// ── layout ───────────────────────────────────────────────────────────────────
//
// Every email is a list of blocks rendered twice, as plain text and as plain,
// inline-styled HTML (email clients ignore <style> blocks and external CSS).
// No images and no tracking of any kind: the privacy policy promises no
// tracking pixels. All text is escaped here, so callers pass raw strings.

type Block =
  | { kind: 'p'; text: string }
  | { kind: 'h'; text: string }
  | { kind: 'list'; items: { strong?: string; text: string }[] }
  | { kind: 'link'; href: string; label: string };

const p = (text: string): Block => ({ kind: 'p', text });
const h = (text: string): Block => ({ kind: 'h', text });
const link = (href: string, label: string): Block => ({
  kind: 'link',
  href,
  label,
});

// The footer every email carries. One switch covers every email we send, so
// the unsubscribe link and the badges-page toggle turn off all of them.
interface Footer {
  reason: string;
  unsubscribeUrl: string;
  profileUrl: string;
}

const renderBlocks = (
  subject: string,
  blocks: Block[],
  footer: Footer
): RenderedEmail => {
  const textParts: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'p') textParts.push(b.text, '');
    else if (b.kind === 'h') textParts.push(b.text.toUpperCase());
    else if (b.kind === 'list') {
      for (const it of b.items) {
        textParts.push(`- ${it.strong ? `${it.strong}: ` : ''}${it.text}`);
      }
    } else textParts.push(`${b.label}: ${b.href}`, '');
  }
  const text = [
    ...textParts,
    '--',
    footer.reason,
    `Unsubscribe: ${footer.unsubscribeUrl}`,
    `Or turn emails off on your badges page: ${footer.profileUrl}`,
    '',
  ].join('\n');

  const a = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:#2a6fdb">${escapeHtml(label)}</a>`;
  const htmlParts = blocks.map((b) => {
    if (b.kind === 'p') {
      return `<p style="margin:0 0 14px 0">${escapeHtml(b.text)}</p>`;
    }
    if (b.kind === 'h') {
      return `<h2 style="font-size:16px;margin:22px 0 8px 0">${escapeHtml(b.text)}</h2>`;
    }
    if (b.kind === 'list') {
      return [
        '<ul style="padding-left:20px;margin:0 0 14px 0">',
        ...b.items.map(
          (it) =>
            `<li style="margin-bottom:6px">${it.strong ? `<strong>${escapeHtml(it.strong)}</strong>: ` : ''}${escapeHtml(it.text)}</li>`
        ),
        '</ul>',
      ].join('\n');
    }
    return `<p style="margin:0 0 14px 0">${a(b.href, b.label)}</p>`;
  });
  const html = [
    '<!DOCTYPE html>',
    '<html><body style="margin:0;padding:0">',
    '<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#222;max-width:560px;margin:0 auto;padding:20px">',
    ...htmlParts,
    `<p style="margin:28px 0 0 0;font-size:12px;color:#777">${escapeHtml(footer.reason)} ${a(footer.unsubscribeUrl, 'Unsubscribe')} or turn emails off on your ${a(footer.profileUrl, 'badges page')}.</p>`,
    '</div>',
    '</body></html>',
  ].join('\n');

  return { subject: clean(subject), text, html };
};

const greeting = (name?: string) =>
  name && clean(name) ? `Hi ${clean(name)},` : 'Hi,';

// The badge and rankings sections, shared by the digest and the reminder.
const newsBlocks = (
  badges: DigestBadge[],
  standings: StandingChange[],
  links: DigestLinks
): Block[] => [
  ...(badges.length
    ? [
        h(`New badges (${badges.length})`),
        {
          kind: 'list' as const,
          items: badges.map((b) => {
            const a = catalogById.get(b.achievementId)!;
            const by = b.appName ? ` (earned by ${clean(b.appName)})` : '';
            return {
              strong: `${a.icon} ${a.name}`,
              text: `${a.description}${by}`,
            };
          }),
        },
        link(links.profileUrl, 'See all your badges'),
      ]
    : []),
  ...(standings.length
    ? [
        h('Rankings'),
        {
          kind: 'list' as const,
          items: standings.map((c) => ({ text: describeStanding(c) })),
        },
        link(links.leaderboardUrl, 'See the rankings'),
      ]
    : []),
];

// ── the weekly digest ────────────────────────────────────────────────────────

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
  const intro = content.firstDigest
    ? 'This is your RobocodeJs weekly summary. We send it on Thursdays, only in weeks when your bots have done something worth telling you about.'
    : 'Here is what your bots got up to this week.';
  return renderBlocks(
    subjectFor(badges, content.standings),
    [
      p(greeting(content.recipientName)),
      p(intro),
      ...newsBlocks(badges, content.standings, links),
    ],
    {
      reason:
        'You are getting this email because you have a RobocodeJs account. It only arrives in weeks with news.',
      unsubscribeUrl: links.unsubscribeUrl,
      profileUrl: links.profileUrl,
    }
  );
};

// ── the "it's been a while" reminder ─────────────────────────────────────────

export interface ReminderContent {
  recipientName?: string;
  // This week's news, folded in so a lapsed user never gets two emails at once.
  badges: DigestBadge[];
  standings: StandingChange[];
  // The user's best-ranked bot right now, if any is on the board.
  best?: { name: string; rank: number; rating: number };
  // True when at least one of their bots is still being picked for ranked
  // matches. Ranked play drops a bot once it, or its owner, has been idle
  // three months (AppService.getLadderCandidates), and an owner away two
  // months hasn't edited in two months either, so the email says so: sign in
  // and edit a bot to keep it in. Only claimed when it is true for this user.
  ladderEligible: boolean;
}

export interface ReminderLinks extends DigestLinks {
  homeUrl: string;
  learnUrl: string;
}

export const renderReminder = (
  content: ReminderContent,
  links: ReminderLinks
): RenderedEmail => {
  const badges = knownBadges(content.badges);
  const blocks: Block[] = [
    p(greeting(content.recipientName)),
    p(
      content.ladderEligible
        ? 'It has been a couple of months since you last visited RobocodeJs. Your bots have kept fighting ranked matches while you were away.'
        : 'It has been a couple of months since you last visited RobocodeJs.'
    ),
  ];
  if (content.best) {
    blocks.push(
      p(
        `Your best bot, ${clean(content.best.name)}, is ranked #${content.best.rank} with a rating of ${Math.round(content.best.rating)}.`
      )
    );
  }
  if (content.ladderEligible) {
    blocks.push(
      p(
        'Ranked matches only pick bots edited in the last three months by an owner active in that time, so yours will stop competing in about a month. Sign in and make a change to a bot to keep it in.'
      )
    );
  }
  blocks.push(...newsBlocks(badges, content.standings, links));
  blocks.push(
    p(
      'Want to try something new? Tweak a bot and watch it fight, or pick up a lesson where you left off.'
    ),
    link(links.homeUrl, 'Open RobocodeJs'),
    link(links.learnUrl, 'Lessons')
  );
  return renderBlocks(
    content.ladderEligible
      ? 'Your bots are still competing on RobocodeJs'
      : 'It has been a while on RobocodeJs',
    blocks,
    {
      reason:
        'You are getting this one-time note because you have a RobocodeJs account and have not visited in two months.',
      unsubscribeUrl: links.unsubscribeUrl,
      profileUrl: links.profileUrl,
    }
  );
};

// ── the welcome email ────────────────────────────────────────────────────────

export interface WelcomeLinks {
  homeUrl: string;
  learnUrl: string;
  docsUrl: string;
  leaderboardUrl: string;
  profileUrl: string;
  unsubscribeUrl: string;
}

export const renderWelcome = (
  recipientName: string | undefined,
  links: WelcomeLinks
): RenderedEmail =>
  renderBlocks(
    'Welcome to RobocodeJs',
    [
      p(greeting(recipientName)),
      p(
        'Welcome to RobocodeJs, where you program tanks in JavaScript and send them into battle.'
      ),
      p(
        'Your account comes with a few starter bots, already fighting in your arena. A good first step is to open one, change something small, and watch how it fights differently.'
      ),
      h('Where to go next'),
      {
        kind: 'list',
        items: [
          {
            strong: 'Lessons',
            text: 'a step-by-step path from your first bot to radar, aiming and teamwork.',
          },
          {
            strong: 'Docs',
            text: 'the full bot API: movement, turret, radar, timers and messages.',
          },
          {
            strong: 'Rankings',
            text: 'once you have written a bot of your own, it competes in ranked matches against other players and earns a rating.',
          },
          {
            strong: 'Badges',
            text: 'earned for what your bots actually do, from your first kill to the top of the rankings.',
          },
        ],
      },
      link(links.learnUrl, 'Start the lessons'),
      link(links.docsUrl, 'Read the docs'),
      link(links.homeUrl, 'Open RobocodeJs'),
      p(
        'We will email you on Thursdays only in weeks when your bots earn badges or climb the rankings, and once if you have been away for a couple of months. Nothing else.'
      ),
    ],
    {
      reason:
        'You are getting this email because you just created a RobocodeJs account.',
      unsubscribeUrl: links.unsubscribeUrl,
      profileUrl: links.profileUrl,
    }
  );
