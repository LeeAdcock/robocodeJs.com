import Clock from './clock';
import { EventEmitter } from 'node:events';
import App, { AppId } from './app';
import Bot, { BOT_MAX_SPEED } from './bot';
import ivm from 'isolated-vm';
import Arena from './arena';
import compiler from '../util/compiler';
import type { SourceScan } from '../util/errorHints';

import Simulation, { applyEliminations } from '../util/simulation';
import appService from '../services/AppService';
import { ErrorCodes } from './ErrorCodes';
import { logger, LogEvent } from '../util/logger';
import { mulberry32, deterministicBotId } from '../util/random';
import { computeSpawns } from '../util/placement';
import { BotStats, STAT_KEYS } from './botStats';

export type ArenaId = string & {};

// A structured record of a bot fault (a crash), captured for prominent surfacing.
// Unlike the raw console text in `recentLogs`, this carries the error code, the
// fault kind, and (where the isolate provided it) the failing line — so the UI can
// show a jump-to-line banner / in-arena indicator and the MCP `recent_faults` tool
// can hand an AI actionable structure instead of a log string to parse.
export interface BotFault {
  appId: string;
  botId: string;
  botIndex: number;
  code: string; // ErrorCodes value, e.g. "E017"
  kind: string; // where it happened: load | init | handler | timer | execute | catastrophic
  message: string;
  hint?: string; // plain-text advice for common mistakes (util/errorHints.ts)
  line?: number;
  column?: number;
  timedOut: boolean;
  time: number; // simulation tick
}

// A bot command (e.g. `await bot.setSpeed(5)`) that has not yet completed. Its
// promise resolves/rejects when the simulation reaches a state the command was
// waiting for. These are settled once per tick (see settlePendingCommands) rather
// than on a wall-clock timer, so command latency is measured in ticks — the key to
// a deterministic simulation that runs identically at any speed.
interface PendingCommand {
  success: () => boolean;
  failure: (() => boolean) | null;
  resolve: () => void;
  reject: (reason?: unknown) => void;
  msg: string | null;
}

export class Process {
  public appId: AppId;
  public bots: Bot[] = [];
  // The source the bots last loaded, for explaining their errors.
  public sourceScan?: SourceScan;

  // Whether this process has a backing `app` row in the database. True for every
  // real arena/ladder process (its appId is a real uuid). False only for the
  // throwaway process a dry-run compile uses (compiler.check): its appId is a
  // sentinel string, so any DB lookup keyed off it would reject with a uuid
  // syntax error. Code that persists via getAppId() (e.g. Bot.setName) checks
  // this and skips the query for a non-persisted process.
  public readonly persisted: boolean;

  // Per-tick time budget bookkeeping (see Environment.enforceTickBudget). A
  // script (re)load isn't part of any tick's bot work but runs in this same
  // isolate, so a tick it overlaps (a live save mid-match) can't be judged:
  // compiler.execute counts loads in flight and flags that one happened.
  public loadsInFlight = 0;
  public loadedSinceMark = false;

  private sandbox: ivm.Isolate | null = null;

  constructor(appId: AppId, persisted = true) {
    this.appId = appId;
    this.persisted = persisted;
  }

  getAppId = () => this.appId;

  getSandbox = (): ivm.Isolate => {
    if (!this.sandbox || this.sandbox.isDisposed) {
      this.sandbox = new ivm.Isolate({
        memoryLimit: 8,
        onCatastrophicError: (msg) => {
          // A fatal V8 error in the isolate — typically the 8 MB memory limit
          // being hit (runaway allocation / possible abuse). Strong signal to
          // alert on; logged once with the offending app id.
          logger.error(
            { event: LogEvent.SANDBOX_CATASTROPHIC, appId: this.appId, msg },
            'isolate catastrophic error'
          );
          this.bots.forEach((bot) => {
            bot.appCrashed = true;
            bot.logger.error(new Error(`${ErrorCodes.E001}: ${msg}`));
            compiler.emitBotFault(
              bot,
              ErrorCodes.E001,
              'catastrophic',
              new Error(msg)
            );
          });
          this.disposeSandbox();
        },
      });
    }
    return this.sandbox;
  };

  // Dispose the isolate at most once. isolated-vm throws "Isolate is already
  // disposed" if `dispose()` is called on an already-disposed isolate, which
  // previously escaped as an uncaughtException and crashed the process (the
  // 30-minute GC could race the onCatastrophicError handler). Guard on
  // `isDisposed` and never let cleanup throw.
  private disposeSandbox() {
    try {
      if (this.sandbox && !this.sandbox.isDisposed) this.sandbox.dispose();
    } catch (err) {
      logger.warn(
        { event: LogEvent.SANDBOX_CATASTROPHIC, appId: this.appId, err },
        'isolate dispose skipped (already disposed)'
      );
    }
    this.sandbox = null;
  }

  // Total wall time this app's isolate has spent running bot code (ns), or
  // undefined if it has none. One isolate per app, shared by all its bots, so a
  // delta across a tick is exactly that app's time in the tick — including time
  // blocked on host calls, which CPU time would miss (the #507 cost was mostly
  // that). Never creates an isolate.
  wallTimeNs = (): bigint | undefined =>
    this.sandbox && !this.sandbox.isDisposed
      ? this.sandbox.wallTime
      : undefined;

  // Fault the whole app for blowing the per-tick budget: every live bot is
  // marked crashed (Simulation kills it next tick), told why in its log, and
  // reported on the fault feed — the same shape as onCatastrophicError above.
  faultTickBudget(tickMs: number, budgetMs: number, arenaId: string) {
    const msg = `${ErrorCodes.E029}: app exceeded the per-tick time budget (${tickMs} ms in one tick, limit ${budgetMs} ms)`;
    logger.warn(
      {
        event: LogEvent.BOT_FAULT,
        kind: 'tick-budget',
        // A time-limit fault, like a sandbox timeout: feeds the same
        // robocodejs-bot-timeout alarm (event=bot.fault timedOut=true).
        timedOut: true,
        appId: this.appId,
        arenaId,
        tickMs,
        budgetMs,
      },
      'bot tick-budget fault (sandbox timeout)'
    );
    this.bots
      .filter((bot) => bot.health > 0 && !bot.appCrashed)
      .forEach((bot) => {
        bot.appCrashed = true;
        bot.logger.error(new Error(msg));
        compiler.emitBotFault(
          bot,
          ErrorCodes.E029,
          'tick-budget',
          new Error(msg)
        );
      });
  }

