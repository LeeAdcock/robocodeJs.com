# Connect an AI to RobocodeJs (MCP)

RobocodeJs exposes a [Model Context Protocol](https://modelcontextprotocol.io) server so an AI assistant (Claude, or any MCP-capable client) can write, run, and watch your bots directly, the same things you can do in the editor, driven by a model.

RobocodeJs is a full **OAuth 2.1** authorization server, so connecting is the normal "add a connector, click Connect, sign in" flow. There's **no token to copy**. The server speaks MCP over **streamable HTTP** at:

```
https://robocodejs.com/api/mcp
```

When your client connects, it discovers the sign-in flow automatically and opens your browser to RobocodeJs. If you're not already signed in, you'll sign in with Google; then the connection is authorized and you're returned to your client. Because the connection only ever grants access to **your own** bots and arenas, there's no extra approval step beyond signing in.

### claude.ai / Claude Desktop (custom connector)

1. **Settings → Connectors → Add custom connector.**
2. Set the URL to `https://robocodejs.com/api/mcp` and save.
3. Click **Connect**. A RobocodeJs tab opens; sign in if prompted. You'll be returned automatically, and the tools appear.

### Claude Code (CLI)

```bash
claude mcp add --transport http robocodejs https://robocodejs.com/api/mcp
```

Then start Claude Code; on first use it opens your browser to authorize. After that, ask it to, for example, "list my RobocodeJs bots" or "open my arena status."

### VS Code (GitHub Copilot)

Install the **[RobocodeJs extension for VS Code](/vscode)** and sign in. It offers RobocodeJs to VS Code's AI chat automatically, so Copilot's agent mode gets these tools with no further setup.

### Other MCP clients

Any client that supports a **remote / streamable-HTTP MCP server with OAuth** will work: point it at `https://robocodejs.com/api/mcp` and complete the sign-in when prompted. Clients handle token storage and refresh for you.

# What the AI can do

Once connected, these tools are available (all scoped to your account, except the global `leaderboard`):

**Apps**

- `list_apps`: list your apps (each with its current source `version` and whether its source is `public`)
- `get_app_source`: read an app's source (yours, or any app its owner made public)
- `set_app_visibility`: make an app's source public or private. A public app's code can be read by anyone (the rankings link to it); only you can edit it
- `create_app`: create an app (optionally with a name and initial source)
- `set_app_source`: replace an app's source (live arenas pick it up). Returns a `version` — a content fingerprint (truncated SHA-256) of the source you saved
- `compile_app`: re-run an app's current saved source in your live arenas (does not change the source or re-fire `START`; use `set_app_source` / `reboot_app`)
- `check_app_source`: dry-run compile source (pass `source`, or `appId` for a saved app) and report any syntax/load error with its code (and a `hint` for common mistakes), without deploying it
- `format_app_source`: pretty-print bot code in the house style (pass `source`, or `appId` for a saved app); returns the formatted text without saving it
- `reboot_app`: reload an app and re-fire its `START` handler
- `delete_app`: remove an app from every arena and delete it

**Arenas**

- `list_arenas` / `create_arena` / `delete_arena` — `list_arenas` also flags your default arena (`isDefault`) and, like `create_arena` and every read tool below, returns a `watchUrl`
- `arena_status`: full snapshot (size, running state, clock, and every app's bots: position, orientation, health, bullets)
- `match_summary`: outcome view with leaderboard, winner, per-bot accuracy/damage/ survival, and elimination order (most useful once a match is decided)
- `match_status`: the cheap-to-poll companion. It returns just `decided`, the `winner`, and a coarse standings list (rank, bots alive, total health), with no per-bot stat blocks or per-bot positions. Use it to watch a running match ("is it decided yet / who's ahead?"), then reach for `match_summary` or `arena_status` for detail
- `add_app_to_arena` / `remove_app_from_arena` — `add_app_to_arena` returns the `version` of the source the arena loaded
- `pause_arena` / `resume_arena` / `restart_arena`
- `step_arena`: advance a paused arena by exactly one tick (or `count` ticks) to inspect state transitions frame by frame — pause first, then read `arena_status` / `match_status` between steps. A no-op (`stepped: false`) while the arena is running
- `set_arena_speed`: set the simulation speed to a multiplier (1 = the default ~10 ticks/second), or `0`/`"max"` to run unbounded. The simulation stays deterministic at any speed
- `set_arena_seed`: fix the arena's random seed so bot placement and starting orientations are reproducible; restart the arena after setting it to lay out an identical match
- `set_arena_bot_count`: set how many bots each app fields (1–5, default 5). Applied immediately — increasing spawns the shortfall for every app, decreasing removes each app's newest bots outright (no elimination recorded) — and to future restarts
- `run_match`: run one match to a decision (optional `seed`) and return the winner + leaderboard; a blocking convenience for the restart → resume → poll `match_summary` loop. Spawns are outcome-deciding, so for a trustworthy ranking call it across several `seed`s and aggregate the results yourself. The result includes a `debugHint` pointing at the log tools below — once a match is decided, use `recent_faults` / `recent_logs` to explain why a bot crashed or lost (the outcome views don't include per-bot logs)

**Observation**

- `recent_logs`: recent bot console output for an arena, with optional filters (`minLevel`, `appId`, `botIndex`, `contains`)
- `recent_faults`: recent bot crashes as structured records (error code, kind, message, failing line), richer than grepping the logs
- `platform_status`: the server's health and live gauges (deployed version, uptime, arena/isolate counts, memory), the same data as the public `/health` endpoint. Platform-wide, not scoped to your account
- `leaderboard`: the global bot ladder, the top-rated apps across all users by Elo (name, owner, rating, games, win rate). Public ranking data, the one tool that isn't scoped to your account

Arena tools take a required `arenaId` — arena state, logs, and faults are all arena-specific, so you name the arena deliberately. Use `list_arenas` to look up your arena ids (or `create_arena` to make one).

Every arena-scoped result carries a **`watchUrl`** — a public, sign-in-free spectator page (`/watch/<arenaId>`) that plays the live match in your browser, the same link the editor's "Share" button copies. It's how the AI can hand you a link to watch a match unfold rather than only describing it.

Every app also carries a **`version`** — a content fingerprint (a truncated SHA-256) of its source. `set_app_source` and `create_app` return the version they saved, `add_app_to_arena` returns the version the arena loaded, and each app in `list_apps`, `arena_status`, `match_summary`, and `match_status` reports its current version. Because the same value follows one source revision through every step, the AI can verify that an arena is running exactly the source it deployed — not an earlier draft — and can trace a match outcome back to a specific revision. Editing the source produces a new version; saving identical source keeps the same one.

**Resources**

The server also exposes read-only reference material the AI can pull in:

- `robocodejs://docs/{slug}`: the bot documentation pages
- `robocodejs://samples/{name}`: the sample bots
- `robocodejs://types/robocode.d.ts`: the bot API type definitions
- `robocodejs://reference/error-codes`: the `E0xx`/`W0xx` codes with descriptions, for interpreting `recent_logs` and `check_app_source` output

For clients that can't read MCP resources, the same material is available through two tools: `list_docs` (a catalog of `{ id, kind, title }` entries) and `read_doc` (fetch one entry by its id, e.g. `docs/dev` or `types/robocode.d.ts`).

# Troubleshooting

- **The browser didn't open / connection stalls**: start the connection again from your client; it re-initiates the sign-in. Make sure pop-ups aren't blocked.
- **"Please sign in" on the RobocodeJs authorize page**: you're not signed in in that browser. Complete the Google sign-in (top right) and the connection finishes automatically.
- **The AI can't see an app or arena**: tools only ever see _your_ account's resources; make sure you authorized with the account that owns them.
- **Disconnecting**: remove the connector in your client. To revoke server-side, the connection's tokens expire on their own; reconnecting always re-authorizes.
