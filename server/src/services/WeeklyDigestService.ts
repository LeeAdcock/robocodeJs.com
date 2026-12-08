import os from 'node:os';
import digestService, { DigestRun } from './DigestService';
import appService from './AppService';
import { evaluateAccountAchievements } from '../util/awardAchievements';
import {
  DEFAULT_THRESHOLDS,
  DigestBadge,
  DigestSchedule,
  DigestThresholds,
  dueWeek,
  hasNews,
  knownBadges,
  RenderedEmail,
  renderDigest,
  renderReminder,
  Standing,
  standingChanges,
  windowStart,
} from '../util/digest';
import {
  EmailTransport,
  createTransport,
  unsubscribeApiUrl,
  unsubscribePageUrl,
} from '../util/email';
import { PUBLIC_ORIGIN } from '../util/publicOrigin';
import { isUntouchedStarter } from '../util/starterBots';
import { logger, LogEvent } from '../util/logger';
import { UserId } from '../types/user';

// The weekly email digest: once a week, email every user whose week had news
// (badges earned, or a bot that climbed the rankings significantly), and nobody
// else. On by default for every account with an address; one-click unsubscribe
// in every email and a toggle on the badges page.
//
// The same run sends the one-time "it's been a while" reminder to users last
// active 60-90 days ago (EMAIL_INACTIVE_DAYS / EMAIL_INACTIVE_MAX_DAYS), in
// place of that week's digest and with its news folded in, so nobody gets two
// emails in one week. One per absence, keyed by the last-active date.
//
// The loop wakes every `checkIntervalMs`, asks util/digest.ts whether a week is
// due, and if so tries to claim it (DigestService.claimRun). Only the instance
// that wins the claim does any work, and each send is claimed individually
// before it goes out, so overlapping instances never double-send.
//
// Opt-in at the process level (index.ts starts it only when
// EMAIL_DIGEST_ENABLED=true and not under test), because it sends real email.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const envInt = (name: string, fallback: number): number => {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};

export interface DigestConfig {
  schedule: DigestSchedule;
  thresholds: DigestThresholds;
  // How often the loop checks whether a digest is due.
  checkIntervalMs: number;
  // How long after its slot a week may still be sent.
  maxLateMs: number;
  // A claimed run whose lease is older than this may be taken over.
  leaseMs: number;
  // Pause between sends, to stay well inside SES's per-second send rate.
  sendGapMs: number;
  // The one-time "it's been a while" reminder goes to users last active
  // between these many days ago (0 disables it). The upper bound is what keeps
  // switching it on from emailing every account that went quiet years ago: it
  // only ever reaches people who are lapsing now. 90 matches the ladder's
  // three-month activity gate, which the email warns about.
  inactiveDays: number;
  inactiveMaxDays: number;
}

export const digestConfigFromEnv = (): DigestConfig => ({
  schedule: {
    // Thursday afternoon: 19:00 UTC is 2pm US Eastern in winter, 3pm in summer.
    dayOfWeek: envInt('EMAIL_DIGEST_DAY', 4),
    hourUtc: envInt('EMAIL_DIGEST_HOUR_UTC', 19),
  },
  thresholds: {
    ratingGain: envInt(
      'EMAIL_DIGEST_RATING_GAIN',
      DEFAULT_THRESHOLDS.ratingGain
    ),
    rankGain: envInt('EMAIL_DIGEST_RANK_GAIN', DEFAULT_THRESHOLDS.rankGain),
  },
  checkIntervalMs: 10 * MINUTE_MS,
  maxLateMs: envInt('EMAIL_DIGEST_MAX_LATE_HOURS', 24) * HOUR_MS,
  leaseMs: 30 * MINUTE_MS,
  sendGapMs: envInt('EMAIL_DIGEST_SEND_GAP_MS', 200),
  inactiveDays: envInt('EMAIL_INACTIVE_DAYS', 60),
  inactiveMaxDays: envInt('EMAIL_INACTIVE_MAX_DAYS', 90),
});

export interface DigestRunResult {
  weekKey: string;
  recipients: number;
  sent: number;
  // Of `sent`, how many were the inactivity reminder rather than the digest.
  reminders: number;
  failed: number;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

export class WeeklyDigestService {
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(
    private readonly makeTransport: () => EmailTransport = createTransport,
    private readonly clock: () => Date = () => new Date()
  ) {}

  isRunning = (): boolean => this.running;

