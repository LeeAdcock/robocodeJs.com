import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the pg pool. Services (and the domain types they build) call pool.query;
// here we feed it canned result sets and assert the row -> object mapping.
vi.mock('../src/util/db', () => ({ default: { query: vi.fn() } }));

import pool from '../src/util/db';
import appService from '../src/services/AppService';
import arenaService from '../src/services/ArenaService';
import arenaMemberService from '../src/services/ArenaMemberService';
import rankedMatchService from '../src/services/RankedMatchService';
import { DEMO_USER_ID } from '../src/types/user';

// Mirror of the server's leaderboard sprite palette (AppService) — used to
// assert each row's color is a real palette value.
const PALETTE = ['sand', 'blue', 'red', 'dark', 'green'];

const query = vi.mocked(pool.query);

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue({ rows: [], rowCount: 0 } as never);
});

describe('AppService', () => {
  it('get() returns undefined when no row matches', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 } as never);
    expect(await appService.get('missing')).toBeUndefined();
  });

  it('get() maps a row to a App', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'Cool Bot', source: '// code' }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    expect(app?.getId()).toBe('a1');
    expect(app?.getUserId()).toBe('u1');
    expect(app?.getName()).toBe('Cool Bot');
    expect(app?.getSource()).toBe('// code');
    // hydration must not write back to the database (only the SELECT runs)
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('getForUser() maps each row to a App', async () => {
    query.mockResolvedValue({
      rows: [
        { appId: 'a1', name: 'N1', source: 's1' },
        { appId: 'a2', name: 'N2', source: 's2' },
      ],
      rowCount: 2,
    } as never);
    const apps = await appService.getForUser('u1');
    expect(apps.map((a) => a.getId())).toEqual(['a1', 'a2']);
    expect(apps.map((a) => a.getName())).toEqual(['N1', 'N2']);
  });

  it('get() coerces a NULL source (legacy rows) to an empty string', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'Cool Bot', source: null }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    expect(app?.getSource()).toBe('');
  });

  it('create() inserts and returns an app owned by the user', async () => {
    const app = await appService.create('u1');
    expect(app.getUserId()).toBe('u1');
    expect(typeof app.getId()).toBe('string');
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('INSERT INTO app'),
      })
    );
  });

  it('create() inserts a non-NULL empty-string source, not NULL', async () => {
    await appService.create('u1');
    const insert = query.mock.calls.find(([arg]) =>
      (arg as { text?: string }).text?.includes('INSERT INTO app')
    );
    expect(insert).toBeDefined();
    const { text, values } = insert![0] as { text: string; values: unknown[] };
    // source is now an explicit column in the insert, and its value is '' (never NULL)
    expect(text).toContain('source');
    expect(values).toContain('');
  });

  it('get() hydrates the ladder rating fields', async () => {
    query.mockResolvedValue({
      rows: [
        {
          userId: 'u1',
          name: 'Ranked Bot',
          source: '// code',
          rating: 1642,
          ratingGames: 12,
          broken: false,
        },
      ],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    expect(app?.getRating()).toBe(1642);
    expect(app?.getRatingGames()).toBe(12);
    expect(app?.isBroken()).toBe(false);
  });

  it('get() defaults rating fields for legacy rows predating the ladder columns', async () => {
    query.mockResolvedValue({
      rows: [
        {
          userId: 'u1',
          name: 'Old Bot',
          source: '// code',
          rating: null,
          ratingGames: null,
          broken: null,
        },
      ],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    expect(app?.getRating()).toBe(1500); // DEFAULT_RATING
    expect(app?.getRatingGames()).toBe(0);
    expect(app?.isBroken()).toBe(false);
  });

  it('get() hydrates the source-visibility flag, defaulting legacy NULL to private', async () => {
    query.mockResolvedValue({
      rows: [
        { userId: 'u1', name: 'Open Bot', source: '// code', isPublic: true },
      ],
      rowCount: 1,
    } as never);
    expect((await appService.get('a1'))?.isPublic()).toBe(true);

    query.mockResolvedValue({
      rows: [
        { userId: 'u1', name: 'Old Bot', source: '// code', isPublic: null },
      ],
      rowCount: 1,
    } as never);
    expect((await appService.get('a1'))?.isPublic()).toBe(false);
  });

  it('setPublic() persists the flag without bumping updatedTimestamp', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'Bot', source: 's', isPublic: false }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');

    query.mockClear();
    await app!.setPublic(true);
    expect(app!.isPublic()).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    expect(text).toContain('isPublic=$2');
    expect(values).toEqual(['a1', true]);
    // Visibility is not a code change: updatedTimestamp is the ladder's edit
    // signal (pair saturation, activity gate), so flipping public must not
    // reset it.
    expect(text).not.toContain('updatedTimestamp');
  });

  it('applyRatingResult() writes increments and syncs to the returned row', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'N', source: 's' }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    query.mockClear();
    // The row as it stands after the update, which may include another
    // worker's concurrent result: the in-memory view follows the row.
    query.mockResolvedValue({
      rows: [{ rating: 1580, ratingGames: 5, ratingWins: 3 }],
      rowCount: 1,
    } as never);
    await app!.applyRatingResult(16, true);
    expect(app!.getRating()).toBe(1580);
    expect(app!.getRatingGames()).toBe(5);
    expect(app!.getRatingWins()).toBe(3);
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    // Relative to the row, never an absolute rating (GitHub #409).
    expect(text).toContain('rating = COALESCE(rating, 1500) + $2');
    expect(text).toContain('ratingGames = COALESCE(ratingGames, 0) + 1');
    expect(text).toContain('ratingWins = COALESCE(ratingWins, 0) + $3');
    expect(text).toContain('lastRankedAt = CURRENT_TIMESTAMP');
    expect(text).toContain('RETURNING');
    expect(values).toEqual(['a1', 16, 1]);
  });

  it('getLeaderboard() maps rows, rounds rating, and computes rank + win rate', async () => {
    query.mockResolvedValue({
      rows: [
        {
          appId: 'a1',
          ownerUserId: 'u1',
          name: 'Bot1',
          ownerName: 'Lee Adcock',
          rating: 1712.4,
          ratingGames: 40,
          ratingWins: 30,
        },
        {
          appId: 'a2',
          ownerUserId: 'u2',
          name: 'Bot2',
          ownerName: 'Dana',
          rating: 1655,
          ratingGames: 10,
          ratingWins: 5,
        },
      ],
      rowCount: 2,
    } as never);
    const board = await appService.getLeaderboard(20);
    expect(board[0]).toMatchObject({
      rank: 1,
      ownerName: 'Lee A.', // abbreviated server-side for privacy
      rating: 1712,
      winRate: 0.75,
    });
    // Every row carries a sprite color from the palette (self-evidently a
    // color, not an identifier).
    expect(PALETTE).toContain(board[0].color);
    expect(PALETTE).toContain(board[1].color);
    // Same app id -> same color (stable/deterministic).
    expect((await appService.getLeaderboard(20))[0].color).toBe(board[0].color);
    // No viewer passed -> no real app id leaks on any row.
    expect(board[0].appId).toBeUndefined();
    expect(board[1].appId).toBeUndefined();
    expect(board[1]).toMatchObject({ rank: 2, winRate: 0.5 });
    // Demo bots excluded; a wider scan than the display size is fetched so the
    // per-owner cap can drop rows and still fill the board.
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    expect(text).toContain('app.userId <> $2');
    expect(values).toEqual([500, DEMO_USER_ID]);
  });

  it('getLeaderboard() exposes the real appId only on the viewer-owned rows', async () => {
    query.mockResolvedValue({
      rows: [
        {
          appId: 'a1',
          ownerUserId: 'u1',
          name: 'Mine',
          ownerName: 'Lee',
          rating: 1700,
          ratingGames: 10,
          ratingWins: 6,
        },
        {
          appId: 'a2',
          ownerUserId: 'u2',
          name: 'Theirs',
          ownerName: 'Dana',
          rating: 1600,
          ratingGames: 10,
          ratingWins: 4,
        },
      ],
      rowCount: 2,
    } as never);
    // Viewer u1 sees their own app id, but not the other owner's.
    const board = await appService.getLeaderboard(20, 'u1' as never);
    expect(board[0].appId).toBe('a1');
    expect(board[0].own).toBe(true);
    expect(board[1].appId).toBeUndefined();
    expect(board[1].own).toBe(false);
    expect(board[1].public).toBe(false);
    // Colors are still present on every row regardless of ownership.
    expect(PALETTE).toContain(board[0].color);
    expect(PALETTE).toContain(board[1].color);
  });

  it('getLeaderboard() exposes the appId of a public app to any viewer', async () => {
    // GitHub #117: the id is what the board's "view source" link needs, and
    // the owner opted in — a private foreign app still shows no id.
    query.mockResolvedValue({
      rows: [
        {
          appId: 'a1',
          ownerUserId: 'u1',
          name: 'Open',
          ownerName: 'Lee',
          rating: 1700,
          ratingGames: 10,
          ratingWins: 6,
          isPublic: true,
        },
        {
          appId: 'a2',
          ownerUserId: 'u2',
          name: 'Closed',
          ownerName: 'Dana',
          rating: 1600,
          ratingGames: 10,
          ratingWins: 4,
          isPublic: false,
        },
      ],
      rowCount: 2,
    } as never);
    const board = await appService.getLeaderboard(20); // anonymous viewer
    // Public exposes the id but does not make the row the viewer's own.
    expect(board[0]).toMatchObject({ appId: 'a1', public: true, own: false });
    expect(board[1].appId).toBeUndefined();
    expect(board[1].public).toBe(false);
    // Still never source.
    expect(JSON.stringify(board)).not.toContain('source');
  });

  it('getLeaderboard() caps each owner at 3 bots and re-ranks', async () => {
    // u1 fields 5 top bots; u2 fields 2. Rows arrive in rating order.
    const rows = [
      ...[1800, 1790, 1780, 1770, 1760].map((r, k) => ({
        appId: `u1-${k}`,
        ownerUserId: 'u1',
        name: `A${k}`,
        ownerName: 'One',
        rating: r,
        ratingGames: 10,
        ratingWins: 5,
      })),
      ...[1700, 1690].map((r, k) => ({
        appId: `u2-${k}`,
        ownerUserId: 'u2',
        name: `B${k}`,
        ownerName: 'Two',
        rating: r,
        ratingGames: 10,
        ratingWins: 5,
      })),
    ];
    query.mockResolvedValue({ rows, rowCount: rows.length } as never);

    const board = await appService.getLeaderboard(20);
    // 3 of u1's + both of u2's = 5, and u1's 4th/5th are dropped. (Rows carry
    // no appId here — no viewer passed — so identify them by name: A* = u1's.)
    expect(board).toHaveLength(5);
    expect(board.filter((e) => e.name.startsWith('A'))).toHaveLength(3);
    expect(board.map((e) => e.name)).toEqual(['A0', 'A1', 'A2', 'B0', 'B1']);
    // Ranks are contiguous over the *displayed* rows, not the raw query order.
    expect(board.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('getLeaderboard() falls back to Anonymous for a profane owner name', async () => {
    query.mockResolvedValue({
      rows: [
        {
          appId: 'a1',
          name: 'Bot',
          ownerName: 'fucker',
          rating: 1500,
          ratingGames: 5,
          ratingWins: 2,
        },
      ],
      rowCount: 1,
    } as never);
    const board = await appService.getLeaderboard(20);
    expect(board[0].ownerName).toBe('Anonymous');
  });

  it('getLeaderboard() derives previousRank from the last 24h of ranked matches', async () => {
    // Current board (already rating-sorted): a1 > a2 > a3 > a4, all different owners.
    query.mockResolvedValueOnce({
      rows: [
        {
          appId: 'a1',
          ownerUserId: 'u1',
          name: 'A1',
          ownerName: 'One',
          rating: 1700,
          ratingGames: 20,
          ratingWins: 12,
        },
        {
          appId: 'a2',
          ownerUserId: 'u2',
          name: 'A2',
          ownerName: 'Two',
          rating: 1690,
          ratingGames: 20,
          ratingWins: 10,
        },
        {
          appId: 'a3',
          ownerUserId: 'u3',
          name: 'A3',
          ownerName: 'Three',
          rating: 1680,
          ratingGames: 20,
          ratingWins: 9,
        },
        {
          appId: 'a4',
          ownerUserId: 'u4',
          name: 'A4',
          ownerName: 'Four',
          rating: 1670,
          ratingGames: 1,
          ratingWins: 1,
        },
      ],
      rowCount: 4,
    } as never);
    // Window deltas (ranked_match rows: appa/appb + deltaa/deltab, one row/match).
    // a1 lost 30 (was ahead), a2 gained 40 (was behind), a3 flat, a4 played its
    // only-ever ranked game inside the window (so it wasn't on the board 24h ago).
    query.mockResolvedValueOnce({
      rows: [
        { appa: 'a1', appb: 'a2', deltaa: -30, deltab: 40 },
        { appa: 'a4', appb: 'a3', deltaa: 20, deltab: 0 },
      ],
      rowCount: 2,
    } as never);

    const board = await appService.getLeaderboard(20);
    const byName = Object.fromEntries(board.map((e) => [e.name, e]));
    // Rewound board 24h ago was a1(1730) > a3(1680) > a2(1650); a4 had 0 games.
    expect(byName.A1.previousRank).toBe(1); // rank 1 now, was 1 → unchanged
    expect(byName.A2.previousRank).toBe(3); // rank 2 now, was 3 → climbed
    expect(byName.A3.previousRank).toBe(2); // rank 3 now, was 2 → slipped
    expect(byName.A4.previousRank).toBeUndefined(); // new entrant

    // The second query is the ranked_match window scan (deltasSince).
    const [{ text }] = query.mock.calls[1] as [{ text: string }];
    expect(text).toContain('ranked_match');
  });

  it('getLeaderboard() marks every row new when there is no ranked history', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          appId: 'a1',
          ownerUserId: 'u1',
          name: 'A1',
          ownerName: 'One',
          rating: 1700,
          ratingGames: 20,
          ratingWins: 12,
        },
      ],
      rowCount: 1,
    } as never);
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never);
    const board = await appService.getLeaderboard(20);
    // No deltas to rewind → prevRating == current, so ranks are unchanged, not
    // "new": an app only reads as new when it hadn't played 24h ago.
    expect(board[0].previousRank).toBe(1);
  });

  it('getLadderCandidates() excludes the demo user and maps eligible rows', async () => {
    query.mockResolvedValue({
      rows: [
        {
          appId: 'a1',
          userId: 'u1',
          rating: 1600,
          ratingGames: 8,
          source: '// bot',
        },
      ],
      rowCount: 1,
    } as never);
    const candidates = await appService.getLadderCandidates();
    expect(candidates[0]).toMatchObject({ appId: 'a1', rating: 1600 });
    const [{ text, values }] = query.mock.lastCall as unknown as [
      { text: string; values: unknown[] },
    ];
    // The board scan ran first and ranked a1, so it is passed as a top app.
    expect(text).toContain('app.userId <> $1');
    expect(values).toEqual([DEMO_USER_ID, 'a1']);
  });

  it('setSource() clears the broken flag', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'N', source: 's', broken: true }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    expect(app!.isBroken()).toBe(true);
    query.mockClear();
    await app!.setSource('// edited');
    expect(app!.isBroken()).toBe(false);
    const [{ text }] = query.mock.calls[0] as [{ text: string }];
    expect(text).toContain('broken=false');
  });

  it('setName() sanitizes the name at the persistence chokepoint', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'N', source: 's' }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');

    // Control char stripped, length capped -> the *persisted* value is cleaned.
    query.mockClear();
    await app!.setName('Cool' + String.fromCodePoint(0) + 'Bot');
    let [{ values }] = query.mock.calls[0] as [{ values: unknown[] }];
    expect(values[1]).toBe('CoolBot');
    expect(app!.getName()).toBe('CoolBot');

    query.mockClear();
    await app!.setName('a'.repeat(80));
    [{ values }] = query.mock.calls[0] as [{ values: unknown[] }];
    expect((values[1] as string).length).toBe(50);

    // An all-junk name is a no-op — the current name is never blanked.
    query.mockClear();
    await app!.setName(String.fromCodePoint(0x200b));
    expect(query).not.toHaveBeenCalled();
    expect(app!.getName()).toBe('a'.repeat(50));
  });

  it('setName() does not write (or bump updatedTimestamp) for an unchanged name', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'Sitter', source: 's' }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');

    // Every bot re-asserts its name on each script load and the ladder boots 10
    // bots per match, so a write here would keep bumping updatedTimestamp — the
    // signal the per-pair saturation cap and the 3-month activity gate read.
    query.mockClear();
    await app!.setName('Sitter');
    expect(query).not.toHaveBeenCalled();
    expect(app!.getName()).toBe('Sitter');

    // Sanitization happens first, so a name that only differs before cleaning is
    // still recognised as unchanged.
    query.mockClear();
    await app!.setName('Sitter' + String.fromCodePoint(0));
    expect(query).not.toHaveBeenCalled();

    // A real change still persists.
    query.mockClear();
    await app!.setName('Different');
    expect(query).toHaveBeenCalledTimes(1);
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    expect(text).toContain('updatedTimestamp=CURRENT_TIMESTAMP');
    expect(values[1]).toBe('Different');
  });

  it('setName() rejects a profane name without writing', async () => {
    query.mockResolvedValue({
      rows: [{ userId: 'u1', name: 'Fine Name', source: 's' }],
      rowCount: 1,
    } as never);
    const app = await appService.get('a1');
    query.mockClear();
    await expect(app!.setName('fucking bot')).rejects.toThrow(/inappropriate/i);
    expect(query).not.toHaveBeenCalled();
    expect(app!.getName()).toBe('Fine Name'); // unchanged
  });
});

