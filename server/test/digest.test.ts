import { describe, it, expect } from 'vitest';
import {
  dueWeek,
  latestSlot,
  weekKey,
  windowStart,
  standingChanges,
  renderDigest,
  renderReminder,
  renderWelcome,
  knownBadges,
  hasNews,
  Standing,
} from '../src/util/digest';

// Thursday 19:00 UTC, the production default.
const THURSDAY = { dayOfWeek: 4, hourUtc: 19 };
const HOUR = 60 * 60 * 1000;

describe('digest schedule', () => {
  it('finds the most recent Thursday slot at or before now', () => {
    // 2026-12-10 is a Thursday.
    expect(
      latestSlot(new Date('2026-12-10T19:00:00Z'), THURSDAY).toISOString()
    ).toBe('2026-12-10T19:00:00.000Z');
    expect(
      latestSlot(new Date('2026-12-10T18:59:00Z'), THURSDAY).toISOString()
    ).toBe('2026-12-03T19:00:00.000Z');
    expect(
      latestSlot(new Date('2026-12-14T08:00:00Z'), THURSDAY).toISOString()
    ).toBe('2026-12-10T19:00:00.000Z');
  });

  it('crosses month and year boundaries', () => {
    // 2027-01-01 is a Friday; the slot before it is Thursday 2026-12-31.
    expect(
      latestSlot(new Date('2027-01-01T10:00:00Z'), THURSDAY).toISOString()
    ).toBe('2026-12-31T19:00:00.000Z');
  });

  it('keys a week by its slot date', () => {
    expect(weekKey(new Date('2026-12-10T19:00:00Z'))).toBe('2026-12-10');
  });

  it('is due only within maxLate of the slot', () => {
    expect(dueWeek(new Date('2026-12-10T20:00:00Z'), THURSDAY, 24 * HOUR)).toBe(
      '2026-12-10'
    );
    // Down all Thursday and Friday: skip rather than send a stale digest.
    expect(
      dueWeek(new Date('2026-12-12T20:00:00Z'), THURSDAY, 24 * HOUR)
    ).toBeNull();
  });

  it('starts the badge window where the last run ended, at most two weeks back', () => {
    const end = new Date('2026-12-10T19:00:00Z');
    const prev = new Date('2026-12-03T19:05:00Z');
    expect(windowStart(end, prev)).toEqual(prev);
    expect(windowStart(end)).toEqual(new Date('2026-12-03T19:00:00Z'));
    // Off for months: only the last week counts, not everything since.
    expect(windowStart(end, new Date('2026-06-01T00:00:00Z'))).toEqual(
      new Date('2026-12-03T19:00:00Z')
    );
  });
});

const standing = (over: Partial<Standing>): Standing => ({
  appId: 'a1',
  ownerUserId: 'u1',
  name: 'Spinner',
  rating: 1500,
  games: 40,
  rank: 10,
  ...over,
});
const baseline = (...rows: Standing[]) =>
  new Map(rows.map((r) => [r.appId, r]));

