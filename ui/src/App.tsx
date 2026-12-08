import ArenaSvg from './components/arena/arena';
import ArenaLegend from './components/arena/arenaLegend';
import {
  BrowserRouter as Router,
  Route,
  Routes,
  Navigate,
} from 'react-router-dom';
import Arena from './types/arena';
import NavBar from './components/navbar';
import MarkdownPage from './page/markdownPage';
import LessonPage from './page/lessonPage';
import BlogIndexPage from './page/blogIndexPage';
import NotFoundPage from './page/notFoundPage';
import BlogPostPage from './page/blogPostPage';
import User from './types/user';
import {
  establishSession,
  nextSessionProbeState,
  classifyCredential,
  shouldAcceptCredential,
  isSignedOutDeliberately,
  markSignedOut,
  clearSignedOut,
} from './util/session';
import ArenaToolbar from './components/arena/arenaToolbar';
import ChunkErrorBoundary from './components/chunkErrorBoundary';
import Alert from 'react-bootstrap/Alert';
import 'bootstrap/dist/css/bootstrap.min.css';
import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import axios from 'axios';
import { useNavigate } from 'react-router-dom';
import useArenaStream from './util/useArenaStream';
import { addLogMarker } from './util/useLogsStream';
import { getPlaybackTime } from './util/playbackClock';
import { titleCase } from './util/titleCase';
import { useDarkMode } from './util/theme';
import { useDebugMode } from './util/debugMode';
import { useIsMobile } from './util/useIsMobile';
import { Emitter } from './util/emitter';

