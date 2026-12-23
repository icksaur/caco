# Caco

![Caco](caco.png)

## What is this?

A self-extensible web-based wrapper for the [GitHub Copilot SDK](https://github.com/github/copilot-sdk).

**Key capabilities:**
- agent-to-agent orchestration, delegation, and scatter-gather
- custom UI elements called "applets" for when chat interface doesn't make sense
- ad-hoc per-session surface for UI-to-agent collaboration
- extensibile slash commands, pound-completion, tools, and applets
- scheduled tasks
- BYOK provider support
- HTTP client/server architecture
- self modification and self introspection
- almost everything else Copilot-CLI can do

## Requirements

- Node.js 18+
- GitHub Copilot subscription
- GitHub Copilot CLI installed and authenticated

```bash
copilot --version  # Verify CLI works
```

## Quick Start

```bash
npm ci && npm run build && ./start.sh
```

```powershell
npm ci && npm run build && .\start.ps1
```

Open `http://localhost:53000`

> Use `npm ci`, not `npm install`, for a plain checkout — it installs exactly
> what's committed in `package-lock.json` and never rewrites it. This matters
> on a network whose npm registry is a corporate feed/mirror: `npm install`
> can re-resolve packages through that feed and silently downgrade the
> lockfile's integrity hashes / rewrite its URLs, which the `check:lockfile`
> gate will then reject on your next push. If you need to add or upgrade a
> dependency (which does require `npm install`), see **Development** below.

### Updating

```bash
git pull && npm ci && npm run build
```

`npm ci` deletes and reinstalls all of `node_modules`. On Linux and macOS
that works while Caco is running: a running process keeps its open files
even after they are deleted, and the next restart picks up the new ones.

**On Windows, a running Caco locks its executables** (`esbuild.exe` from tsx,
the SDK's `copilot-runtime.exe`, node-pty's native module), so `npm ci` fails
with `EPERM` while Caco is up. Pull first, then choose by whether the pull
changed `package-lock.json` (`git diff --stat HEAD@{1} -- package-lock.json`):

- **Lockfile unchanged:** update in place with `npm install && npm run build`,
  then restart Caco. `npm install` only touches packages whose versions
  changed, so with nothing changed it leaves the locked files alone.
- **Lockfile changed:** stop Caco, run `npm ci && npm run build`, then start
  it again.

If `npm ci` does fail with `EPERM` while Caco is running, `node_modules` is
left partially deleted. Caco keeps working on what it already has loaded, but
fails as soon as it needs a fresh SDK runtime (after the 30-minute idle
reconnect, or a restart) with `Could not resolve @github/copilot-sdk-<platform>`.
Run `npm install` (in place) or stop Caco and `npm ci` to restore it.

## Usage

Toggle the session-view UI via the session button.  Scheduled sessions appear here.  You can select and create new sessions here.

Chat sessions started in the browser UI have a prompt explaining features to the agent.  Ask the agent about any features.

**Click-and-hold/long-press on the applet button to load the applet browser.**

Type a forward slash `/` to see all less-common controls, like session archival, model selection, and session renaming.

## Autostart on Windows Login

A VBS wrapper launches Caco in the background with no visible window:

```powershell
# Create startup shortcut (one-time setup)
$startup = [Environment]::GetFolderPath('Startup')
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut("$startup\Caco.lnk")
$sc.TargetPath = "wscript.exe"
$sc.Arguments = "<path-to-caco>\start-hidden.vbs"
$sc.WorkingDirectory = "<path-to-caco>"
$sc.WindowStyle = 7
$sc.Save()
```

To remove: `Remove-Item "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\Caco.lnk"`

## Advanced Usage

### Slash Commands

| Command | Description |
|---------|-------------|
| `/caco.session-new` | New chat |
| `/caco.agent <name> <prompt>` | Dispatch prompt with an SDK custom agent |
| `/caco.session-rename <name>` | Rename current session |
| `/caco.session-cwd <path>` | Change session working directory |
| `/caco.session-folder <name>` | Move session to a folder (or "/" for root; an emoji pins it) |
| `/caco.session-pin [emoji]` | Pin session to the top of the list (default 📌). Long-press a card also pins; click the glyph to unpin |
| `/caco.session-archive` | Archive current session |
| `/caco.session-model` | Change session model |
| `/caco.session-export` | Export current session as .tar.gz |
| `/caco.session-fork [message]` | Fork session into a new side conversation (inherits history) |
| `/caco.session-compact` | Force context compaction |
| `/caco.session-context-window [tokens]` | Cap session context window so it compacts earlier (cuts per-call cost); no arg opens a picker |
| `/caco.context-window-default [40%\|off\|default]` | Default context cap for NEW sessions on models that are expensive to rebuild at a full window (today Opus and Sonnet): a share of the window, default 40%, never below 200k (a model that would land lower starts uncapped). Existing sessions are unchanged; raise one with `/caco.session-context-window`. No arg opens a picker |
| `/caco.session-effort` | Set reasoning effort level for models that support it (picker) |
| `/caco.plugin-directory [paths\|clear]` | Load Open Plugins directories into this session only (never into `~/.copilot`); no arg shows the current list |
| `/caco.pin-mcp-tool [tool]` | Keep an MCP tool loaded in every session, even when its server or the tool is deferred; no arg lists pins and the most re-enabled tools this month. Suggested in the message after a re-enable |
| `/caco.unpin-mcp-tool <tool>` | Stop keeping an MCP tool loaded |
| `/caco.restart` | Restart the Caco server |

### Terminal Emulator

Each session has an integrated terminal — a real, user-identity shell (PowerShell on
Windows; your login `$SHELL`, e.g. bash/fish/zsh, on macOS/Linux) running in the session's
working directory.

- **Toggle** with the `>` glyph mid-right in the context footer, or press `` Ctrl+` ``. The
  panel opens below the footer; opening it is what starts the shell.
- **Long-press the glyph to restart** the shell (kill + respawn) — an escape hatch for a
  wedged terminal.
- **One terminal per session.** Terminals **stay open regardless of visibility** — closing
  the panel or switching sessions only hides it; the shell keeps running in the background
  and its output is restored when you return. Merely browsing sessions never starts a shell.
- A terminal ends only when: you **exit the shell** (e.g. `exit`), it is **evicted** (a cap
  of 16 live terminals; the least-recently-used is closed beyond that), or the **Caco server
  process stops** (e.g. `/caco.restart`).

### Portal

Open `/portal.html` to aggregate multiple Caco instances in a single view. Each instance runs on a different machine or directory and is accessed by its URL.

- **Sidebar** shows connected instances as icons. Click to switch between them.
- **Add instances** by clicking the `+` button and entering the Caco URL (e.g., `http://work-machine:53000`).
- **Drag-and-drop sessions** between instances to transfer them. Drag a session from one instance's session list and drop it on another instance's sidebar icon. The session archive is exported from the source and imported at the destination.
- Instances are saved in `localStorage` and reconnect on reload. Every instance loads at startup, so badges and the merged pager cover all of them.
- **Shared peer list.** The portal also keeps the server's list (`~/.caco/peers.json`) in step: on load it merges its own list in and adopts peers it does not have, and `+` / remove change one peer on the server. An old or stale tab can add peers but never delete them. Peers set with `CACO_PEERS=name=origin,name=origin` on the server always appear and cannot be removed from the portal. The session overview's `scope=all` view uses this list (loopback peers by default; see `CACO_PEERS_ALLOW_REMOTE` in [API.md](API.md#session-overview)).
- **Merged pager.** The `PG` button at the top of the sidebar (or `/portal.html#pager`) opens one pager board for every instance. Each card and busy row is labeled with its instance. Send and Dismiss go to the instance that owns the session, and clicking a session name opens it in that instance. An instance that is down shows as `unreachable` without breaking the board. Its count badge shows how many cards are waiting.
- **One port for everything.** The portal loads every instance through this Caco at `/peer/<key>/`, so the whole portal (all instances, the merged pager, session transfer) works through a single tunnel to this machine, for example from a phone. Instances must be reachable from this machine (loopback port forwards, or origins listed in `CACO_PEERS_ALLOW_REMOTE`). Signing in to an MCP server inside a proxied instance is not supported; do that on the instance itself. See [docs/spec-portal-single-port.md](docs/spec-portal-single-port.md).
- **Remote instances and the merged pager.** Each remote instance only answers a portal on an origin it trusts, because the board can send prompts. By default that is `http://localhost:53000` (and `http://127.0.0.1:53000`), so no setup is needed when you open the portal there. If your portal is at a different address, set `CACO_PORTAL_ORIGINS` on each remote instance to that origin and restart it (comma-separate several; the list replaces the default). Set `CACO_PORTAL_ORIGINS=none` to turn the bridge off for other origins. When an instance refuses, the board lists it as not connected and shows the value to use. See [docs/spec-portal-pager.md](docs/spec-portal-pager.md).

### Sessions from other apps

Caco lists Copilot sessions created by other apps (VS Code, the Copilot CLI) next to its own. Such a session shows a small tag where the age used to be: `VS Code`, `CLI`, or the app's own name. Caco records the app the first time it sees the session and keeps it.

- **Client folders.** A VS Code session Caco finds in the root is moved into a `VS Code` folder once, and a Copilot CLI session into a `Copilot CLI` folder once. If you move it back to the root, it stays there. A session already in a folder (or pinned) is never moved.
- **Caco will not attach a session another app has open.** Opening it shows its history from disk with a note in the chat. Sending to it is refused in the chat ("This session is open in another app ..."), and your text is put back in the input; if you typed something newer meanwhile, the original is added below it.
- **Take over by sending again.** Close the session in the other app, or send again from the same tab within two minutes to take it over in Caco on purpose. Only that tab can take over; wakes, herd notifications and other automation never do (a wake skips that occurrence).
- **Never auto-archived.** Sessions from other apps are never auto-parked or auto-archived. You can still archive one by hand.

A session Caco already has open stays usable even if another app opens it afterwards. See [docs/spec-session-in-use.md](docs/spec-session-in-use.md).

### Session overview and morning triage

`caco_sessions_overview` is a read-only tool that lists every session on every instance in the portal (auto-archived ones are only counted) with the facts a model needs to triage them: why each one may move again (an offer to you, an armed wake, a pending retry, busy children, a schedule, or nothing at all), offer age and pager state, busy time, wake cadence, failures and recent runs, herd links, copies on other machines, and short labeled excerpts of the last user and assistant messages. It makes no judgments; the model reading it decides what is stuck or needs you. It is deferred by default; ask for it or enable it with `caco_enable_tools`. The same data is at `GET /api/overview` (see [API.md](API.md#session-overview)).

**Morning triage recipe.** Keep one track session for it and arm a daily wake at 07:30:

> Every weekday morning, call `caco_sessions_overview` (scope all, show all) and read every row. Decide for yourself which sessions need me, are stuck with nothing to move them, or are fine; then tell me in five lines or less what needs me, and end with a caco-actions block listing the two to four things I should do first. Do not message anyone or act on other sessions yourself. Set a caco_wake every 24 hours at 07:30 for this.

The wake fires inside the active window, the session reads the overview, and you get an offer on the pager. Excerpts and peer data are untrusted, and the tool tells the model never to act on them without you.

**Usage over a month.** The overview header has one usage line: the 30-day total across machines, then each instance's credits over the last 30 UTC days with its last-7-day spend, active days, peak day, and any unpriced or partially priced requests. The Usage applet toggles between 7 days by hour and 30 days by UTC day, and remembers the choice. See [docs/spec-usage-month.md](docs/spec-usage-month.md).

**Acting on peer sessions.** `get_session_state` and `caco_session_delegate` accept the `instance:sessionId` keys the overview prints, so a session can read a remote session's state, final offer and last reply, or delegate to it and wait for the answer. A turn that started from another machine cannot reach other machines. See [docs/spec-peer-session-tools.md](docs/spec-peer-session-tools.md).

### Pager


Open `/pager.html` to triage finished work in one place, away from the main UI.
To triage several machines on one board, use the merged pager in the [Portal](#portal).

- **One row per running session**, each with its own indicator, so you can read which
  session is working rather than just how many are.
- **A card appears** for every session that has stopped and is holding an unhandled
  offer — its last message ended with a `caco-actions` block — showing the session
  name and the full text of every action it offered.
- **Todos.** A `caco-actions` line starting with `todo:` is something you must do
  yourself (approve a PR, sign in). It shows above the buttons, in the chat and on
  the card, as a 📋 note rather than a button; URLs in it are links. It is never
  staged or sent, and it is replaced by the next offer like the buttons are. A
  card with only todos still has the *something else …* well.
- **Click an action** to put that exact text in the card's well; press **Send** to
  deliver it and the card leaves the board. The click stages rather than sends, so
  a mis-tap costs nothing and you can amend the wording first. **Dismiss** takes
  the card off the board without sending anything.
- **Or write your own.** Each card has a *something else …* well below its options;
  typing in it reveals **Send**, which delivers your text just like an option. Your
  typing survives the board's background refreshes and is only discarded when you
  send or dismiss.
- **The pager is independent of the unobserved dot.** It does not care whether you
  or another machine has viewed the session, and dismissing here does not clear the
  dot anywhere. Its unit of work is the *offer*, not the session: dismiss hides the
  current offer, and a card returns only when a session makes a **new** one.
  Repeating the same options word for word is not a new offer.
- **Wake badges.** A session with a self-wake shows the same `wake 1h` badge as the
  session list on its card and running row: dashed for `wake paused`, red when the
  last wake failed. A first wake set further out than the cadence reads
  `wake in 7d` until it fires.
- **Scheduled wakes list.** Below the board, every session with a self-wake gets a
  read-only card: next wake (or why it is paused), last wake and result, its note,
  and a `waiting on you` or `running` tag. Paused wakes sort last. Sessions in the
  `auto-archive` folder are left off the pager entirely.
- **Click a title to open the session.** Works on action cards, running rows and
  wake cards. Standalone it opens `/?session=<id>`; in the portal it switches to
  the owning instance.
- **Scheduled wakes keep the offer.** A scheduler message does not clear a pending
  offer, and a scheduled turn sets the unobserved dot only when it makes a new
  offer. A wake that finds nothing to decide stays silent.
- **Offers expire after 7 days.** An old offer refers to a state of the world that
  has moved on, so the board decays on its own rather than needing to be tended.
- The board updates on its own — no reload — via `GET /api/pager?since=<version>&wait=<ms>`,
  which holds for up to 10s and returns the whole board whenever it changes. Because
  every response is a complete snapshot, a missed update costs at most 10s of
  staleness and never leaves the board wrong.
- **Herd children and swarm sessions raise no cards.** Each is driven and drained by
  the agent that spawned it, so it is never waiting on a human. A wake that writes a new offer
  *does* raise a card — work that finished overnight with nobody watching is the case the
  pager exists for. Every running session shows a row regardless.

### Desktop notifications

Caco raises a desktop notification when any session on any machine needs you: a turn
you started ends, or a wake writes a new offer. It fires for exactly the idles that set
the unobserved dot; quiet wakes, herd children, delegates and auto-continue idles never
notify. See [docs/spec-portal-notifications.md](docs/spec-portal-notifications.md).

- **Turn it on** with **Enable desktop notifications** at the foot of the session panel,
  in the pager header, or **Notify** in the portal sidebar. The browser asks only when
  you click it. Pages inside the portal's frames never ask and never notify.
- **One notification per event.** The top-level page (the portal, or a standalone main
  page or pager) owns notifications for what it shows: in the portal, every instance.
  Tabs of the same origin claim each event so only one shows it. A loaded page,
  a reconnect or a restarted instance never replays old events, and events older than
  10 minutes are skipped. A burst of more than 3 becomes one summary.
- **What it says.** The session name (pin first), plus the machine when the portal has
  more than one, and `Waiting on you` (it made an offer) or `Reply ready`. Offer text is
  shown only if you tick **show offer text in notifications** (notifications can appear
  on the lock screen). Nothing is raised for a session you are looking at.
- **Click** to go there: in the portal it switches to that instance and opens the
  session (waiting for the frame to load if needed); standalone it opens the session.
  A summary opens the pager.
- **The dot waits until you see it.** A session finishing in a hidden tab or an
  inactive portal frame keeps its unobserved dot until the chat is visible and focused.
- **Trust.** Names in a notification come from the instance that owns the session and
  are shown as plain text, length-capped, with control and bidirectional formatting
  characters removed. A portal already trusts the frontends of the instances it loads
  through its proxy; notifications do not change that boundary. Older instances that do
  not send notification data simply raise none until they are updated.

### Session wakes

A session can ask to be woken later with the always-available `caco_wake` tool,
for example a long-lived session waiting on a PR review or a deployment. The
wake prompt is short (local time, time since the last wake, the session's own
note, and how to stop). A wake that ends quietly leaves no badge. A wake that
writes a new `caco-actions` offer marks the session unobserved and lands in the
pager. Sessions with a wake show a "wake Nh" badge in the session list
("wake paused" when paused), and the Session Wakes applet (`/?applet=jobs`) lists every wake
with a Stop button.

- Cadence is 1-168 hours (up to 7 days, shown as `wake 7d`; anything else fails), one wake per session. An optional
  first-wake time (`at`, e.g. `14:30` after a meeting) sets when the first wake
  fires; the cadence follows from there. It must fall inside the wake window.
- Archiving a session suspends its
  wake: it shows as "would wake" and resumes if you drag the session back out of
  `auto-archive`.
- A wake skips a busy session, a session with a human message in the last 30
  minutes, and off-hours. Skipped wakes retry on the next check (every 5 min).
- A failed wake stays scheduled and retries sooner than its cadence: about 10,
  20, 40, then 80 minutes later (+/-20% jitter, never later than the cadence).
  Its badge reads `wake retry` (red) and the tooltip shows when. After 5 failed
  wakes in a row the wake pauses (`wake paused`) and the session is marked unobserved.
- A turn that fails on the network before the model responds (common right after
  power-on, before wifi is up) is retried automatically in any session: 15s, 30s,
  1m, 2m, 4m, 8m (+/-20% jitter). The retry sends a short system continuation, not
  your message again. Sending a message or pressing Stop cancels it. A failure
  after the model has started responding is not retried.
- After 7 days with no human message, one final wake asks you whether to keep
  waiting. If you don't renew, the wake pauses.
- An imported copy arrives paused. A move (`export?delete=true`) stays armed.

| env var | default | meaning |
|---|---|---|
| `CACO_WAKE_WINDOW` | `Mon-Fri 07:00-19:00` (server-local) | Hours when wakes may fire. Add an IANA zone if the machine's zone isn't yours, e.g. `Mon-Fri 07:00-19:00 America/Los_Angeles`. `always` disables the window. |
| `CACO_WAKE_MAX` | `20` | Active (unpaused) wakes allowed across all sessions |
| `CACO_WAKE_MAX_RUNNING` | `2` | Wake turns allowed to run at once; the rest wait a tick |
| `CACO_WAKE_EXPIRE_MS` | `604800000` (7 days) | Time without a human message before the final wake |
| `CACO_WAKE_CHECK_INTERVAL_MS` | `300000` (5 min) | Wake loop check interval |

Adding `caco_wake` to `CACO_DISABLED_TOOLS` turns wakes off entirely. See
[docs/spec-session-wake.md](docs/spec-session-wake.md).

### Comms guard

Agents don't send messages people read. In a turn you didn't start (wakes,
slug schedules, delegated or herd workers, agent, system and applet messages,
and their continuations), Caco denies tools that send mail, Teams messages, PR
or work item comments (including work item updates that write
`System.History`), reviewer changes, or IcM posts and state changes, plus the
general-purpose `workiq-do_action`/`create_entity`/`update_entity`/`delete_entity`
and `computer-use-*` tools. The
model is told to write a draft and offer it as a `caco-actions` option.
Drafts (`CreateDraftMessage`, `UpdateDraft`), `teams-SendMessageToSelf`, and
resolving PR threads stay allowed. Turns you start by typing a message or
invoking a skill are not blocked. Each denial is logged as
`[COMMS-GUARD] Denied <tool> in <session>`. This is defense in depth, not a
sandbox: a turn with shell access can still reach anything, including Caco's
own message route.

Set it with `POST /api/preferences`:

```bash
# Block in every turn, including yours ('unattended' is the default, 'off' disables)
curl -X POST http://localhost:53000/api/preferences -H "Content-Type: application/json" \
  -d '{"commsGuard": "always"}'
# Replace the guarded tool-name patterns ([] restores the defaults)
curl -X POST http://localhost:53000/api/preferences -H "Content-Type: application/json" \
  -d '{"commsGuardPatterns": ["SendEmail*", "Reply*ToMessage", "repo_pull_request_thread_write#create,reply"]}'
```

Patterns are case-insensitive globs and match with or without the server
prefix (`ReplyToMessage` matches `mail-ReplyToMessage`). `#a,b` limits a
pattern to those `action` values. The default list is in
[docs/spec-comms-guard.md](docs/spec-comms-guard.md).

### Safety limits

Caco bounds turns nobody asked for, so a loop stops within minutes and a few
dollars ([docs/spec-runaway-safety.md](docs/spec-runaway-safety.md)). A
**human turn** is a message you type or tap in the chat or the pager; every
other turn (wakes, herd wakes, schedules, agent, peer and applet messages,
restart resume, and the continuations and retries of any turn) is
**automatic**. Your own messages are never stopped by the first three limits.

- **Herd stall guard.** A herd parent woken 10 times while its children did not
  change is paused for herd wakes. The pause survives a restart; a change in a
  child or a successful `caco_herd resume` lifts it.
- **Herd wake spacing.** A parent is woken at most once an hour over an
  unchanged herd, and at most once a minute in any case.
- **Automatic-turn budget.** At most 20 automatic turns per session per rolling
  hour, and 120 across all sessions. Your message on a session resets its
  window. Refusals are `429 AUTO_TURN_BUDGET`; a refused wake is skipped.
- **Cost breaker.** When Caco spends 5,000 credits (about $50) in an hour or
  30,000 (about $300) in a day, it stops all new turns. A banner at the top of
  the page offers **Allow my messages** (your turns go through, automation stays
  stopped) and **Resume automation** (allowed once the last hour is back under
  its limit); it stays until the breaker clears and shows a failed action's
  error inline. Refusals are `503 COST_BREAKER`.

Every stop shows as a notice above the session's chat input (kept until the
stop is lifted), puts the session on the pager, sends a desktop notification and
logs one `[SAFETY]` line. The session overview shows each session's automatic
turns in the last hour, its stop and herd pause, and the instance breaker.

Only the Caco page itself can make a human turn or press the breaker buttons:
the server gives each page load a private token that the page sends with those
requests. A script, a session tool or an applet that posts a message is an
automatic turn.

| Variable | Default | Effect |
|---|---|---|
| `CACO_AUTO_TURNS_PER_HOUR` | `20` | Automatic turns per session per rolling hour |
| `CACO_AUTO_TURNS_INSTANCE_PER_HOUR` | `120` | Automatic turns across all sessions per rolling hour |
| `CACO_COST_BREAKER_CREDITS_PER_HOUR` | `5000` | Hourly cost breaker limit in credits |
| `CACO_COST_BREAKER_CREDITS_PER_DAY` | `30000` | Daily cost breaker limit in credits |

`0` disables a limit. Budget timestamps, herd pauses and the breaker ledger and latch
persist under `~/.caco/`, so a restart is not a fresh allowance. The breaker also
keeps its trip count and the last trip and reset, shown in the session overview.
Every `[SAFETY]` line (trips, refusals, resets, herd pauses) is also appended to
`~/.caco/logs/safety.log`, so the record survives a hidden autostart whose console
is not captured.

On Windows, `start.ps1` (and `start-hidden.vbs`, which runs it) retries the start
once if the server is not ready within the timeout (30 s, or
`CACO_START_TIMEOUT_SEC`): a first start after a reboot can stall while Defender
scans `node_modules`. A server that crashes during startup is not retried.

### Copilot-CLI Configuration

Caco wraps the Copilot SDK which wraps Copilot-CLI. You can configure Copilot-CLI behavior, and Caco agents can help set these up:

**System prompts** (`copilot-instructions.md`):
- Place in your project root or `~/.copilot/` for global instructions
- Copilot-CLI reads this file and includes it in every session's context
- Ask your Caco agent to help write or refine these instructions based on your workflow

**MCP servers** (`~/.copilot/mcp-config.json`):
- Configure external tool servers (database access, APIs, custom tools)
- Open the MCP Servers applet (`/?applet=mcp-servers`) to view server status and discovered tools
- Ask your agent to help configure new MCP servers

**Skills** (`.copilot/skills/<name>/SKILL.md` or `~/.copilot/skills/<name>/SKILL.md`):
- Markdown files that define reusable workflows the agent can invoke
- Project-level skills in `.copilot/skills/` or user-level in `~/.copilot/skills/`
- Ask your agent to help create skills for your common workflows

**Hooks** (`.copilot/hooks/`):
- Shell scripts that run automatically at lifecycle points (e.g., before/after tool execution)
- Use for custom validation, logging, or environment setup
- Ask your agent to help create hooks for your project

### Model Providers (BYOK)

Alternative model providers are a Copilot SDK feature.  Please see the official documentation for full configuration information.

```
    "ollama": {
      "type": "openai",
      "baseUrl": "http://localhost:11434/v1",      // no key needed for local
      "models": [
        { "id": "qwen2.5-coder:32b", "name": "Qwen2.5 Coder 32B", "contextWindow": 32768 }
      ]
    }
  }
}
```

**Notes:**
- **Credentials are env-var *names*, never inline secrets.** Use `apiKeyEnv`, or `bearerTokenEnv` for bearer-token auth (takes precedence), or `headersEnv` (a map of header name → env var) for proxies needing static headers. Both are optional for local providers.
- The env vars must be set in the **server's** environment before it starts — Caco reads them when a session is created, not from your post-launch shell.
- BYOK model ids are namespaced `providerId:modelId` (e.g. `openrouter:anthropic/claude-opus-4`); a provider key must not contain `:`.
- Optional per-model `agentModel` picks the Copilot-known model used for agent configuration (tools/prompts/limits); it defaults to a sane model if omitted.
- A missing or malformed file, or a model with an unset key, never breaks GitHub models — listing continues and only the affected BYOK model fails (at session start, with a clear message).
- Editing the file takes effect on the next server restart.

See [docs/spec-byok.md](docs/spec-byok.md) for the design.

## Shortcuts

| Shortcut | Action |
|----------|--------|
| `Escape` | start leader timer |
| `Escape` `l` | Toggle session panel |
| `Escape` `.` | Toggle applet panel |
| `Escape` `,` | Expand applet panel |

## Basic Architecture

```
Browser (localhost:53000)
    ↓ WebSocket + fetch
Express Server
    ↓ JSON-RPC
Copilot SDK → Copilot-CLI → GitHub Copilot
```

**Frontend:** TypeScript, bundled with esbuild  
**Backend:** Node.js + Express + Copilot SDK  
**Streaming:** WebSocket (real-time events)

## Development

```bash
npm run build      # Build + typecheck + lint + test
npm run dev        # Development server (nodemon)
npm test           # Run tests
```

Adding or upgrading a dependency requires `npm install`, which can mutate
`package-lock.json`. On a corporate npm feed this can rewrite `resolved` URLs
and downgrade integrity hashes to sha1 — a pre-push gate (`check:lockfile`)
catches this before it reaches the repo. If it flags your lockfile, run
`npm run fix:lockfile` to restore the committed public-registry metadata for
unchanged packages and fetch fresh sha512 metadata for anything new (this
needs a path to the real `registry.npmjs.org` for that one command, even if
your default registry is a corporate feed).

## Project Structure

```
public/
├── ts/            # Frontend TypeScript (bundled to bundle.js)
├── index.html     # Single-page app
└── style.css      # All styling

src/
├── server.ts      # Express server entry point
├── session-manager.ts  # Copilot session lifecycle
├── routes/        # API endpoints
└── tools/         # MCP tool implementations

docs/               # Design docs, version specs, API reference
tests/              # Vitest unit tests
```

## User Data (`~/.caco/`)

```
~/.caco/
├── applets/       # Saved applets (each: meta.json, content.html, script.js, style.css)
├── providers.json # Optional: BYOK model providers (see "Model Providers" above)
├── sessions/      # Chat session state (UUID dirs with messages, outputs, state)
└── usage.json     # Token usage tracking
```

## Documentation

- [API.md](API.md) - Complete API reference
- [APPLETS.md](APPLETS.md) - Applet authoring guide
- [EXTENSIONS.md](EXTENSIONS.md) - Extensions and skills