describe('standingChanges', () => {
  it('reports a rating gain at or above the threshold', () => {
    const changes = standingChanges(
      [standing({ rating: 1560 })],
      baseline(standing({ rating: 1510 })),
      true
    );
    expect(changes).toHaveLength(1);
    expect(changes[0].kinds).toEqual(['rating']);
    expect(changes[0].previousRating).toBe(1510);
  });

  it('ignores small gains and every drop', () => {
    expect(
      standingChanges(
        [standing({ rating: 1540, rank: 9 })],
        baseline(standing({ rating: 1500, rank: 10 })),
        true
      )
    ).toEqual([]);
    expect(
      standingChanges(
        [standing({ rating: 1400, rank: 20 })],
        baseline(standing({ rating: 1500, rank: 10 })),
        true
      )
    ).toEqual([]);
  });

  it('reports a climb of rankGain places or more', () => {
    const [c] = standingChanges(
      [standing({ rank: 14, games: 48 })],
      baseline(standing({ rank: 30 })),
      true
    );
    expect(c.kinds).toContain('climb');
    expect(c.kinds).toContain('tier'); // crossed into the visible top 20
  });

  it('reports crossing a tier even by one place', () => {
    const [c] = standingChanges(
      [standing({ rank: 3, games: 41 })],
      baseline(standing({ rank: 4 })),
      true
    );
    expect(c.kinds).toEqual(['tier']);
  });

  it('ignores a climb by a bot that played no games (it drifted up as others left)', () => {
    expect(
      standingChanges(
        [standing({ rank: 9 })],
        baseline(standing({ rank: 30 })),
        true
      )
    ).toEqual([]);
  });

  it('ignores apps still in placement on either side', () => {
    expect(
      standingChanges(
        [standing({ games: 10, rating: 1700 })],
        baseline(standing({ games: 5 })),
        true
      )
    ).toEqual([]);
  });

  it('treats a newly established app on the board as a debut, but not on the first run', () => {
    const now = [standing({ games: 25, rank: 7 })];
    const before = baseline(standing({ games: 15 }));
    expect(standingChanges(now, before, true)[0].kinds).toEqual(['debut']);
    expect(standingChanges(now, new Map(), false)).toEqual([]);
    // Off the visible board: not news.
    expect(
      standingChanges([standing({ games: 25, rank: 40 })], before, true)
    ).toEqual([]);
  });

  it('honours custom thresholds', () => {
    expect(
      standingChanges(
        [standing({ rating: 1520 })],
        baseline(standing({ rating: 1500 })),
        true,
        { ratingGain: 20, rankGain: 3 }
      )
    ).toHaveLength(1);
  });
});

const LINKS = {
  profileUrl: 'https://robocodejs.com/profile',
  leaderboardUrl: 'https://robocodejs.com/leaderboard',
  unsubscribeUrl: 'https://robocodejs.com/unsubscribe?u=x&t=y',
};

describe('renderDigest', () => {
  it('names a single badge in the subject and lists it with its bot', () => {
    const email = renderDigest(
      {
        recipientName: 'Ada',
        badges: [{ achievementId: 'ladder-first-win', appName: 'Spinner' }],
        standings: [],
        firstDigest: false,
      },
      LINKS
    );
    expect(email.subject).toBe('You earned First Blood on RobocodeJs');
    expect(email.text).toContain('First Blood');
    expect(email.text).toContain('earned by Spinner');
    expect(email.text).toContain(LINKS.unsubscribeUrl);
    expect(email.html).toContain('Unsubscribe');
  });

  it('counts several badges and puts ranked ones first', () => {
    const email = renderDigest(
      {
        badges: [
          { achievementId: 'first-kill' },
          { achievementId: 'ladder-first-win' },
        ],
        standings: [],
        firstDigest: false,
      },
      LINKS
    );
    expect(email.subject).toBe('You earned 2 new badges on RobocodeJs');
    expect(email.text.indexOf('First Blood')).toBeLessThan(
      email.text.indexOf('First Kill')
    );
  });

  it('leads with the best-placed climb when there are no badges', () => {
    const email = renderDigest(
      {
        badges: [],
        standings: [
          {
            appId: 'a1',
            name: 'Spinner',
            kinds: ['climb', 'tier'],
            rating: 1650,
            previousRating: 1600,
            rank: 8,
            previousRank: 14,
          },
        ],
        firstDigest: false,
      },
      LINKS
    );
    expect(email.subject).toBe('Spinner is now #8 on RobocodeJs');
    expect(email.text).toContain('Spinner climbed from #14 to #8');
  });

  it('explains itself on the first digest', () => {
    const email = renderDigest(
      {
        badges: [{ achievementId: 'first-kill' }],
        standings: [],
        firstDigest: true,
      },
      LINKS
    );
    expect(email.text).toContain('weekly summary');
  });

  it('escapes bot names in HTML and strips control characters from the subject', () => {
    const email = renderDigest(
      {
        badges: [],
        standings: [
          {
            appId: 'a1',
            name: '<b>evil</b>\r\nBcc: x@y.z',
            kinds: ['debut'],
            rating: 1600,
            rank: 5,
          },
        ],
        firstDigest: false,
      },
      LINKS
    );
    expect(email.html).not.toContain('<b>evil</b>');
    expect(email.html).toContain('&lt;b&gt;evil&lt;/b&gt;');
    expect(email.subject).not.toMatch(/[\r\n]/);
  });

  it('carries no images or tracking', () => {
    const email = renderDigest(
      {
        badges: [{ achievementId: 'first-kill' }],
        standings: [],
        firstDigest: false,
      },
      LINKS
    );
    expect(email.html).not.toMatch(/<img/i);
  });
});