  // Start the loop. Refuses (logs, returns false) when the config it needs is
  // missing, rather than starting a loop that would fail every Thursday.
  start = (config: DigestConfig = digestConfigFromEnv()): boolean => {
    if (this.running) return true;
    const missing = ['EMAIL_UNSUBSCRIBE_SECRET', 'EMAIL_FROM'].filter(
      (name) =>
        !process.env[name] &&
        !(name === 'EMAIL_FROM' && process.env.EMAIL_TRANSPORT === 'log')
    );
    if (missing.length) {
      logger.error(
        { event: LogEvent.EMAIL_DIGEST, missing },
        'weekly digest not started: missing configuration'
      );
      return false;
    }
    this.running = true;
    logger.info(
      { event: LogEvent.EMAIL_DIGEST, schedule: config.schedule },
      'weekly digest loop started'
    );
    const tick = async () => {
      if (!this.running) return;
      await this.checkOnce(config);
      if (this.running) {
        this.timer = setTimeout(() => void tick(), config.checkIntervalMs);
        this.timer.unref();
      }
    };
    void tick();
    return true;
  };

  stop = (): void => {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  };

  // One check: run this week's digest if it is due and nobody has claimed it.
  // Never throws.
  checkOnce = async (config: DigestConfig): Promise<DigestRunResult | null> => {
    if (this.busy) return null;
    this.busy = true;
    try {
      const now = this.clock();
      const week = dueWeek(now, config.schedule, config.maxLateMs);
      if (!week) return null;
      const run = await digestService.claimRun(
        week,
        now,
        new Date(now.getTime() - config.leaseMs),
        windowStart
      );
      if (!run) return null;
      return await this.runWeek(run, config);
    } catch (err) {
      logger.error(
        { event: LogEvent.EMAIL_DIGEST, err },
        'weekly digest check failed'
      );
      return null;
    } finally {
      this.busy = false;
    }
  };

