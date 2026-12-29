// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
import axios from 'axios';
import AdminPage from '../src/page/admin/adminPage';
import { fetchIsAdmin, timeAgo } from '../src/util/admin';

// The admin panel (GitHub #469). The server never tells a non-admin "no": it
// answers /api/admin/* like an unknown path, i.e. with the SPA's HTML shell and
// a 200. So the property that matters most here is that the UI treats anything
// but the admin API's JSON as "not an admin" and shows the ordinary not-found
// page.

const SHELL = '<!doctype html><html><body><div id="root"></div></body></html>';
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const OVERVIEW = {
  instance: {
    hostname: 'ip-10-0-0-1',
    version: '1.2.143',
    uptimeSec: 7200,
    node: 'v24.1.0',
  },
  metrics: {
    arenas: 3,
    runningArenas: 2,
    idlePausedArenas: 1,
    isolates: 9,
    maxAvgTickMs: 2.5,
    rssMB: 300,
    heapUsedMB: 120,
  },
  counts: {
    users: {
      total: 42,
      signups: { day: 1, week: 4, month: 9 },
      active: { day: 7, week: 15, month: 30 },
    },
    apps: { total: 120, updatedWeek: 11 },
    arenas: { total: 50 },
    mcp: { users: 5 },
    tournaments: {
      total: 17,
      created: { week: 3, month: 8 },
      creators: 13,
      ended: 6,
      memberships: 64,
      joinedByOthers: 48,
    },
  },
  ladder: { enabled: true, loopRunning: true, matchesDay: 200, unratedDay: 10 },
};

const USER_ROW = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  picture: null,
  createdTimestamp: ago(30 * 86400_000),
  lastActiveAt: ago(3600_000),
  apps: 4,
  editedApps: 2,
  lastAppEdit: null,
  arenas: 1,
  mcpClients: 1,
};

const USERS = {
  total: 1,
  offset: 0,
  limit: 50,
  users: [USER_ROW],
  limits: { appsPerUser: 20, arenasPerUser: 10 },
};

const DETAIL = {
  account: USER_ROW,
  identities: [{ source: 'google', createdTimestamp: ago(1000) }],
  apps: [
    {
      id: 'a1',
      name: 'Crusher',
      createdTimestamp: ago(1000),
      updatedTimestamp: ago(1000),
      rating: 1620,
      ratingGames: 30,
      ratingWins: 20,
      broken: true,
      starter: false,
      empty: false,
    },
  ],
  arenas: [
    {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      createdTimestamp: ago(1000),
      members: 3,
      enabledMembers: 2,
    },
  ],
  tournaments: [
    {
      id: 'dddddddd-0000-0000-0000-000000000001',
      name: '<b>Club</b>',
      createdTimestamp: ago(1000),
      endsAt: ago(500),
      ended: true,
      isOwner: true,
      joined: false,
      members: 9,
    },
    {
      id: 'dddddddd-0000-0000-0000-000000000002',
      name: 'Class',
      createdTimestamp: ago(1000),
      endsAt: null,
      ended: false,
      isOwner: false,
      joined: true,
      members: 21,
    },
  ],
  tournamentsTruncated: false,
  achievements: [{ id: 'first-kill', unlockedTimestamp: ago(1000) }],
  counters: { kills: 12 },
  tokens: [
    {
      clientName: 'VS Code',
      kind: 'refresh',
      createdTimestamp: ago(1000),
      expiresAt: ago(-86400_000),
    },
  ],
};

const LADDER = {
  instance: OVERVIEW.instance,
  enabled: true,
  loopRunning: false,
  config: {
    concurrency: 1,
    matchIntervalMs: 30000,
    idleMs: 60000,
    maxLiveIsolates: 40,
    timeoutMs: 120000,
    matchSpeed: 20,
    retentionDays: 90,
    pairMatchCap: 10,
  },
  throughput: {
    hour: { total: 4, unrated: 1 },
    day: { total: 80, unrated: 8 },
  },
  pool: [
    {
      appId: 'a',
      name: 'Alpha',
      ownerName: 'Ann',
      rating: 1700,
      games: 40,
      wins: 30,
      updatedTimestamp: ago(1000),
    },
    {
      appId: 'b',
      name: 'Beta',
      ownerName: 'Ben',
      rating: 1500,
      games: 40,
      wins: 10,
      updatedTimestamp: ago(1000),
    },
  ],
  pairs: [{ appA: 'a', appB: 'b', matches: 10, saturated: true }],
  pairSummary: { total: 1, saturated: 1, open: 0 },
  claims: [{ appId: 'a', name: 'Alpha', ownerName: 'Ann' }],
  broken: [{ appId: 'c', name: 'Crashy', ownerName: 'Cy' }],
  ineligible: {
    total: 3,
    reasons: { broken: 1, starter: 2 },
    apps: [
      {
        appId: 'c',
        name: 'Crashy',
        ownerName: 'Cy',
        updatedTimestamp: ago(1000),
        reasons: ['broken'],
      },
    ],
  },
};