  dispose() {
    this.bots.forEach((bot) => bot.getContext().release());
    this.bots = [];
    this.disposeSandbox();
  }
}

// Tick at which "sudden death" begins: health decays until a winner remains.
// Tick-denominated (compared against clock.time, not wall time) so its real-time
// onset scales with `speed` and outcomes stay identical across speeds. Exported
// so the match-summary util reports the same threshold instead of duplicating it.
export const SUDDEN_DEATH_TIME = 7500;

// Ticks of damage-free "deployment" at the start of a match: bullets deal no
// damage (bots still move, scan, aim, and fire) so teams can settle off their
// spawn before combat — removing the last of the start-position luck. ~10s at 1x.
export const DEPLOY_TICKS = 100;

// Per-tick time budget per app (GitHub #507), in ms of the app's isolate wall
// time within one tick (all its bots' handlers, timers and command resumptions
// together). The per-call SANDBOX_TIMEOUT_MS can't catch an app whose bots each
// stay under it while their sum stalls the arena for seconds. Over the budget,
// the app is faulted (E029). TICK_BUDGET_MS=0 disables it.
export const tickBudgetMs = (): number => {
  const raw = process.env.TICK_BUDGET_MS?.trim();
  // Unset or blank means the default: Number('') is 0, which would otherwise
  // silently switch the budget off.
  if (!raw) return 1000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 1000;
};

export default class Environment {
  public processes: Process[] = [];
  private arena: Arena;
  private clock: Clock = { time: 0 };
  // Bumped whenever bot-observable state may change: at the start of every
  // tick (before physics) and when bots are (re)placed. The sandbox keys its
  // per-tick getter cache on it (compiler.ts, __botState): a cached value is
  // only reused while the generation it was read in is still current. Monotonic
  // for the Environment's life — unlike clock.time, which restart() resets, so
  // a cached tick-5 value could otherwise be served after a restart's tick 5.
  private stateGen = 0;
  public stoppedAt: Date = new Date();
  private emitter: EventEmitter = new EventEmitter();
  private running = false;

  // Set while a driven match (runMatchToDecision) is claiming this live arena, so
  // a second concurrent driver refuses instead of corrupting the in-flight match.
  // See beginMatch()/endMatch() below.
  private matchInFlight = false;

  // Idle auto-pause (EnvironmentService.pauseIdle). Nothing else ever pauses a
  // running arena, so without this every arena anyone resumed kept ticking —
  // isolates and all — until the next deploy, long after its owner left. The
  // service pauses an arena with no SSE listeners and no recent access, and
  // marks it here so the next access (EnvironmentService.get) resumes it
  // transparently. Distinct from a user pause: a user-paused arena must stay
  // paused, so any explicit pause()/resume() clears the flag.
  private idlePaused = false;
  // Last time the arena was accessed (EnvironmentService.get) or lost a viewer.
  private lastActivityAt = Date.now();

  // Simulation speed. `1` = the baseline 100 ms/tick (10 ticks/s). Higher values
  // run proportionally faster; `0` means "unbounded" — run each tick as soon as the
  // previous one's bot work has settled ("as fast as possible"). In-memory only;
  // set via the API / MCP tools, never persisted. See BASE_TICK_MS / tickMs().
  private speed = 1;
  private static readonly BASE_TICK_MS = 100;

  // How many bots each app fields (1–5). In-memory only, like speed — set via
  // the API / MCP tools, never persisted, so a rebuilt Environment starts back
  // at the default. Applied live by setBotCount() and used by restart()/addApp()
  // when (re)building teams. The ceiling of 5 is the existing resource envelope
  // (all of an app's bots share its one 8 MB isolate).
  private botCount = Environment.DEFAULT_BOT_COUNT;
  public static readonly DEFAULT_BOT_COUNT = 5;
  public static readonly MAX_BOT_COUNT = 5;
  // Set while the async tick loop (runLoop) is alive, so resume() doesn't start a
  // second concurrent loop.
  private looping = false;

  // Exponential moving average of per-tick wall-clock duration (ms), maintained
  // in runLoop from the elapsed time it already measures for pacing. A cheap O(1)
  // health gauge (read by /health via EnvironmentService.metrics) — a rising value
  // flags an overloaded arena. 0 until the first tick completes.
  private avgTickMs = 0;
  // Last time this arena logged arena.slow (ms epoch), for throttling.
  private slowLoggedAt = 0;

  // Where this arena's cumulative bot stats go when they're flushed, or null to
  // discard them. Null by DEFAULT, and that default is load-bearing: only
  // EnvironmentService.get installs a sink, and it is the sole place a real
  // arena's Environment is constructed. LadderService builds its ephemeral
  // Environment directly (`new Environment(arena)`), so it never gets a sink and
  // every flush below is a silent no-op there — the ladder hook owns ranked
  // counters exclusively, and its dispose() cannot double-count them. That's a
  // structural guarantee rather than an owner check somebody has to remember.
  //
  // Keeping it an injected callback also means Environment never imports the
  // achievement layer: no import cycle, and the existing env tests keep running
  // with no database mock.
  private statsSink:
    ((deltas: Partial<Record<keyof BotStats, number>>) => void) | null = null;

  // Commands the bots are awaiting, settled deterministically each tick. Each
  // entry lives on the HOST heap (outside the isolates' 8 MB limits), but growth
  // is bounded structurally: every command is charged against its issuing bot's
  // per-tick budget (MAX_COMMANDS_PER_TICK, bot.ts) and exceeding it faults the
  // bot, so the queue can never exceed ~budget × live bots.
  private pendingCommands: PendingCommand[] = [];
  // In-flight isolate operations (event-handler dispatches, command settlements,
  // timer callbacks) started during the current tick. The loop awaits these before
  // advancing so every bot has run to its next await-park — this is what makes
  // acceleration deterministic instead of dropping bot decisions at speed.
  private botOps: Set<Promise<unknown>> = new Set();
  // Safety bound on the per-tick drain loop so a pathological bot that issues an
  // unbounded chain of immediately-resolving commands can't spin a tick forever.
  private static readonly MAX_DRAIN_ROUNDS = 10000;