  // Build and send one claimed week. The rank baseline is saved only after the
  // sends, so a run killed partway is resumed (by lease takeover) with the same
  // rank news, and the per-user claims skip whoever was already emailed.
  runWeek = async (
    run: DigestRun,
    config: DigestConfig
  ): Promise<DigestRunResult> => {
    const transport = this.makeTransport();
    const recipients = await digestService.recipients();

    // Anniversary has no triggering event: it only unlocks when account badges
    // are re-evaluated, normally on a profile visit. Do that here for accounts
    // old enough, so the email is how someone who drifted away hears about it.
    // Its unlock time is "now", inside this run's window, which ends at claim time.
    const yearAgo = run.windowEnd.getTime() - 365 * 24 * HOUR_MS;
    for (const r of recipients) {
      if (r.createdTimestamp && r.createdTimestamp.getTime() <= yearAgo) {
        await evaluateAccountAchievements(r.userId, r.createdTimestamp);
      }
    }

    // The badge window runs to now rather than to the claim time, so an
    // Anniversary unlocked just above is included. finishRun records this as
    // the window's end, so next week starts exactly here.
    const badgesUntil = this.clock();
    const [badges, standings, baseline, sentBefore] = await Promise.all([
      digestService.badgesBetween(run.windowStart, badgesUntil),
      appService.getBoardStandings(),
      digestService.snapshot(),
      digestService.previouslySent(run.weekKey),
    ]);
    const seeded = baseline.size > 0;

    const badgesByUser = new Map<UserId, DigestBadge[]>();
    for (const b of badges) {
      const list = badgesByUser.get(b.userId) ?? [];
      list.push({ achievementId: b.achievementId, appName: b.appName });
      badgesByUser.set(b.userId, list);
    }
    const standingsByUser = new Map<UserId, typeof standings>();
    for (const s of standings) {
      const list = standingsByUser.get(s.ownerUserId) ?? [];
      list.push(s);
      standingsByUser.set(s.ownerUserId, list);
    }

    const DAY_MS = 24 * HOUR_MS;
    const lapsedSince = (r: (typeof recipients)[number]) =>
      r.lastActiveAt ?? r.createdTimestamp;
    const isLapsing = (r: (typeof recipients)[number]) => {
      const since = lapsedSince(r);
      if (!since || config.inactiveDays <= 0) return false;
      const days = (run.windowEnd.getTime() - since.getTime()) / DAY_MS;
      return days >= config.inactiveDays && days < config.inactiveMaxDays;
    };
    // Owners with a bot still in ranked play, fetched only if anyone is lapsing.
    let ladderOwners: Set<UserId> | undefined;
    const inLadder = async (userId: UserId) => {
      if (!ladderOwners) {
        const candidates = await appService.getLadderCandidates();
        ladderOwners = new Set(
          candidates
            .filter((c) => !isUntouchedStarter(c.source))
            .map((c) => c.userId)
        );
      }
      return ladderOwners.has(userId);
    };
    const links = {
      profileUrl: `${PUBLIC_ORIGIN}/profile`,
      leaderboardUrl: `${PUBLIC_ORIGIN}/leaderboard`,
    };

    let sent = 0;
    let reminders = 0;
    let failed = 0;
    let lastRenew = Date.now();
    for (const r of recipients) {
      const mine: Standing[] = standingsByUser.get(r.userId) ?? [];
      const content = {
        recipientName: r.name,
        badges: knownBadges(badgesByUser.get(r.userId) ?? []),
        standings: standingChanges(mine, baseline, seeded, config.thresholds),
        firstDigest: !sentBefore.has(r.userId),
      };
      const lapsing = isLapsing(r);
      if (!lapsing && !hasNews(content)) continue;

      // One email per user per week, whichever kind: the week's claim comes
      // first, so a resumed run can't send a reminder and then a digest.
      const token = await digestService.claimSend(
        r.userId,
        run.weekKey,
        this.clock()
      );
      if (!token) continue;

      let email: RenderedEmail | undefined;
      let reminder: { key: string; token: string } | undefined;
      try {
        if (lapsing) {
          // Once per lapse: keyed by the last-active date, so someone who
          // comes back and later drifts off again can be reminded again.
          const key = lapsedSince(r)!.toISOString();
          const evToken = await digestService.claimEvent(
            r.userId,
            'inactive',
            key,
            this.clock()
          );
          if (evToken) {
            reminder = { key, token: evToken };
            const best = mine
              .filter((s) => s.rank !== undefined)
              .sort((a, b) => a.rank! - b.rank!)[0];
            email = renderReminder(
              {
                recipientName: r.name,
                badges: content.badges,
                standings: content.standings,
                best: best
                  ? { name: best.name, rank: best.rank!, rating: best.rating }
                  : undefined,
                ladderEligible: await inLadder(r.userId),
              },
              {
                ...links,
                homeUrl: `${PUBLIC_ORIGIN}/`,
                learnUrl: `${PUBLIC_ORIGIN}/learn`,
                unsubscribeUrl: unsubscribePageUrl(r.userId),
              }
            );
          }
        }
        if (!email && hasNews(content)) {
          email = renderDigest(content, {
            ...links,
            unsubscribeUrl: unsubscribePageUrl(r.userId),
          });
        }
        if (!email) {
          // Lapsing, already reminded for this lapse, and no news this week.
          await digestService.markSend(r.userId, run.weekKey, token, 'skipped');
          continue;
        }

        await transport.send({
          ...email,
          to: r.email,
          listUnsubscribeUrl: unsubscribeApiUrl(r.userId),
        });
        await digestService.markSend(r.userId, run.weekKey, token, 'sent');
        if (reminder) {
          await digestService.markEvent(
            r.userId,
            'inactive',
            reminder.key,
            reminder.token,
            'sent'
          );
          reminders++;
        }
        sent++;
      } catch (err) {
        failed++;
        await digestService
          .markSend(r.userId, run.weekKey, token, 'failed')
          .catch(() => undefined);
        if (reminder) {
          await digestService
            .markEvent(
              r.userId,
              'inactive',
              reminder.key,
              reminder.token,
              'failed'
            )
            .catch(() => undefined);
        }
        // userId only: an address is personal data and stays out of the logs.
        logger.warn(
          { event: LogEvent.EMAIL_DIGEST, err, userId: r.userId },
          'weekly digest send failed'
        );
      }

      if (Date.now() - lastRenew > config.leaseMs / 3) {
        await digestService.renewRun(run, this.clock());
        lastRenew = Date.now();
      }
      if (config.sendGapMs > 0) await sleep(config.sendGapMs);
    }

    await digestService.saveSnapshot(standings, this.clock());
    await digestService.finishRun(run, this.clock(), sent, badgesUntil);

    const result = {
      weekKey: run.weekKey,
      recipients: recipients.length,
      sent,
      reminders,
      failed,
    };
    logger.info(
      { event: LogEvent.EMAIL_DIGEST, ...result, host: os.hostname() },
      'weekly digest finished'
    );
    return result;
  };
}

export default new WeeklyDigestService();