let detail: object = DETAIL;
const get = vi.mocked(axios.get);
const post = vi.mocked(axios.post);

// Route each admin endpoint to a fixture; `admin` decides what /me returns.
const serve = (admin: 'json' | 'shell' | 'error') =>
  get.mockImplementation((async (url: string) => {
    if (url === '/api/admin/me') {
      if (admin === 'error') throw new Error('network');
      return { data: admin === 'json' ? { admin: true } : SHELL };
    }
    if (url === '/api/admin/overview') return { data: OVERVIEW };
    if (url === '/api/admin/users') return { data: USERS };
    if (url === '/api/admin/signups')
      return {
        data: {
          days: [
            { date: '2026-10-30', count: 2 },
            { date: '2026-10-31', count: 0 },
          ],
        },
      };
    if (url.startsWith('/api/admin/users/')) return { data: detail };
    if (url === '/api/admin/ladder') return { data: LADDER };
    if (url.startsWith('/api/admin/apps/')) return { data: APP_SOURCE };
    throw new Error(`unexpected ${url}`);
  }) as never);

const APP_ID = 'bbbbbbbb-0000-0000-0000-000000000001';
const APP_SOURCE = {
  id: APP_ID,
  name: 'Slowpoke',
  userId: USER_ROW.id,
  ownerName: 'Ada Lovelace',
  ownerEmail: 'ada@example.com',
  createdTimestamp: ago(1000),
  updatedTimestamp: ago(1000),
  deleted: true,
  isPublic: false,
  broken: false,
  rating: 1500,
  ratingGames: 0,
  ratingWins: 0,
  ladderMatches: 62,
  source: 'bot.on(Event.TICK, () => { while (true) {} });',
};