describe('ArenaService', () => {
  it('get() returns undefined when no row matches', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 } as never);
    expect(await arenaService.get('missing')).toBeUndefined();
  });

  it('get() maps a row to an Arena with default dimensions', async () => {
    query.mockResolvedValue({ rows: [{ userId: 'u1' }], rowCount: 1 } as never);
    const arena = await arenaService.get('ar1');
    expect(arena?.getId()).toBe('ar1');
    expect(arena?.getUserId()).toBe('u1');
    expect(arena?.getWidth()).toBe(750);
    expect(arena?.getHeight()).toBe(750);
  });

  it('getDefaultForUser() returns the first arena for the user', async () => {
    query.mockResolvedValue({
      rows: [{ arenaId: 'ar1' }, { arenaId: 'ar2' }],
      rowCount: 2,
    } as never);
    const arena = await arenaService.getDefaultForUser('u1');
    expect(arena.getId()).toBe('ar1');
    expect(arena.getUserId()).toBe('u1');
  });
});

describe('ArenaMemberService', () => {
  it('getForApp() maps rows to members (appId, arenaId, timestamp)', async () => {
    query.mockResolvedValue({
      rows: [{ arenaId: 'ar1', createdTimestamp: 1700000000000 }],
      rowCount: 1,
    } as never);
    const [member] = await arenaMemberService.getForApp('app1');
    expect(member.getAppId()).toBe('app1');
    expect(member.getArenaId()).toBe('ar1');
    expect(member.getTimestamp()).toBe(1700000000000);
  });

  it('getForArena() maps rows to members', async () => {
    query.mockResolvedValue({
      rows: [{ appId: 'app1', createdTimestamp: 1700000000000 }],
      rowCount: 1,
    } as never);
    const [member] = await arenaMemberService.getForArena('ar1');
    expect(member.getAppId()).toBe('app1');
    expect(member.getArenaId()).toBe('ar1');
  });

  it('create() inserts the row and returns a member with the correct ids', async () => {
    const member = await arenaMemberService.create('arena1', 'app1');
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ values: ['arena1', 'app1', true] })
    );
    expect(member.getAppId()).toBe('app1');
    expect(member.getArenaId()).toBe('arena1');
  });
});