  // Bounded history of the most recent bot console 'log' emits. The SSE /logs
  // stream is live-only (a late subscriber misses earlier output), so this lets a
  // request/response caller — notably the MCP `recent_logs` tool — read and search
  // what was just logged. Capped to avoid unbounded growth on a long-running
  // arena; deeper buffer = more searchable history but more per-arena memory
  // (~200 B typical, ~2.3 KB worst case per entry). Env-tunable (MAX_RECENT_LOGS)
  // like the other host-footprint caps so prod can dial it without a redeploy.
  private static readonly MAX_RECENT_LOGS =
    Number(process.env.MAX_RECENT_LOGS) || 1500;
  private recentLogs: unknown[] = [];

  // Monotonic id stamped on every bot console log record. It exists so the UI
  // can dedupe the replay the /logs stream sends on each reconnect, which only
  // needs uniqueness within one arena's stream — this used to be a randomUUID(),
  // 44 bytes of pure entropy per ~196-byte record that defeated compression
  // (identical records differing only in this field gzip 5.8x worse with uuids
  // than with a counter). Deliberately NOT reset by restart(): recentLogs
  // survives a restart, so a reset would let a new record collide with a
  // replayed one still held in the client's ring and be dropped as a duplicate.
  private logSeq = 0;

  // Bounded history of the most recent structured bot faults (crashes), the
  // counterpart to recentLogs for the MCP `recent_faults` tool and the SSE
  // `botFault` event. Smaller than the log buffer — crashes are rare and each
  // matters.
  private static readonly MAX_RECENT_FAULTS = 100;
  private recentFaults: BotFault[] = [];

  // Seeded PRNG for the arena's random setup (bot placement + starting
  // orientations). Fixing the seed makes a match reproducible; by default it is
  // seeded nondeterministically so arenas still vary. In-memory only, like speed.
  private seed: number;
  private rng: () => number;
  // Whether the seed was explicitly pinned by a caller (setSeed with a finite
  // value) vs. the default nondeterministic seed. restart() branches on this: a
  // pinned seed rewinds the stream so every restart reproduces the identical
  // match, while an unpinned arena mints a fresh seed per restart so it keeps
  // varying (and emits it, so the match that just ran is still reproducible after
  // the fact by pinning that seed).
  private seedPinned = false;

  constructor(arena: Arena) {
    this.arena = arena;
    this.emitter = new EventEmitter();
    // Default to a nondeterministic seed so behaviour matches the previous
    // Math.random() setup until a caller pins one.
    this.seed = Math.floor(Math.random() * 0x100000000);
    this.rng = mulberry32(this.seed);
  }

  setStatsSink = (
    sink: ((deltas: Partial<Record<keyof BotStats, number>>) => void) | null
  ) => {
    this.statsSink = sink;
  };

  // Hand this arena's accumulated bot stats to the sink as a DELTA since the last
  // flush, then re-snapshot.
  //
  // Delta-based rather than absolute because bot stats live only in memory and are
  // destroyed by restart() (which disposes and rebuilds every Bot), while the only
  // sandbox game-over fires when EVERY app is dead — so no single moment sees a
  // match's final totals reliably. Flushing at every point where the stats are about
  // to die would double-count if it were absolute; because it's a delta with a
  // re-snapshot, a second call with no ticks in between emits nothing, so it is safe
  // to call from all of them.
  //
  // `> 0` (not `!== 0`) because the counters are monotonic — it also makes a negative
  // bump impossible if a bot is ever rebuilt underneath a stale snapshot.
  private flushStats = (): void => {
    if (!this.statsSink) return;
    const deltas: Partial<Record<keyof BotStats, number>> = {};
    let any = false;
    for (const process of this.processes) {
      for (const bot of process.bots) {
        for (const key of STAT_KEYS) {
          const delta = bot.stats[key] - bot.flushedStats[key];
          if (delta > 0) {
            deltas[key] = (deltas[key] ?? 0) + delta;
            any = true;
          }
          bot.flushedStats[key] = bot.stats[key];
        }
      }
    }
    if (any) this.statsSink(deltas);
  };

  dispose = () => {
    // Last chance: this runs on the 30-minute idle GC, on arena delete, and on
    // shutdown, and the bots (with their stats) are gone immediately after.
    this.flushStats();
    this.processes.forEach((process) => process.dispose());
  };

  // --- Single-match driver guard ------------------------------------------
  // runMatchToDecision (util/runMatch.ts, behind the MCP run_match tool) drives a
  // match by mutating this live arena — setSeed / restart / resume / pause. Two
  // such drivers on the same Environment at once stomp each other's restart and
  // speed state, producing corrupt near-instant "matches" (observed when a slow
  // run_match timed out client-side and the client retried while the first was
  // still running). The matchInFlight flag serializes them: beginMatch()
  // atomically claims the arena and endMatch() releases it. The check-and-set is
  // synchronous, so it is race-free on the single-threaded event loop. Ephemeral
  // ladder environments are single-use, so they never contend.

  // Try to claim this arena for a driven match. Returns false if one is already
  // running (the caller should refuse rather than corrupt the in-flight match).
  beginMatch = (): boolean => {
    if (this.matchInFlight) return false;
    this.matchInFlight = true;
    return true;
  };

  // Release the claim taken by beginMatch(). Safe to call unconditionally.
  endMatch = () => {
    this.matchInFlight = false;
  };

  // --- Idle auto-pause (see idlePaused) -------------------------------------

  touch = () => {
    this.lastActivityAt = Date.now();
  };

  getIdleMs = (now = Date.now()) => now - this.lastActivityAt;

  // Whether anyone is watching: an open /events or /logs SSE stream (incl. the
  // public /watch page and the homepage demo).
  hasViewers = () =>
    this.emitter.listenerCount('event') + this.emitter.listenerCount('log') > 0;

  isIdlePaused = () => this.idlePaused;

  // Pause a running arena for idleness. Refuses while a driven match
  // (run_match) holds the arena — it is busy even with nobody watching.
  idlePause = (): boolean => {
    if (!this.running || this.matchInFlight) return false;
    this.pause();
    this.idlePaused = true;
    return true;
  };

  // Resume an arena the idle sweep paused. A no-op for any other arena, so a
  // user-paused one stays paused.
  wake = (): boolean => {
    if (!this.idlePaused) return false;
    this.resume();
    return true;
  };

