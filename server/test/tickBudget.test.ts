import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The per-tick time budget (GitHub #507), end to end: real isolates, a real
// Environment tick loop, driven through LadderService's ephemeral match (the
// same path that stalled in prod). The budget is lowered to 200 ms so an app
// whose five bots each burn ~100-400 ms per TICK is far over it on any
// machine, while every individual handler stays under SANDBOX_TIMEOUT_MS.

// Pure compute, no host calls: ~N ms on a typical runner.
const burn = (iterations: number) =>
  `let s = 0; for (let i = 0; i < ${iterations}; i++) s = (s + i * 7) % 1000003;`;

const APP_ROWS: Record<string, { source: string }> = {
  aggressor: {
    source: `
      bot.on(Event.START, () => { bot.setSpeed(5) })
      clock.on(Event.TICK, () => {
        bot.radar.scan().catch(() => {})
        if (bot.turret.isReady()) bot.turret.fire().catch(() => {})
        bot.turret.turn(7).catch(() => {})
      })`,
  },
  // Every TICK, every bot burns compute: well over a 200 ms tick in total.
  slowpoke: {
    source: `clock.on(Event.TICK, () => { ${burn(40_000_000)} })`,
  },
  // Heavy one-off START, trivial TICKs: START ticks are exempt.
  slowstart: {
    source: `
      bot.on(Event.START, () => { ${burn(40_000_000)} })
      clock.on(Event.TICK, () => {})`,
  },
};

const claims = new Map<string, string>();
const brokenWrites: string[] = [];
vi.mock('../src/util/db', () => ({
  default: {
    query: (arg: unknown) => {
      const text =
        typeof arg === 'string'
          ? arg
          : ((arg as { text?: string })?.text ?? '');
      const values =
        typeof arg === 'string'
          ? []
          : ((arg as { values?: unknown[] })?.values ?? []);
      if (/FROM app WHERE id=\$1/i.test(text)) {
        const id = values[0] as string;
        const row = APP_ROWS[id];
        if (!row) return Promise.resolve({ rows: [], rowCount: 0 });
        return Promise.resolve({
          rows: [
            {
              userId: `owner-${id}`,
              name: id,
              source: row.source,
              rating: 1500,
              ratingGames: 0,
              broken: false,
            },
          ],
          rowCount: 1,
        });
      }
      if (/UPDATE app SET broken=\$2/i.test(text) && values[1] === true)
        brokenWrites.push(values[0] as string);
      if (/INSERT INTO ladder_claim/i.test(text)) {
        const [a, b, token] = values as string[];
        for (const id of [a, b]) if (!claims.has(id)) claims.set(id, token);
        return Promise.resolve({ rows: [], rowCount: 2 });
      }
      if (/SELECT appId, token FROM ladder_claim/i.test(text)) {
        const rows = (values as string[])
          .filter((id) => claims.has(id))
          .map((id) => ({ appid: id, token: claims.get(id) }));
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (/DELETE FROM ladder_claim/i.test(text)) {
        const [a, b, token] = values as string[];
        for (const id of [a, b])
          if (claims.get(id) === token) claims.delete(id);
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    },
  },
}));

import ladderService from '../src/services/LadderService';
import { logger } from '../src/util/logger';
import { tickBudgetMs } from '../src/types/environment';

describe('per-tick time budget (integration)', () => {
  const saved = process.env.TICK_BUDGET_MS;
  let warn: ReturnType<typeof vi.spyOn>;
  const tickFaults = () =>
    warn.mock.calls
      .map(([o]) => o as Record<string, unknown>)
      .filter((o) => o?.event === 'bot.fault' && o?.kind === 'tick-budget');

  beforeEach(() => {
    process.env.TICK_BUDGET_MS = '200';
    brokenWrites.length = 0;
    warn = vi.spyOn(logger, 'warn');
  });
  afterEach(() => {
    process.env.TICK_BUDGET_MS = saved;
    vi.restoreAllMocks();
  });

  it('faults an app that blows the budget, which decides the match against it', async () => {
    const res = await ladderService.runOneMatch('aggressor', 'slowpoke', {
      seed: 7,
      timeoutMs: 60000,
    });
    const faults = tickFaults();
    expect(faults.length).toBe(1);
    expect(faults[0]).toMatchObject({
      appId: 'slowpoke',
      timedOut: true,
      budgetMs: 200,
    });
    expect(faults[0].tickMs as number).toBeGreaterThan(200);
    // Every slowpoke bot crashed, so the match decides instead of stalling to
    // the timeout, the result is rated, and the app is benched as broken.
    expect(res.decided).toBe(true);
    expect(res.winnerId).toBe('aggressor');
    expect(res.b?.broken).toBe(true);
    expect(brokenWrites).toContain('slowpoke');
  }, 70000);

  it('exempts the START tick, so heavy one-off setup is not faulted', async () => {
    await ladderService.runOneMatch('aggressor', 'slowstart', {
      seed: 7,
      // Long enough for START and a run of TICKs; the outcome doesn't matter.
      timeoutMs: 4000,
    });
    expect(tickFaults()).toEqual([]);
  }, 20000);

  it('reads its budget from TICK_BUDGET_MS, defaulting to 1 s, 0 disabling', () => {
    process.env.TICK_BUDGET_MS = '';
    expect(tickBudgetMs()).toBe(1000);
    delete process.env.TICK_BUDGET_MS;
    expect(tickBudgetMs()).toBe(1000);
    process.env.TICK_BUDGET_MS = '0';
    expect(tickBudgetMs()).toBe(0);
    process.env.TICK_BUDGET_MS = 'nonsense';
    expect(tickBudgetMs()).toBe(1000);
  });
});

describe('arena.slow (feeds the robocodejs-arena-slow alarm)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.ARENA_SLOW_TICK_MS;
  });

  const slowLogs = (warn: ReturnType<typeof vi.spyOn>) =>
    warn.mock.calls.filter(
      ([o]) => (o as { event?: string })?.event === 'arena.slow'
    );

  it('logs a slow arena at most once a minute, and never a fast one', async () => {
    const { default: Environment } = await import('../src/types/environment');
    const { default: Arena } = await import('../src/types/arena');
    const env = new Environment(new Arena('arena-1', 'u')) as unknown as {
      avgTickMs: number;
      maybeLogSlow: () => void;
    };
    const warn = vi.spyOn(logger, 'warn');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));

    env.avgTickMs = 800; // under the 1 s default
    env.maybeLogSlow();
    expect(slowLogs(warn)).toHaveLength(0);

    env.avgTickMs = 1500;
    env.maybeLogSlow();
    env.maybeLogSlow(); // same minute: throttled
    expect(slowLogs(warn)).toHaveLength(1);
    expect(slowLogs(warn)[0][0]).toMatchObject({
      arenaId: 'arena-1',
      avgTickMs: 1500,
    });

    vi.setSystemTime(new Date('2026-12-06T12:01:01Z'));
    env.maybeLogSlow();
    expect(slowLogs(warn)).toHaveLength(2);

    // Threshold is env-tunable.
    process.env.ARENA_SLOW_TICK_MS = '2000';
    vi.setSystemTime(new Date('2026-12-06T12:03:00Z'));
    env.maybeLogSlow();
    expect(slowLogs(warn)).toHaveLength(2);
  });
});