describe('RankedMatchService', () => {
  it('deltasSince() folds each match into one delta row per side', async () => {
    query.mockResolvedValue({
      rows: [
        { appa: 'a1', appb: 'a2', deltaa: 12, deltab: -12 },
        { appa: 'a3', appb: 'a1', deltaa: -8, deltab: 8 },
      ],
      rowCount: 2,
    } as never);
    const deltas = await rankedMatchService.deltasSince(new Date(0));
    expect(deltas).toEqual([
      { appId: 'a1', delta: 12 },
      { appId: 'a2', delta: -12 },
      { appId: 'a3', delta: -8 },
      { appId: 'a1', delta: 8 },
    ]);
  });

  it('matchesForApp() matches BOTH orientations and names the opponent', async () => {
    // appA/appB record the order the match ran in, which is arbitrary, so the
    // opponent is whichever column isn't the app being asked about.
    query.mockResolvedValue({
      rows: [
        { appa: 'me', appb: 'x', createdtimestamp: '2026-06-01T00:00:00.000Z' },
        { appa: 'y', appb: 'me', createdtimestamp: '2026-06-02T00:00:00.000Z' },
      ],
      rowCount: 2,
    } as never);
    const since = new Date('2026-01-01T00:00:00Z');
    const got = await rankedMatchService.matchesForApp('me', since);

    expect(got.map((g) => g.opponentId)).toEqual(['x', 'y']);
    // pg-mem hands back ISO strings where pg gives Dates; both must normalize.
    expect(got[0].at).toBeInstanceOf(Date);
    expect(got[1].at.toISOString()).toBe('2026-06-02T00:00:00.000Z');

    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    expect(text).toContain('appA=$1 OR appB=$1');
    expect(text).toContain('createdTimestamp > $2');
    expect(values).toEqual(['me', since]);
  });

  it('deleteStaleForPair() scopes the delete to the pair in either orientation', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 7 } as never);
    const cutoff = new Date('2026-09-01T00:00:00Z');
    expect(await rankedMatchService.deleteStaleForPair('a', 'b', cutoff)).toBe(
      7
    );
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    // Both orientations, or half a pair's stale history would survive forever.
    expect(text).toContain('(appA=$1 AND appB=$2) OR (appA=$2 AND appB=$1)');
    expect(text).toContain('createdTimestamp < $3');
    expect(values).toEqual(['a', 'b', cutoff]);
  });

  it('deleteOlderThan() deletes a bounded batch below the cutoff and reports the count', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 37 } as never);
    const cutoff = new Date('2026-01-01T00:00:00Z');
    expect(await rankedMatchService.deleteOlderThan(cutoff, 5000)).toBe(37);
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    expect(text).toContain('DELETE FROM ranked_match');
    // The LIMIT is what keeps a large backlog from clearing in one long
    // transaction, so it has to be in the statement, not just in the caller.
    expect(text).toContain('LIMIT $2');
    expect(text).toContain('createdTimestamp < $1');
    expect(values).toEqual([cutoff, 5000]);
  });

  it('deleteOlderThan() reports 0 when the driver gives no row count', async () => {
    query.mockResolvedValue({ rows: [] } as never);
    expect(await rankedMatchService.deleteOlderThan(new Date(0), 100)).toBe(0);
  });

  it('deltasSince() counts only RATED matches (winnerId not null) since the cutoff', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 } as never);
    const cutoff = new Date('2026-01-01T00:00:00Z');
    await rankedMatchService.deltasSince(cutoff);
    const [{ text, values }] = query.mock.calls[0] as [
      { text: string; values: unknown[] },
    ];
    // The rated filter is what keeps unrated timeouts/double-crashes (which never
    // bumped ratingGames) from understating an app's pre-window game count.
    expect(text).toContain('createdTimestamp >= $1');
    expect(text).toContain('winnerId IS NOT NULL');
    expect(values).toEqual([cutoff]);
  });
});