let location = '';
function LocationProbe() {
  location = useLocation().search;
  return null;
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/admin"
          element={
            <>
              <AdminPage />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  );

// Braces matter: vitest runs a function returned from beforeEach as teardown,
// and mockReset() returns the mock itself.
beforeEach(() => {
  get.mockReset();
  detail = DETAIL;
  post.mockReset();
});
afterEach(cleanup);

describe('AdminPage gate', () => {
  it('shows the ordinary not-found page when the server answers with the HTML shell', async () => {
    serve('shell');
    renderAt('/admin');
    expect(await screen.findByText('Page not found')).toBeTruthy();
    expect(screen.queryByText('Admin')).toBeNull();
    // No admin data is requested by a non-admin.
    expect(get.mock.calls.map((c) => c[0])).toEqual(['/api/admin/me']);
  });

  it('shows not-found when the probe fails outright', async () => {
    serve('error');
    renderAt('/admin');
    expect(await screen.findByText('Page not found')).toBeTruthy();
  });

  it('renders nothing while still checking, so the panel never flashes', () => {
    get.mockReturnValue(new Promise(() => undefined) as never);
    const { container } = renderAt('/admin');
    expect(container.textContent).toBe('');
  });

  it('fetchIsAdmin only accepts the admin API’s JSON', async () => {
    get.mockResolvedValueOnce({ data: SHELL } as never);
    expect(await fetchIsAdmin()).toBe(false);
    get.mockResolvedValueOnce({ data: { admin: 'yes' } } as never);
    expect(await fetchIsAdmin()).toBe(false);
    get.mockResolvedValueOnce({ data: { admin: true } } as never);
    expect(await fetchIsAdmin()).toBe(true);
  });
});

describe('AdminPage tabs', () => {
  it('opens on the overview, labelling the live gauges with their instance', async () => {
    serve('json');
    renderAt('/admin');
    expect(await screen.findByText('42')).toBeTruthy(); // users
    expect(
      screen.getByText('Users', { selector: '.admin-tile-label' })
    ).toBeTruthy();
    expect(screen.getByText('ip-10-0-0-1')).toBeTruthy();
    expect(screen.getByText('5% unrated')).toBeTruthy();
  });

  it('switches tabs through the URL', async () => {
    serve('json');
    renderAt('/admin');
    await screen.findByText('42');
    fireEvent.click(screen.getByRole('button', { name: 'Ladder' }));
    expect(await screen.findByText('Eligible pool')).toBeTruthy();
    expect(location).toBe('?tab=ladder');
  });

  it('lists users, filters through the query, and opens a user’s detail', async () => {
    serve('json');
    renderAt('/admin?tab=users');
    expect(await screen.findByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('2 / 4')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dormant' }));
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/api/admin/users', {
        params: expect.objectContaining({ filter: 'dormant', offset: 0 }),
      })
    );
    expect(location).toContain('filter=dormant');

    fireEvent.click(screen.getByText('Ada Lovelace'));
    expect(await screen.findByText('Crusher')).toBeTruthy();
    expect(screen.getByText('broken')).toBeTruthy();
    expect(screen.getByText('VS Code')).toBeTruthy();
    // Each app links to the Apps tab's (audited) source view.
    expect(
      screen.getByRole('link', { name: 'Crusher' }).getAttribute('href')
    ).toBe('/admin?tab=apps&app=a1');
    expect(get).toHaveBeenCalledWith(`/api/admin/users/${USER_ROW.id}`, {
      params: undefined,
    });
    expect(
      screen.getByRole('link', { name: 'Watch' }).getAttribute('href')
    ).toBe('/watch/aaaaaaaa-0000-0000-0000-000000000001');

    fireEvent.click(screen.getByRole('button', { name: '← All users' }));
    expect(await screen.findByText('Accounts')).toBeTruthy();
  });

  it('shows the personal tournament numbers, saying deleted ones are missing', async () => {
    serve('json');
    renderAt('/admin');
    expect(await screen.findByText('17')).toBeTruthy();
    expect(screen.getByText('3 created in 7 d · 8 in 30 d')).toBeTruthy();
    expect(screen.getByText('13')).toBeTruthy();
    expect(screen.getByText('48 besides the creators')).toBeTruthy();
    expect(screen.getByText(/Deleted ones leave no record/)).toBeTruthy();
  });

  it('deep-links to a user and lists the tournaments they created and joined', async () => {
    serve('json');
    renderAt(`/admin?tab=users&user=${USER_ROW.id}`);
    expect(await screen.findByText('Personal tournaments (2)')).toBeTruthy();
    // The name is user-supplied: shown as text, never as markup.
    const created = screen.getByRole('link', { name: '<b>Club</b>' });
    expect(created.getAttribute('href')).toBe(
      '/leaderboard/dddddddd-0000-0000-0000-000000000001'
    );
    const createdRow = created.closest('tr')!.textContent;
    expect(createdRow).toContain('ended');
    expect(createdRow).toContain('Creator (left)');
    const joinedRow = screen
      .getByRole('link', { name: 'Class' })
      .closest('tr')!.textContent;
    expect(joinedRow).toContain('Member');
    expect(joinedRow).toContain('21');
    expect(joinedRow).not.toMatch(/ended|ends/);
  });

  it('says so when a user has no tournaments, or more than are listed', async () => {
    detail = { ...DETAIL, tournaments: [] };
    serve('json');
    const { unmount } = renderAt(`/admin?tab=users&user=${USER_ROW.id}`);
    expect(await screen.findByText('No personal tournaments.')).toBeTruthy();
    unmount();

    detail = { ...DETAIL, tournamentsTruncated: true };
    renderAt(`/admin?tab=users&user=${USER_ROW.id}`);
    expect(await screen.findByText('Personal tournaments (2+)')).toBeTruthy();
    expect(screen.getByText(/Showing the first 2/)).toBeTruthy();
  });

  it('looks up an app by id and shows its owner and source', async () => {
    serve('json');
    renderAt('/admin?tab=apps');
    const box = await screen.findByLabelText('App id');
    const open = screen.getByRole('button', { name: 'Open' });
    expect(open.hasAttribute('disabled')).toBe(true);
    fireEvent.change(box, { target: { value: `  ${APP_ID.toUpperCase()} ` } });
    fireEvent.click(open);

    expect(await screen.findByText('Slowpoke')).toBeTruthy();
    expect(location).toBe(`?tab=apps&app=${APP_ID}`);
    expect(get).toHaveBeenCalledWith(`/api/admin/apps/${APP_ID}`, {
      params: undefined,
    });
    expect(screen.getByText('deleted')).toBeTruthy();
    expect(screen.getByText('unrated', { exact: false })).toBeTruthy();

    // The owner link jumps to that user's detail on the Users tab.
    fireEvent.click(screen.getByRole('link', { name: 'Ada Lovelace' }));
    await waitFor(() =>
      expect(location).toBe(`?tab=users&user=${USER_ROW.id}`)
    );
  });

  it('resets an app’s ladder status after confirming, then reloads it', async () => {
    serve('json');
    const json = get.getMockImplementation()!;
    let matches = 62;
    get.mockImplementation((async (url: string, cfg?: unknown) =>
      url.startsWith('/api/admin/apps/')
        ? { data: { ...APP_SOURCE, deleted: false, ladderMatches: matches } }
        : json(url, cfg as never)) as never);
    post.mockImplementation((async () => {
      matches = 0;
      return {
        data: {
          appId: APP_ID,
          userId: USER_ROW.id,
          wasBroken: false,
          matchesCleared: 62,
        },
      };
    }) as never);
    const confirm = vi.spyOn(window, 'confirm');

    renderAt(`/admin?tab=apps&app=${APP_ID}`);
    const button = await screen.findByRole('button', {
      name: 'Reset ladder status',
    });
    expect(
      screen.getByText('62 recorded ladder', { exact: false })
    ).toBeTruthy();

    // Declining does nothing.
    confirm.mockReturnValueOnce(false);
    fireEvent.click(button);
    expect(post).not.toHaveBeenCalled();

    confirm.mockReturnValueOnce(true);
    fireEvent.click(button);
    expect(
      await screen.findByText('Reset: removed 62 recorded matches.')
    ).toBeTruthy();
    expect(post).toHaveBeenCalledWith(`/api/admin/apps/${APP_ID}/reset`);
    expect(
      await screen.findByText('0 recorded ladder', { exact: false })
    ).toBeTruthy();
    confirm.mockRestore();
  });

  it('hides the reset for a deleted app', async () => {
    serve('json');
    renderAt(`/admin?tab=apps&app=${APP_ID}`);
    expect(await screen.findByText('Slowpoke')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Reset ladder status' })
    ).toBeNull();
  });

  it('renders the signups chart with a table fallback', async () => {
    serve('json');
    renderAt('/admin?tab=users');
    expect(
      await screen.findByRole('img', {
        name: /Signups per day, 2 over the last 2 days/,
      })
    ).toBeTruthy();
    expect(screen.getByText('Show as table')).toBeTruthy();
  });

  it('shows ladder saturation, claims and ineligibility reasons', async () => {
    serve('json');
    renderAt('/admin?tab=ladder');
    expect(await screen.findByText('10 ✓')).toBeTruthy();
    expect(screen.getByText('in a match')).toBeTruthy();
    expect(screen.getByText('Untouched starter')).toBeTruthy();
    expect(
      screen.getAllByText('Broken (crashed in a ranked match)').length
    ).toBeGreaterThan(0);
    expect(screen.getByText('stopped')).toBeTruthy();
  });
});

describe('timeAgo', () => {
  it('reads naturally across scales', () => {
    const now = Date.parse('2026-10-31T12:00:00Z');
    expect(timeAgo(null, now)).toBe('never');
    expect(timeAgo('2026-10-31T11:59:30Z', now)).toBe('just now');
    expect(timeAgo('2026-10-31T11:45:00Z', now)).toBe('15 min ago');
    expect(timeAgo('2026-10-30T12:00:00Z', now)).toBe('24 h ago');
    expect(timeAgo('2026-10-21T12:00:00Z', now)).toBe('10 d ago');
    expect(timeAgo('2026-01-31T12:00:00Z', now)).toBe('9 mo ago');
  });
});