  isRunning = () => this.running;
  // True while the async tick loop is still alive. pause() only flips `running`
  // off; the loop finishes its in-flight tick (bot handlers on the isolate
  // thread pool) before exiting and clearing this. A caller that disposes the
  // isolates right after pausing (e.g. the ephemeral ladder match) must wait for
  // this to go false first, or dispose() races an in-flight apply → an "Isolate
  // was disposed during execution" bot.fault.
  isLooping = () => this.looping;
  getTime = () => this.clock.time;
  getStateGen = () => this.stateGen;
  getProcesses = () => this.processes;
  getAvgTickMs = () => this.avgTickMs;
  getArena = () => this.arena;

  addListener = (
    eventName: string | symbol,
    listener: (...args: unknown[]) => void
  ) => {
    this.emitter.addListener(eventName, listener);

    if (eventName === 'event') {
      this.processes.forEach((process) => {
        appService
          .get(process.getAppId())
          .then((app) => {
            if (!app) return;
            // Emit the app placement BEFORE its bots. The client reducer attaches
            // each arenaPlaceBot to an already-placed app, so a bot arriving first
            // would be dropped — the bootstrap/reconnect race that left bots
            // missing until a restart. Emitting bots inside this `.then` (after the
            // app) guarantees the order, matching restart()'s app-then-bots path.
            listener({
              type: 'arenaPlaceApp',
              id: process.getAppId(),
              name: app.getName(),
            });
            process.bots.forEach((bot) => {
              listener({
                type: 'arenaPlaceBot',
                id: bot.id,
                appId: process.getAppId(),
                bodyOrientation: bot.orientation,
                bodyOrientationVelocity: bot.orientationVelocity,
                turretOrientation: bot.turret.orientation,
                turretOrientationVelocity: bot.turret.orientationVelocity,
                radarOrientation: bot.turret.radar.orientation,
                radarOrientationVelocity: bot.turret.radar.orientationVelocity,
                speed: bot.speed,
                speedMax: BOT_MAX_SPEED,
                x: bot.x,
                y: bot.y,
              });
            });
          })
          // Fire-and-forget bootstrap replay: addListener returns synchronously,
          // so a DB rejection here would escape as an unhandledRejection (tripping
          // the process.fatal alarm) rather than surfacing to a caller.
          .catch((err) =>
            logger.warn(
              { appId: process.getAppId(), err },
              'arena bootstrap replay failed'
            )
          );
      });

      if (this.isRunning()) {
        listener({
          type: 'arenaResumed',
        });
      } else {
        listener({
          type: 'arenaPaused',
        });
      }
    }
    return this;
  };

  removeListener = (
    eventName: string | symbol,
    listener: (...args: unknown[]) => void
  ) => {
    this.emitter.removeListener(eventName, listener);
    // Start the idle clock from when the last viewer left, not their arrival.
    this.touch();
    return this;
  };

  emit(eventName: string | symbol, ...args: unknown[]): boolean {
    if (eventName === 'log') {
      this.recentLogs.push(args[0]);
      if (this.recentLogs.length > Environment.MAX_RECENT_LOGS) {
        this.recentLogs.splice(
          0,
          this.recentLogs.length - Environment.MAX_RECENT_LOGS
        );
      }
    }
    return this.emitter.emit(eventName, ...args);
  }

  // Next id for a bot console log record (see logSeq).
  nextLogId = (): number => ++this.logSeq;

  // The most recent bot console logs (oldest first), up to MAX_RECENT_LOGS. Pass
  // a limit to read only the tail.
  getRecentLogs = (limit?: number): unknown[] =>
    limit ? this.recentLogs.slice(-limit) : [...this.recentLogs];

  // Record a bot fault: buffer it for later retrieval (MCP `recent_faults`) and
  // broadcast it on the SSE `event` stream as a `botFault` so the UI can surface
  // the crash prominently (banner, in-arena indicator, jump-to-line).
  reportFault = (fault: BotFault) => {
    this.recentFaults.push(fault);
    if (this.recentFaults.length > Environment.MAX_RECENT_FAULTS) {
      this.recentFaults.splice(
        0,
        this.recentFaults.length - Environment.MAX_RECENT_FAULTS
      );
    }
    this.emit('event', { type: 'botFault', ...fault });
  };

  // The most recent bot faults (oldest first), optionally limited to a bot and/or
  // capped to the tail.
  getRecentFaults = (limit?: number, appId?: string): BotFault[] => {
    const faults = appId
      ? this.recentFaults.filter((f) => f.appId === appId)
      : this.recentFaults;
    return limit ? faults.slice(-limit) : [...faults];
  };

  // --- Random seed (reproducible setup) ----------------------------------

  getSeed = () => this.seed;

  // A seeded random number in [0, 1). Used for bot placement and starting
  // orientations, so a fixed seed reproduces the match setup exactly.
  random = () => this.rng();

  // Reseed the arena's PRNG. Resets the stream, so the next restart (which
  // reconstructs all bots) lays out an identical match for a given seed. A finite
  // value pins the seed (restart will rewind to it and reproduce); a non-finite
  // value picks a fresh nondeterministic seed and leaves the arena unpinned.
  setSeed(seed: number) {
    this.seedPinned = Number.isFinite(seed);
    this.seed = this.seedPinned
      ? seed >>> 0
      : Math.floor(Math.random() * 0x100000000);
    this.rng = mulberry32(this.seed);
    this.emit('event', { type: 'arenaSeed', seed: this.seed });
  }

  // --- Simulation speed ---------------------------------------------------

  getSpeed = () => this.speed;

  // Target wall-clock ms between ticks. `0` (unbounded) yields 0, i.e. no pacing
  // delay — the loop advances as soon as the tick's bot work has settled. Exposed
  // so the status snapshot and connected UIs can pace playback to match.
  getTickMs = () =>
    this.speed > 0 ? Environment.BASE_TICK_MS / this.speed : 0;
  private tickMs = () => this.getTickMs();

  // Set the simulation speed multiplier. Any non-finite or non-positive value is
  // treated as `0` (unbounded / "as fast as possible"). The running loop picks up
  // the new pacing on its next iteration; connected UIs adopt it via the emitted
  // event.
  setSpeed(speed: number) {
    this.speed = Number.isFinite(speed) && speed > 0 ? speed : 0;
    this.emit('event', {
      type: 'arenaSpeed',
      speed: this.speed,
      tickMs: this.tickMs(),
    });
  }