// Lazy-loaded so the heavy editor chunk (ace-builds + prettier) isn't part of
// the initial arena/home bundle. Declared after the imports so the `lazy`
// binding is initialized before use (avoids a dev-mode temporal-dead-zone error).
const AppPage = lazy(() => import('./page/app/appPage'));
const ArenaLogPage = lazy(() => import('./page/arena/arenaLogsPage'));
const AddAppPage = lazy(() => import('./page/arena/addAppPage'));
const SamplePage = lazy(() => import('./page/sample/samplePage'));
const LeaderboardPage = lazy(
  () => import('./page/leaderboard/leaderboardPage')
);
const TournamentPage = lazy(() => import('./page/leaderboard/tournamentPage'));
const ProfilePage = lazy(() => import('./page/profile/profilePage'));
const UnsubscribePage = lazy(() => import('./page/unsubscribePage'));
// Read-only source of an app its owner made public (GitHub #117), linked from
// the rankings and arena rosters. Public like /leaderboard.
const PublicAppPage = lazy(() => import('./page/app/publicAppPage'));
// Admin control panel (GitHub #469): its own chunk, so ordinary visitors never
// download it. The page gates itself and renders "Page not found" to anyone
// the server doesn't confirm as an admin.
const AdminPage = lazy(() => import('./page/admin/adminPage'));
const McpAuthorizePage = lazy(() => import('./page/mcpAuthorize'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const google: any;

// How often to silently re-mint the Google id token behind the HttpOnly session
// cookie. The token's own TTL is ~1h, so refresh comfortably inside that window
// — keeping a signed-in user signed in (and their leaderboard rows bold) instead
// of the cookie quietly lapsing after an hour.
const SESSION_REFRESH_INTERVAL_MS = 45 * 60 * 1000;

// Ask Google Identity to silently re-issue an id token (needs auto_select). The
// initialize() callback receives the fresh credential and re-establishes the
// session cookie via establishSession. Best-effort: a no-op when GIS is absent
// (local dev / offline), and GIS itself may decline to re-issue (multiple Google
// accounts, signed out of Google, One-Tap cooldown) — in which case the session
// simply lapses as it did before, no worse than the prior behaviour.
//
// Never prompts after a deliberate sign-out: prompt() with auto_select on is
// exactly what signed a just-logged-out user straight back in, and callers are
// additionally gated on being signed in.
const requestSessionRefresh = (): void => {
  if (isSignedOutDeliberately()) return;
  if (typeof google !== 'undefined' && google.accounts?.id) {
    google.accounts.id.prompt();
  }
};

interface NavProps {
  user: User;
  arena: Arena;
  isPaused: boolean;
  doCreateApp: () => void;
  doLogout: () => void;
}
const Nav = (props: NavProps) => {
  const navigate = useNavigate();

  return (
    <NavBar
      apps={props.user?.apps}
      arena={props.arena}
      user={props.user}
      isPaused={props.isPaused}
      doPause={() => axios.post(`/api/user/${props.user.id}/arena/pause`)}
      doResume={() => axios.post(`/api/user/${props.user.id}/arena/resume`)}
      doRestart={() => axios.post(`/api/user/${props.user.id}/arena/restart`)}
      doRefresh={() => props.doCreateApp()}
      doLogout={props.doLogout}
      doCreateApp={() => {
        axios.post(`/api/user/${props.user.id}/app`).then((res) => {
          const appId = res.data.appId;
          // automatically add to arena? if so need to refresh arena afterward
          axios
            .put(`/api/user/${props.user.id}/arena/app/${appId}`)
            .then(() => axios.post(`/api/user/${props.user.id}/arena/restart`));
          navigate(`/user/${props.user.id}/app/${appId}`);
          props.doCreateApp();
        });
      }}
    />
  );
};

const emitter = new Emitter();

// The arena SVG is rendered outside the <Router> (in the right pane), so it can't
// call useNavigate itself. This tiny component lives inside the Router and hands
// its navigate function up, letting the arena drive client-side navigation
// (double-click a bot → its source / logs) without a full page reload.
function NavBridge({
  onReady,
}: {
  onReady: (nav: (to: string) => void) => void;
}) {
  const navigate = useNavigate();
  useEffect(() => {
    onReady(navigate);
  }, [navigate, onReady]);
  return null;
}

function App() {
  const [user, setUser] = useState(null as unknown as User);
  // Consecutive failures of the periodic session probe (GET /api/user). Held in a
  // ref (not state) because it only gates a side effect and must not re-render.
  // A single failure never signs the user out — see nextSessionProbeState.
  const consecutiveAuthFailures = useRef(0);
  // Transient confirmation shown under the arena toolbar after the Share button
  // copies the public watch link.
  const [shareNotice, setShareNotice] = useState('');
  // navigate captured from inside the Router (see NavBridge), so the arena — which
  // renders outside it — can open a bot's source/logs on double-click.
  const navigateRef = useRef<((to: string) => void) | null>(null);

  // Double-click a bot in the arena → open its bot's source; shift+double-click →
  // open the arena logs filtered to just that bot instance. Only for the
  // signed-in user's own arena (not the demo).
  const openBot = (appId: string, botIndex: number, shiftKey: boolean) => {
    if (!user) return;
    navigateRef.current?.(
      shiftKey
        ? `/user/${user.id}/arena/logs?app=${appId}&bot=${botIndex}`
        : `/user/${user.id}/app/${appId}`
    );
  };

  // The arena data-plane (REST snapshot bootstrap + SSE stream + jitter-buffered
  // interpolation) lives in a shared hook, so the public /watch page renders the
  // exact same live arena. Signed-in → the user's own arena; signed-out → the
  // public demo arena. `emitter` forwards raw events to the log console; the
  // appRenamed callback refetches the user so the sidebar shows the new name.
  const { arena, time, isPaused } = useArenaStream({
    snapshotUrl: user ? `/api/user/${user.id}/arena` : `/api/demo/arena`,
    eventsUrl: user
      ? `${window.location.protocol}//${window.location.host}/api/user/${user.id}/arena/events`
      : `${window.location.protocol}//${window.location.host}/api/demo/events`,
    emitter,
    onAppRenamed: () => {
      if (user) {
        axios.get(`/api/user/${user.id}`).then((res) => setUser(res.data));
      }
    },
  });

  // Copy a public "watch" link for the current arena to the clipboard. The link
  // points at /watch/:arenaId, a controls-free full-screen spectator view served
  // from the public (unauthenticated) /api/arena/:arenaId routes — anyone with
  // the link can watch, but bot source and console logs stay private. Mirrors the
  // clipboard pattern in page/app/appPage.tsx (async Clipboard API where
  // available, with a legacy execCommand fallback for plain-http / older
  // browsers). No-op until the snapshot has loaded the arena id.
  const doShare = () => {
    if (!arena.id) return;
    const link = `${window.location.origin}/watch/${arena.id}`;
    const done = () => {
      setShareNotice('Watch link copied to your clipboard.');
      setTimeout(() => setShareNotice(''), 4000);
    };
    const fallback = () => {
      const textarea = document.createElement('textarea');
      textarea.value = link;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        setShareNotice(`Could not copy. Link: ${link}`);
        setTimeout(() => setShareNotice(''), 8000);
      }
      document.body.removeChild(textarea);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(link).then(done).catch(fallback);
    } else {
      fallback();
    }
  };

  // Match-lifecycle dividers for the log console (GitHub #318): restart,
  // eliminations, and sudden death arrive on the arena events stream — mirror
  // them into the shared log store as marker rows so the log stream reads as a
  // match narrative ("all this spam was before the restart").
  const arenaForMarkersRef = useRef(arena);
  arenaForMarkersRef.current = arena;
  useEffect(() => {
    // Latch eliminations per bot per match: decay keeps emitting botDamaged at
    // zero health, and a restart fields the same bots again.
    const eliminated = new Set<string>();
    const onRestart = () => {
      eliminated.clear();
      // The restart resets the clock, so time 0 shows the divider immediately.
      addLogMarker('restart', 'Match restarted', 0);
    };
    const onDamaged = (event: unknown) => {
      const e = event as { id: string; health: number; time?: number };
      if (e.health > 0 || eliminated.has(e.id)) return;
      eliminated.add(e.id);
      // Name the specific bot instance, not just its app — an app fields
      // several bots, and "My First Bot eliminated" reads as the whole team
      // being out. "<12>" is the same readable id every log line shows:
      // (app position + 1) * 10 + bot position + 1.
      const apps = arenaForMarkersRef.current.apps;
      const appIndex = apps.findIndex((a) =>
        a.bots.some((bot) => bot.id === e.id)
      );
      const app = apps[appIndex];
      const botIndex = app ? app.bots.findIndex((bot) => bot.id === e.id) : -1;
      addLogMarker(
        'eliminated',
        app
          ? `${titleCase(app.name)} <${
              (appIndex + 1) * 10 + botIndex + 1
            }> eliminated`
          : 'Bot eliminated',
        e.time ?? getPlaybackTime()
      );
    };
    const onSuddenDeath = (event: unknown) => {
      addLogMarker(
        'suddenDeath',
        'Sudden death — health decays until a winner remains',
        (event as { time?: number }).time ?? getPlaybackTime()
      );
    };
    emitter.addListener('arenaRestart', onRestart);
    emitter.addListener('botDamaged', onDamaged);
    emitter.addListener('arenaSuddenDeath', onSuddenDeath);
    return () => {
      emitter.removeListener('arenaRestart', onRestart);
      emitter.removeListener('botDamaged', onDamaged);
      emitter.removeListener('arenaSuddenDeath', onSuddenDeath);
    };
  }, []);

  // Whole-app theme: reflect the preference onto <body> so CSS (variables under
  // `body.dark`) re-themes the page, docs, and log console; the boolean is also
  // passed to the arena filter and the editor's Ace theme.
  const darkMode = useDarkMode();
  useEffect(() => {
    document.body.classList.toggle('dark', darkMode);
  }, [darkMode]);

  // Arena "debug view": the schematic render toggled from the arena toolbar.
  // Signed out, the arena shows the public demo and the toolbar (with the
  // toggle) isn't rendered — so the persisted preference must not leak in:
  // the demo always gets the normal terrain render.
  const debugMode = useDebugMode() && !!user;

  // On phone-sized viewports (below the navbar's `expand="sm"` breakpoint) the
  // 50/50 split is unusable, so the arena pane is dropped entirely and the
  // content pane widens to fill the screen. The arena data stream stays wired
  // up (see useArenaStream above) so the arena is instantly correct if the
  // viewport widens back (e.g. rotation) — only its render is gated.
  const isMobile = useIsMobile();

  // Reactive session watchdog: every 30s probe GET /api/user. On success, reset
  // the failure count. On failure, attempt a silent token refresh and only sign
  // the user out after repeated failures (nextSessionProbeState) — so a transient
  // blip, a server 500 that leaves the cookie intact, or the brief window during
  // a refresh never flashes a sign-out. Together with the proactive refresh
  // below, a signed-in user stays signed in as long as GIS can re-issue.
  //
  // Only runs while signed in. Left ungated it polled for logged-out visitors
  // too, and every 401 drove a One Tap prompt — which both nagged anonymous
  // readers on public pages and signed a just-logged-out user back in.
  useEffect(() => {
    if (!user) return;
    const interval = setInterval(() => {
      axios
        .get(`/api/user`)
        .then(() => {
          consecutiveAuthFailures.current = 0;
        })
        .catch(() => {
          const { failures, clear } = nextSessionProbeState(
            consecutiveAuthFailures.current,
            false
          );
          consecutiveAuthFailures.current = failures;
          // Try to recover the session silently before giving up.
          requestSessionRefresh();
          if (clear) {
            consecutiveAuthFailures.current = 0;
            setUser(null as unknown as User);
          }
        });
    }, 30000);
    return () => clearInterval(interval);
  }, [user]);

  // Proactive refresh: while signed in, re-mint the id token well inside its ~1h
  // TTL so the cookie never lapses in the first place (the probe above is the
  // backstop). Gated on `user` so it never runs logged-out and stops on sign-out.
  //
  // Keyed on the user id, not the user object: `user` is replaced by a fresh
  // object on every profile refetch (rename, create app, …), and depending on
  // it restarted this 45-minute timer each time — an active user could churn
  // the timer indefinitely and never actually get a refresh.
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    const interval = setInterval(
      () => requestSessionRefresh(),
      SESSION_REFRESH_INTERVAL_MS
    );
    return () => clearInterval(interval);
  }, [userId]);

  useEffect(() => {
    // Google Identity Services may be unavailable in local dev (the GSI script is
    // blocked/offline, or auth is bypassed server-side). Guard so the rest of the
    // app — including the on-load auth check below — still runs.
    if (typeof google !== 'undefined' && google.accounts?.id) {
      google.accounts.id.initialize({
        client_id:
          '926984742216-a5uuqefrrrvnn5pa87e357kld6rv2bsc.apps.googleusercontent.com',
        // Let a returning, already-consented, single-account user get a fresh
        // credential without a click — this is what lets requestSessionRefresh
        // re-mint the token silently (and auto-signs a returning user back in).
        auto_select: true,
        callback: (response: { credential: string; select_by?: string }) => {
          // One callback serves BOTH an interactive sign-in (button / One Tap)
          // and a background token refresh. GIS tells us which via `select_by`
          // — 'auto' is Google choosing an account with no user action. Both
          // establish the session identically via establishSession; only a
          // credential the user actually chose surfaces an error. The server
          // verifies the credential and sets an HttpOnly session cookie (not
          // readable by JS).
          const source = classifyCredential(response.select_by);
          // Refuse an automatic credential after a deliberate sign-out — this
          // is the loop that logged a user straight back in ~30s after they
          // clicked Sign out.
          if (!shouldAcceptCredential(source, isSignedOutDeliberately())) {
            if (google.accounts?.id) google.accounts.id.cancel();
            return;
          }
          const interactive = source === 'interactive';
          // A credential the user picked is an intent to sign in — it retires
          // the deliberate-sign-out record.
          if (interactive) clearSignedOut();
          establishSession(response.credential)
            .then((loadedUser) => {
              setUser(loadedUser);
              consecutiveAuthFailures.current = 0;
              google.accounts.id.cancel();
            })
            .catch((err) => {
              // A background refresh must never pop UI — stay quiet and let the
              // reactive probe handle an eventual real sign-out.
              if (!interactive) return;
              // Don't fail silently on an interactive sign-in — a rejected
              // /api/session (e.g. the server couldn't verify the Google token)
              // used to just close the popup and do nothing. Surface it.
              const status = err?.response?.status;
              console.error(
                `Sign-in failed${status ? ` (HTTP ${status})` : ''}.` +
                  ' The server could not establish a session from the Google' +
                  ' credential. Check the server logs (event="auth.failed").',
                err
              );
              window.alert(
                'Sign-in failed — the server could not verify your Google ' +
                  'login. Please try again; if it persists, the site may be ' +
                  'misconfigured.'
              );
            });
        },
      });
    }

    // Restore an existing session on mount. Run it directly rather than from
    // window.onload: that event may have already fired by the time React mounts
    // (e.g. after an HMR update, or when the bundle loads after `load`), in which
    // case the handler never runs and the app is stuck on the sign-in button
    // until a manual refresh — the local-dev auth bypass looked "broken" for
    // exactly this reason. The `id` guard ignores a 200 that isn't the user JSON
    // (e.g. an SPA index.html returned when /api isn't proxied — see the Vite
    // dev proxy), so it can't cascade into a bogus /api/user/undefined call.
    axios
      .get(`/api/user`)
      .then((res) => {
        if (!res.data || !res.data.id) return; // not an authenticated user payload
        // A live server session outranks a stale deliberate-sign-out record
        // (e.g. the logout DELETE failed): we are demonstrably signed in, so
        // clear it rather than leave refresh permanently disabled.
        clearSignedOut();
        return axios
          .get(`/api/user/${res.data.id}`)
          .then((res) => setUser(res.data));
      })
      .catch(() => undefined);
  }, []);

  // (Re)render the Google sign-in button whenever the theme changes so it
  // matches light/dark mode. GSI has no post-render theme setter, so we
  // re-invoke renderButton with the matching variant (`filled_black` reads
  // correctly on the dark navbar; `outline` on the light one). The container
  // only exists while signed out (see navbar), so guard on both the GSI global
  // and the element; `user` in the deps re-renders it after a sign-out.
  useEffect(() => {
    const el = document.getElementById('GoogleLoginButton');
    if (typeof google !== 'undefined' && google.accounts?.id && el) {
      google.accounts.id.renderButton(el, {
        theme: darkMode ? 'filled_black' : 'outline',
        size: 'medium',
      });
    }
  }, [darkMode, user]);

  return (
    <>
      <div
        style={{
          position: 'absolute',
          height: '100%',
          width: isMobile ? '100%' : '50%',
          top: 0,
          left: 0,
          padding: '10px 5px 10px 10px',
        }}
      >
        <Router>
          <NavBridge onReady={(nav) => (navigateRef.current = nav)} />
          <Nav
            user={user}
            arena={arena}
            isPaused={isPaused}
            doCreateApp={() => {
              axios
                .get(`/api/user/${user.id}`)
                .then((res) => setUser(res.data));
            }}
            doLogout={() => {
              // Record the sign-out FIRST, before anything async: it is what
              // makes the refusal in the GIS callback and requestSessionRefresh
              // stick, and it survives a reload. disableAutoSelect() is still
              // called (it is Google's documented remedy) but is no longer
              // relied on alone — in practice it did not stop an explicit
              // prompt() from auto-selecting the account straight back.
              markSignedOut();
              if (typeof google !== 'undefined' && google.accounts?.id) {
                google.accounts.id.disableAutoSelect();
              }
              // Clear the server-side HttpOnly session cookie, then drop the
              // client user so the UI returns to the signed-out state.
              axios
                .delete(`/api/session`)
                .finally(() => setUser(null as unknown as User));
            }}
          />

          <div
            style={{
              height: 'calc(100% - 77px)',
              overflow: 'scroll',
              margin: '10px',
            }}
          >
            {/* Catches a lazy route whose chunk no longer exists (the site was
                redeployed while this tab was open) and reloads once into the
                current build, instead of letting React unmount to a blank page. */}
            <ChunkErrorBoundary>
              <Suspense fallback={null}>
                <Routes>
                  <Route path="/" element={<MarkdownPage path="index" />} />
                  <Route
                    path="/privacy"
                    element={<MarkdownPage path="privacy" />}
                  />
                  <Route
                    path="/examples"
                    element={<MarkdownPage path="examples" />}
                  />
                  {/* Read-only, in-app viewer for an example bot with a
                    clone-into-your-arena action. Linked from examples.md. */}
                  <Route
                    path="/samples/:name"
                    element={
                      <SamplePage
                        user={user}
                        onCloned={() =>
                          user &&
                          axios
                            .get(`/api/user/${user.id}`)
                            .then((res) => setUser(res.data))
                        }
                      />
                    }
                  />
                  <Route
                    path="/learn/docs"
                    element={<MarkdownPage path="dev" />}
                  />
                  {/* Old docs URL — redirect to the new one, preserving any
                    #section hash so existing deep links keep working. */}
                  <Route
                    path="/dev"
                    element={
                      <Navigate
                        to={{
                          pathname: '/learn/docs',
                          hash: window.location.hash,
                        }}
                        replace
                      />
                    }
                  />
                  <Route
                    path="/rules"
                    element={<MarkdownPage path="rules" />}
                  />
                  <Route path="/faq" element={<MarkdownPage path="faq" />} />
                  <Route
                    path="/error-codes"
                    element={<MarkdownPage path="error-codes" />}
                  />
                  <Route
                    path="/classic"
                    element={<MarkdownPage path="classic-robocode" />}
                  />
                  <Route
                    path="/learn"
                    element={<MarkdownPage path="learn" />}
                  />
                  <Route path="/learn/:slug" element={<LessonPage />} />
                  {/* Global bot ladder — public, linked from the main nav. The
                    signed-in user's own bots are bolded; the server marks them
                    by including the real appId only on the viewer's own rows. */}
                  <Route
                    path="/leaderboard"
                    element={<LeaderboardPage signedIn={!!user} />}
                  />
                  {/* A personal tournament (GitHub #119): the global ratings
                    filtered to its members' bots. The URL is the join link —
                    public to view, sign-in to join. */}
                  <Route
                    path="/leaderboard/:tournamentId"
                    element={<TournamentPage signedIn={!!user} />}
                  />
                  {/* Own badges (GitHub #121) — private, so the page gates itself
                    on the API's 401 rather than on the app's user state. */}
                  <Route path="/profile" element={<ProfilePage />} />
                  <Route path="/unsubscribe" element={<UnsubscribePage />} />
                  <Route path="/admin" element={<AdminPage />} />
                  {/* Explainer for the global rankings/ladder. Distinct from
                    /leaderboard (the live board) so it doesn't collide. */}
                  <Route
                    path="/rankings"
                    element={<MarkdownPage path="rankings" />}
                  />
                  {/* Dev blog — a manifest-driven index (posts appear once their
                    date arrives) + per-post markdown pages, mirroring /learn.
                    Posts are markdown at public/docs/blog/<slug>.md. */}
                  <Route path="/blog" element={<BlogIndexPage />} />
                  <Route path="/blog/:slug" element={<BlogPostPage />} />
                  <Route
                    path="/about"
                    element={<MarkdownPage path="about" />}
                  />
                  {/* MCP setup guide, linked from the homepage getting-started list. */}
                  <Route path="/mcp" element={<MarkdownPage path="mcp" />} />
                  <Route
                    path="/vscode"
                    element={<MarkdownPage path="vscode" />}
                  />
                  {/* OAuth approval landing for MCP clients (see api/oauth.ts). */}
                  <Route
                    path="/mcp/authorize"
                    element={<McpAuthorizePage user={user} />}
                  />

                  <Route
                    path="user/:userId/app/:appId"
                    element={
                      <AppPage
                        arena={arena}
                        doDelete={() => {
                          axios
                            .get(`/api/user/${user.id}`)
                            .then((res) => setUser(res.data));
                        }}
                        emitter={emitter}
                      />
                    }
                  />
                  <Route
                    path="user/:userId/arena/logs"
                    element={<ArenaLogPage />}
                  />
                  <Route
                    path="/app/:appId"
                    element={
                      <PublicAppPage
                        user={user}
                        onCloned={() =>
                          user &&
                          axios
                            .get(`/api/user/${user.id}`)
                            .then((res) => setUser(res.data))
                        }
                      />
                    }
                  />
                  <Route
                    path="/add-app/:appId"
                    element={
                      <AddAppPage
                        user={user}
                        onAdded={() =>
                          user &&
                          axios
                            .get(`/api/user/${user.id}`)
                            .then((res) => setUser(res.data))
                        }
                      />
                    }
                  />
                  {/* Catch-all: any unmatched URL gets a friendly 404 instead of
                    an empty content area. The server marks unknown routes
                    noindex (util/seo.ts). Keep this LAST. */}
                  <Route path="*" element={<NotFoundPage />} />
                </Routes>
              </Suspense>
            </ChunkErrorBoundary>
          </div>
        </Router>
      </div>
      {!isMobile && (
        <div
          style={{
            position: 'absolute',
            height: '100%',
            width: '50%',
            top: 0,
            left: '50%',
            padding: '10px 10px 10px 5px',
          }}
        >
          {user && (
            <div
              style={{
                position: 'absolute',
                top: '22px',
                left: '22px',
                // The arena SVG below sets `isolation: isolate`, which gives it its
                // own stacking context in the positioned-paint layer; being later
                // in the DOM it would otherwise paint over this toolbar. Lift the
                // toolbar above it so the pause/resume/restart controls stay visible.
                zIndex: 1,
              }}
            >
              <ArenaToolbar
                isPaused={isPaused}
                doPause={() => axios.post(`/api/user/${user.id}/arena/pause`)}
                doResume={() => axios.post(`/api/user/${user.id}/arena/resume`)}
                doRestart={() =>
                  axios.post(`/api/user/${user.id}/arena/restart`)
                }
                doStep={() => axios.post(`/api/user/${user.id}/arena/step`)}
                doShare={arena.id ? doShare : undefined}
                botCount={arena.botCount}
                doSetBotCount={(count) =>
                  axios.post(`/api/user/${user.id}/arena/bot-count`, {
                    botCount: count,
                  })
                }
              />
              {shareNotice && (
                // The same green "success" theme as the bot share-link notice
                // (page/app/appPage.tsx), kept compact. Positioned absolutely (out
                // of flow) just below the toolbar: the toolbar's container shrinks
                // to fit and the ButtonToolbar is right-aligned, so an in-flow
                // notice wider than the buttons would widen the container and shove
                // them — this floats the toast without disturbing the layout.
                <Alert
                  variant="success"
                  className="py-1 px-2 mb-0"
                  style={{
                    position: 'absolute',
                    top: '100%',
                    left: 0,
                    marginTop: '6px',
                    whiteSpace: 'nowrap',
                    fontSize: '0.8rem',
                  }}
                >
                  {shareNotice}
                </Alert>
              )}
            </div>
          )}
          {user && (
            <div
              style={{
                position: 'absolute',
                top: '22px',
                right: '22px',
                // Above the arena SVG's own stacking context (isolation: isolate),
                // mirroring the toolbar at top-left, so the roster legend stays
                // visible over the arena.
                zIndex: 1,
              }}
            >
              <ArenaLegend arena={arena} />
            </div>
          )}
          <ArenaSvg
            darkMode={darkMode}
            debugMode={debugMode}
            arena={arena}
            time={time}
            onOpenBot={openBot}
          ></ArenaSvg>
        </div>
      )}
    </>
  );
}

export default App;