describe('knownBadges / hasNews', () => {
  it('drops retired badge ids', () => {
    expect(
      knownBadges([{ achievementId: 'gone' }, { achievementId: 'first-kill' }])
    ).toEqual([{ achievementId: 'first-kill' }]);
  });

  it('has news only with a badge or a standing change', () => {
    expect(hasNews({ badges: [], standings: [], firstDigest: true })).toBe(
      false
    );
  });
});

const REMINDER_LINKS = {
  ...LINKS,
  homeUrl: 'https://robocodejs.com/',
  learnUrl: 'https://robocodejs.com/learn',
};

describe('renderReminder', () => {
  it('warns about leaving ranked play only when the user is still in it', () => {
    const inLadder = renderReminder(
      {
        recipientName: 'Ada',
        badges: [],
        standings: [],
        best: { name: 'Spinner', rank: 6, rating: 1688.4 },
        ladderEligible: true,
      },
      REMINDER_LINKS
    );
    expect(inLadder.subject).toBe(
      'Your bots are still competing on RobocodeJs'
    );
    expect(inLadder.text).toContain(
      'Spinner, is ranked #6 with a rating of 1688'
    );
    expect(inLadder.text).toContain('stop competing');

    const out = renderReminder(
      { badges: [], standings: [], ladderEligible: false },
      REMINDER_LINKS
    );
    expect(out.subject).toBe('It has been a while on RobocodeJs');
    expect(out.text).not.toContain('stop competing');
    expect(out.text).not.toContain('Your best bot');
  });

  it("folds in the week's news", () => {
    const email = renderReminder(
      {
        badges: [{ achievementId: 'first-kill' }],
        standings: [],
        ladderEligible: false,
      },
      REMINDER_LINKS
    );
    expect(email.text).toContain('First Kill');
    expect(email.text).toContain(LINKS.unsubscribeUrl);
  });
});

describe('renderWelcome', () => {
  it('greets by name and points at the lessons, with an unsubscribe link', () => {
    const email = renderWelcome('Ada', {
      homeUrl: 'https://robocodejs.com/',
      learnUrl: 'https://robocodejs.com/learn',
      docsUrl: 'https://robocodejs.com/learn/docs',
      leaderboardUrl: LINKS.leaderboardUrl,
      profileUrl: LINKS.profileUrl,
      unsubscribeUrl: LINKS.unsubscribeUrl,
    });
    expect(email.subject).toBe('Welcome to RobocodeJs');
    expect(email.text).toMatch(/^Hi Ada,/);
    expect(email.text).toContain('https://robocodejs.com/learn');
    expect(email.text).toContain(LINKS.unsubscribeUrl);
    expect(email.html).toContain('Start the lessons');
    expect(email.html).not.toMatch(/<img/i);
  });

  it('escapes a hostile display name', () => {
    const email = renderWelcome('<script>x</script>', {
      homeUrl: 'h',
      learnUrl: 'l',
      docsUrl: 'd',
      leaderboardUrl: 'b',
      profileUrl: 'p',
      unsubscribeUrl: 'u',
    });
    expect(email.html).not.toContain('<script>');
  });
});