  // --- Bots per app -------------------------------------------------------

  getBotCount = () => this.botCount;

  // Set how many bots each app fields (clamped to 1–MAX_BOT_COUNT). Applied
  // live: every process immediately spawns its shortfall (new bots load the
  // app's code and fire START like any other late join) or sheds its newest
  // bots — removed outright, mirroring Process.dispose's per-bot cleanup, with
  // no death or elimination recorded. The setting also drives restart() and
  // addApp(), so future matches and newly added apps field the same quantity.
  setBotCount(count: number): Promise<unknown> {
    this.botCount = Math.min(
      Environment.MAX_BOT_COUNT,
      Math.max(1, Math.floor(count))
    );
    this.emit('event', { type: 'arenaBotCount', botCount: this.botCount });

    // Bank cumulative stats before any bots vanish (same reasoning as
    // removeApp: settling every app's deltas early is harmless).
    if (this.processes.some((p) => p.bots.length > this.botCount)) {
      this.flushStats();
    }

    return Promise.all(
      this.processes.map((process) => {
        while (process.bots.length > this.botCount) {
          const [bot] = process.bots.splice(process.bots.length - 1, 1);
          this.emitter.emit('event', {
            type: 'arenaRemoveBot',
            id: bot.id,
            appId: process.getAppId(),
          });
          // Release the bot's isolate context (the process-shared isolate stays
          // alive for its remaining siblings). Timers need no explicit stop:
          // they live on the Bot itself, which nothing references once spliced.
          bot.getContext().release();
        }
        const spawns: Promise<unknown>[] = [];
        while (process.bots.length < this.botCount) {
          spawns.push(this.spawnBot(process));
        }
        return Promise.all(spawns);
      })
    );
  }

  // --- Deterministic bot execution ---------------------------------------

  // Register an in-flight isolate operation so the tick loop's drain awaits it.
  // The wrapper swallows rejections (a settled/cancelled command surfacing as a
  // rejected apply is normal, not a crash) and self-removes when done.
  trackBotOp = (op: Promise<unknown>) => {
    const wrapped: Promise<unknown> = Promise.resolve(op)
      .catch(() => undefined)
      .finally(() => this.botOps.delete(wrapped));
    this.botOps.add(wrapped);
  };

  // Create a promise that settles when the simulation reaches the desired state.
  // Replaces the old wall-clock (setTimeout) polling: conditions are checked at
  // call time and then once per tick by settlePendingCommands, so a command's
  // completion is measured in ticks and is identical at any speed.
  waitForCondition = (
    success: () => boolean,
    failure: (() => boolean) | null,
    msg: string | null
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (success()) return resolve();
      if (failure && failure()) return reject(msg);
      this.pendingCommands.push({ success, failure, resolve, reject, msg });
    });

  // Settle every pending command whose success/failure condition now holds.
  // Returns how many settled this pass (the drain loop uses it to detect progress).
  settlePendingCommands = (): number => {
    if (this.pendingCommands.length === 0) return 0;
    const remaining: PendingCommand[] = [];
    let settled = 0;
    for (const command of this.pendingCommands) {
      if (command.success()) {
        command.resolve();
        settled += 1;
      } else if (command.failure && command.failure()) {
        command.reject(command.msg);
        settled += 1;
      } else {
        remaining.push(command);
      }
    }
    this.pendingCommands = remaining;
    return settled;
  };

  // Run all of this tick's bot work to quiescence: settle commands the tick's
  // physics satisfied (resuming parked handlers), let freshly-dispatched handlers
  // run to their next await-park, and repeat until nothing is left in flight. Each
  // isolate apply is independently bounded by SANDBOX_TIMEOUT_MS, and the round
  // count is capped, so untrusted code can never hang the loop indefinitely.
  private drainBotWork = async (): Promise<void> => {
    // A macrotask boundary. Command settlements reach the isolate through a
    // microtask hop (exposeAsync's `.then(settle)`), and isolate applies complete
    // on the thread pool; flushing to the next macrotask guarantees both have
    // registered in botOps before we judge quiescence — without it, work can leak
    // into the next tick and make the result depend on wall-clock timing.
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    // Env-tunable (default MAX_DRAIN_ROUNDS) so tests can force the exhaustion
    // path; 0 makes drain a no-op that reports immediately (so `|| default`
    // would be wrong — 0 is falsy — hence the explicit finite check).
    const parsed = Number(process.env.MAX_DRAIN_ROUNDS);
    const maxRounds = Number.isFinite(parsed)
      ? parsed
      : Environment.MAX_DRAIN_ROUNDS;
    for (let round = 0; round < maxRounds; round++) {
      const settled = this.settlePendingCommands();
      await flush();
      let hadOps = false;
      while (this.botOps.size > 0) {
        hadOps = true;
        await Promise.all([...this.botOps]);
        await flush();
      }
      if (settled === 0 && !hadOps) return;
    }
    // Hitting the bound means a bot kept the tick busy for the whole budget —
    // a runaway/abuse signal. Carry a stable `event` (like every other alertable
    // condition) so a log-metric alarm can fire; without it this was invisible.
    logger.warn(
      {
        event: LogEvent.BOT_DRAIN_EXHAUSTED,
        arenaId: this.arena.getId(),
        rounds: maxRounds,
      },
      'bot work drain exceeded MAX_DRAIN_ROUNDS'
    );
  };

  execute(appId: AppId): Promise<unknown> {
    return Promise.all(
      this.processes
        .filter((process) => process.getAppId() === appId)
        .map((process) =>
          Promise.all(process.bots.map((bot) => bot.execute(process)))
        )
    );
  }

  // Reload the app's code and re-fire its START handlers — the manual "reboot"
  // the editor offers. execute() no longer re-arms START on its own (so saves
  // don't disrupt a running bot), so set needsStarting here once the freshly
  // loaded handlers are registered.
  reboot(appId: AppId): Promise<unknown> {
    return this.execute(appId).then(() => {
      this.processes
        .filter((process) => process.getAppId() === appId)
        .forEach((process) =>
          process.bots.forEach((bot) => {
            bot.needsStarting = true;
          })
        );
    });
  }

  // Forward the simulation one clock tick, then run this tick's bot work to
  // completion. Physics is synchronous; drainBotWork awaits the (async) bot
  // handlers and command settlements so the next tick never starts until every bot
  // has run — the guarantee that makes the sim deterministic at any speed.
  private tick = async (): Promise<void> => {
    // New generation before anything moves: every getter value cached in the
    // previous tick is now stale (see stateGen).
    this.stateGen += 1;
    const budgetMs = tickBudgetMs();
    const marks = budgetMs > 0 ? this.markTickBudget() : null;
    Simulation.run(this);
    this.clock.time = this.clock.time + 1;

    // Sudden death just began — tell connected UIs (the log console renders a
    // lifecycle divider for it). Fires once per match: restart() resets the
    // clock, so the next match crosses the threshold again.
    if (this.clock.time === SUDDEN_DEATH_TIME) {
      this.emitter.emit('event', {
        type: 'arenaSuddenDeath',
        time: this.clock.time,
      });
    }

    // Health decays after sudden death time
    if (this.clock.time > SUDDEN_DEATH_TIME && this.clock.time % 50 === 0) {
      this.processes.forEach((process) => {
        process.bots
          .filter((bot) => bot.health > 0)
          .forEach((bot) => {
            bot.stats.damageTaken += Math.min(1, bot.health);
            bot.health = Math.max(0, bot.health - 1);
            // Decay is the arena killing everyone, not an opponent — so a bot
            // that is ground down to zero here dies unattributed. The filter
            // above means only living bots reach this, so a bot already shot
            // dead this tick keeps its attribution.
            bot.lastDamagedBy = null;
          });
      });
    }

    // Record eliminations and credit kills, once per bot. Runs after decay so it
    // sees each bot's final health and attribution for the tick.
    applyEliminations(this.processes, this.clock.time);

    // An app is alive while any one of its bots is — the same rule as
    // isMatchDecided and the match summary (util/matchSummary.ts). This used to
    // sum each app's health, but a dead bot's health isn't floored at 0
    // (overkill, the missed-shot penalty), so dead teammates could drag a squad
    // with a living bot to a total <= 0. The loop then stopped while the summary
    // still reported two apps alive: run_match returned decided:false, and every
    // resume ran one tick and stopped again (GitHub #422).
    const appsAlive = this.processes.filter((process) =>
      process.bots.some((bot) => bot.health > 0)
    ).length;

    this.emitter.emit('event', {
      type: 'tick',
      time: this.clock.time,
    });

    // Stop game if winning conditions are met
    if (appsAlive === 0) {
      logger.info({ arenaId: this.arena.getId() }, 'game over');
      this.emitter.emit('event', {
        type: 'arenaPaused',
      });
      this.running = false;
      // Start the GC's 30-minute clock now, so a finished match stays viewable
      // rather than being collected at once on the construction-time stamp.
      this.stoppedAt = new Date();
      // The one moment a sandbox match actually ends, so bank its totals now
      // rather than waiting for a restart or the idle GC.
      this.flushStats();
    }

    // Run the bots' reactions to this tick (handlers, timers, command
    // resumptions) to their next await-park before the next tick begins.
    await this.drainBotWork();

    if (marks) this.enforceTickBudget(marks, budgetMs);
  };

  // A sustained slow arena (EMA tick time over ARENA_SLOW_TICK_MS, default 1 s)
  // logs event=arena.slow at most once a minute, which the
  // robocodejs-arena-slow alarm counts (pending, GitHub #519): ~5 in 5
  // minutes means an arena has stayed slow that long. The per-tick budget faults
  // a slow APP; this catches slowness it doesn't (host contention, many apps).
  private maybeLogSlow = () => {
    const raw = Number(process.env.ARENA_SLOW_TICK_MS);
    const threshold = Number.isFinite(raw) && raw > 0 ? raw : 1000;
    if (this.avgTickMs <= threshold) return;
    const now = Date.now();
    if (now - this.slowLoggedAt < 60_000) return;
    this.slowLoggedAt = now;
    logger.warn(
      {
        event: LogEvent.ARENA_SLOW,
        arenaId: this.arena.getId(),
        avgTickMs: Math.round(this.avgTickMs),
        apps: this.processes.length,
      },
      'arena ticks are slow'
    );
  };

  // Snapshot each app's isolate wall time before the tick's bot work. An app
  // with a bot STARTing this tick is exempt for this tick: START is one-off
  // setup that may legitimately be heavy, and each handler is still bounded by
  // SANDBOX_TIMEOUT_MS.
  private markTickBudget = () =>
    this.processes.map((process) => {
      process.loadedSinceMark = false;
      return {
        process,
        before: process.wallTimeNs(),
        starting: process.bots.some(
          (bot) => bot.health > 0 && bot.codeLoaded && bot.needsStarting
        ),
      };
    });

  private enforceTickBudget = (
    marks: ReturnType<Environment['markTickBudget']>,
    budgetMs: number
  ) => {
    for (const { process, before, starting } of marks) {
      if (before === undefined || starting) continue;
      // A script load overlapped this tick in the same isolate; its time isn't
      // the app's tick work, so this tick can't be judged.
      if (process.loadsInFlight > 0 || process.loadedSinceMark) continue;
      const after = process.wallTimeNs();
      if (after === undefined) continue;
      const tickMs = Math.round(Number(after - before) / 1e6);
      if (tickMs <= budgetMs) continue;
      if (!process.bots.some((bot) => bot.health > 0 && !bot.appCrashed))
        continue;
      process.faultTickBudget(tickMs, budgetMs, this.arena.getId());
    }
  };

  // The self-scheduling tick loop. Replaces the fixed setInterval so the cadence
  // can vary with `speed`: after each tick it waits only the remaining time to hit
  // the target interval (0 when unbounded), yielding to the event loop every
  // iteration so SSE and other I/O still flow even at "as fast as possible".
  private runLoop = async (): Promise<void> => {
    this.looping = true;
    try {
      while (this.running) {
        const started = Date.now();
        await this.tick();
        const elapsed = Date.now() - started;
        // EMA (alpha 0.2) so a single slow tick doesn't dominate the gauge.
        this.avgTickMs =
          this.avgTickMs === 0 ? elapsed : this.avgTickMs * 0.8 + elapsed * 0.2;
        this.maybeLogSlow();
        if (!this.running) break;
        const target = this.tickMs();
        const delay = target > 0 ? Math.max(0, target - elapsed) : 0;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    } finally {
      this.looping = false;
    }
  };

  resume() {
    logger.info({ arenaId: this.arena.getId() }, 'resuming arena');

    this.emitter.emit('event', {
      type: 'arenaResumed',
    });
    this.running = true;
    this.idlePaused = false;

    // Guard against a second concurrent loop if resume() is called while one is
    // already draining a tick.
    if (!this.looping) this.runLoop();
  }

  pause() {
    this.emitter.emit('event', {
      type: 'arenaPaused',
    });
    this.running = false;
    // An explicit pause supersedes an idle one (idlePause re-sets it after).
    this.idlePaused = false;
    this.stoppedAt = new Date();
    // The loop only rejects a command's failure condition while ticking; settle
    // once here so bots awaiting a command see it cancelled (!isRunning) on pause
    // rather than hanging until the next resume.
    this.settlePendingCommands();
  }

  // Advance exactly one simulation tick while paused — the debug "step" control.
  // Refuses if the arena is running or a tick is still in flight (the loop owns
  // ticking then, and two overlapping ticks would corrupt state). `running` is
  // held true for just this one tick so a bot's awaited command isn't cancelled
  // by its own `!isRunning()` failure guard mid-step; the arena is left paused
  // afterward (no arenaResumed is emitted, so clients stay paused, and the tick
  // event advances their clock by one). Returns whether a tick actually ran.
  step = async (): Promise<boolean> => {
    if (this.running || this.looping) return false;
    this.looping = true;
    this.running = true;
    try {
      await this.tick();
    } finally {
      this.running = false;
      this.looping = false;
    }
    return true;
  };

  async restart(): Promise<void> {
    // Bots are about to be rebuilt and repositioned (see stateGen).
    this.stateGen += 1;
    this.emitter.emit('event', {
      type: 'arenaRestart',
    });

    // Stop the tick loop and let the in-flight tick fully drain before rebuilding
    // the bots. restart() disposes and reloads each bot's isolate asynchronously
    // (compiler.execute → script.run on the isolate thread pool), and every bot's
    // code loads at an independent time. If the loop kept ticking during that
    // reload it would advance clock.time while those loads resolve, so bots would
    // fire START one at a time on different, nonzero ticks instead of all together
    // at 0 — the reported inconsistency when restarting a *running* arena (a
    // restart on a paused arena froze the clock at 0 and looked fine, hence
    // "sometimes 0, sometimes not"). Freezing the clock here makes every restart
    // lay out and start identically. restart() leaves the arena paused; callers
    // resume() (see api/arena.ts, mcp restart_arena, util/runMatch).
    this.running = false;
    // Wait for the current tick's drainBotWork to finish so no tick mutates
    // clock.time after we reset it below. Bounded (like LadderService.waitForLoopExit)
    // so a wedged loop can't hang a restart; each tick is itself bounded by the
    // sandbox timeout.
    for (let i = 0; i < 250 && this.looping; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // Bank the finished match's stats before the rebuild below disposes every
    // Process and takes its bots (and their counters) with it. Must be after the
    // drain wait above, so a final in-flight tick is included, and it costs nothing
    // if game-over already flushed — that's the idempotence earning its keep.
    this.flushStats();

    // A new match begins now: reset the tick clock to 0. Otherwise it would run
    // monotonically across restarts, so a second match in an arena whose first
    // match passed the sudden-death tick (SUDDEN_DEATH_TIME) would start already
    // in permanent health decay. It also keeps match time (and the summary's
    // duration/elimination ticks) match-relative and bot-facing clock.getTime()
    // starting from 0.
    this.clock.time = 0;

    // The isolates are about to be disposed and rebuilt, so drop any commands or
    // in-flight operations bound to the old ones rather than settling them into a
    // released context. recentFaults (like recentLogs) deliberately survives the
    // restart: a fault from the match that just ended is exactly what a caller —
    // notably the MCP recent_faults tool after run_match — still needs to read,
    // and the bounded buffer handles growth. Note the tick clock resets below, so
    // a fault's `time` is relative to the match it occurred in.
    this.pendingCommands = [];
    this.botOps.clear();

    // Rewind the PRNG so each match's setup is drawn from a known stream position
    // rather than wherever the previous match happened to leave it — otherwise the
    // stream advances every restart and consecutive matches diverge even though
    // getSeed() is unchanged. A pinned seed rewinds to that exact seed so every
    // restart reproduces identically; an unpinned arena mints a fresh seed (and
    // emits it) so it keeps varying while staying reproducible after the fact.
    // (reboot_app also draws from this stream mid-match, so a truly reproducible
    // pinned run is restart-only.)
    if (this.seedPinned) {
      this.rng = mulberry32(this.seed);
    } else {
      this.setSeed(NaN);
    }

    // Compute a fair, symmetric spawn layout up front (util/placement.ts) so every
    // team gets an equivalent start — same distance to center, walls, and nearest
    // enemy — instead of the old uniform-random per-bot placement. Driven by the
    // seeded rng, so a fixed seed still reproduces the layout.
    const spawns = computeSpawns(
      this.processes.length,
      this.botCount,
      this.arena.getWidth(),
      this.arena.getHeight(),
      this.random
    );

    // Draw each bot's remaining seed-derived start state — turret and radar
    // starting angles, and the seed for its in-isolate Math.random — HERE,
    // synchronously, in a fixed (team, slot) order, BEFORE the async app fetches
    // below. Those fetches (appService.get) are real DB queries whose .then()
    // callbacks settle in completion order, not process order — so drawing these
    // there (the Bot/BotTurret/BotRadar constructors and compiler.init) handed
    // turret aim, radar sweep, and Math.random to whichever team's app row loaded
    // first, and a pinned seed only reproduced the match when that race fell the
    // same way. Pulling every seed-derived value out of the async region — as
    // computeSpawns already does for position and body heading — is what makes a
    // pinned seed reproduce the whole match. The Bot constructor still draws its
    // own random placement/angles as it builds, but those are all overwritten
    // below, and nothing downstream reads the PRNG again this restart, so their
    // (async-ordered) draws no longer affect any kept value.
    // The bot id is seed-derived rather than drawn from the shared PRNG stream:
    // it folds in the stable arena id so two arenas that share a pinned seed
    // still get distinct ids, and it does NOT consume the stream, so the
    // turret/radar/mathSeed draws below stay at the same stream positions. Bot
    // ids are ephemeral in-match handles (never persisted — the app id is the
    // DB key), so per-arena uniqueness is all they need. randomUUID() left this
    // last sandbox-observable value (bot.getId(), a scanned contact's id) varying
    // every restart even under a pinned seed.
    const arenaId = this.arena.getId();
    const starts = this.processes.map((_process, teamIndex) =>
      Array.from({ length: this.botCount }, (_unused, slot) => ({
        id: deterministicBotId(arenaId, this.seed, teamIndex, slot),
        turret: this.random() * 360,
        radar: this.random() * 360,
        mathSeed: Math.floor(this.random() * 0x100000000),
      }))
    );

    // Restart each process
    return Promise.all(
      this.processes.map((process, teamIndex) => {
        process.bots.forEach((bot) => {
          // Emit removed bot event
          this.emitter.emit('event', {
            type: 'arenaRemoveBot',
            id: bot.id,
            appId: process.getAppId(),
          });
        });

        process.dispose();

        // Restart each bot
        return appService.get(process.getAppId()).then((app) => {
          if (!app) return;

          this.emitter.emit('event', {
            type: 'arenaPlaceApp',
            id: process.getAppId(),
            name: app.getName(),
          });

          const botCount = this.botCount;
          return Promise.all(
            [...Array(botCount)].map((_unused, slot) => {
              const bot = new Bot(this, process);
              bot.needsStarting = true;

              // Overwrite the constructor's random placement with this bot's
              // fair, symmetric spawn. Falls back to the random placement if no
              // layout slot exists (defensive — e.g. an unusual team count).
              const spawn = spawns[teamIndex]?.[slot];
              if (spawn) {
                bot.x = spawn.x;
                bot.y = spawn.y;
                bot.orientation = spawn.orientation;
                bot.orientationTarget = spawn.orientation;
              }

              // Overwrite the constructor's async-ordered turret/radar angles
              // and its randomUUID id with the seed-derived values computed
              // synchronously above, so a pinned seed sets the same opening
              // aim/sweep AND the same observable ids on every restart. Assigning
              // id here (before init/execute and the placeBot emit below) is safe:
              // the constructor's random id was only used for its own placement
              // self-exclusion, which is thrown away with the random placement.
              const start = starts[teamIndex]?.[slot];
              if (start) {
                bot.id = start.id;
                bot.turret.orientation = start.turret;
                bot.turret.orientationTarget = start.turret;
                bot.turret.radar.orientation = start.radar;
                bot.turret.radar.orientationTarget = start.radar;
              }

              process.bots.push(bot);
              // Hand init this bot's precomputed Math.random seed (undefined
              // falls back to a fresh draw, for the non-restart spawn paths).
              compiler.init(this, process, bot, start?.mathSeed);
              return bot.execute(process).then(() => {
                // Emit new bot event
                this.emitter.emit('event', {
                  type: 'arenaPlaceBot',
                  id: bot.id,
                  appId: process.getAppId(),
                  bodyOrientation: bot.orientation,
                  bodyOrientationVelocity: bot.orientationVelocity,
                  turretOrientation: bot.turret.orientation,
                  turretOrientationVelocity: bot.turret.orientationVelocity,
                  radarOrientation: bot.turret.radar.orientation,
                  radarOrientationVelocity:
                    bot.turret.radar.orientationVelocity,
                  speed: bot.speed,
                  speedMax: BOT_MAX_SPEED,
                  x: bot.x,
                  y: bot.y,
                });
              });
            })
          );
        });
      })
    ).then(() => {
      return;
    });
  }

  addApp(app: App) {
    const process = new Process(app.getId());
    this.processes.push(process);

    // Announce the app itself before its bots. A live client won't have a
    // container for a newly enabled / added-by-reference app (disabled apps
    // aren't in the arena it loaded), and the arenaPlaceBot reducer drops bots
    // whose app is unknown — so without this the bots only appeared after a
    // restart re-broadcast the whole arena. The bootstrap replay and restart()
    // already emit this; addApp was the one path that skipped it.
    this.emitter.emit('event', {
      type: 'arenaPlaceApp',
      id: app.getId(),
      name: app.getName(),
    });

    for (let x = 0; x < this.botCount; x++) {
      this.spawnBot(process);
    }
  }

  // Place one new bot on a process's team mid-match: create it (the constructor
  // picks a clear random spot), wire the sandbox API, run the app's code in it,
  // and announce it to connected clients. Shared by addApp() and setBotCount();
  // restart() has its own placement path (fair symmetric spawn layout).
  private spawnBot(process: Process): Promise<unknown> {
    this.stateGen += 1;
    const bot = new Bot(this, process);
    process.bots.push(bot);

    compiler.init(this, process, bot);
    const executed = bot.execute(process);

    // Emit new bot event
    this.emitter.emit('event', {
      type: 'arenaPlaceBot',
      id: bot.id,
      appId: process.getAppId(),
      bodyOrientation: bot.orientation,
      bodyOrientationVelocity: bot.orientationVelocity,
      turretOrientation: bot.turret.orientation,
      turretOrientationVelocity: bot.turret.orientationVelocity,
      radarOrientation: bot.turret.radar.orientation,
      radarOrientationVelocity: bot.turret.radar.orientationVelocity,
      speed: bot.speed,
      speedMax: BOT_MAX_SPEED,
      x: bot.x,
      y: bot.y,
    });
    return executed;
  }

  removeApp(appId: AppId) {
    // Bank everything before the Process is spliced out and disposed below.
    // Flushing the whole arena (not just this app) is fine and simpler: the other
    // apps just settle their deltas early, which is harmless for a cumulative
    // counter and leaves their snapshots consistent.
    this.flushStats();

    // Emit removed app event
    this.emitter.emit('event', {
      type: 'arenaRemoveApp',
      id: appId,
    });

    const process = this.processes.find(
      (process) => process.getAppId() === appId
    );

    if (process) {
      const i = this.processes.findIndex(
        (process) => process.getAppId() === appId
      );
      this.processes.splice(i, 1);

      process.bots.forEach((bot) => {
        // Emit removed bot event
        this.emitter.emit('event', {
          type: 'arenaRemoveBot',
          id: bot.id,
          appId: appId,
        });
      });
    }
  }

  containsApp = (appId: AppId) =>
    this.processes.find((process) => process.getAppId() === appId);
}
