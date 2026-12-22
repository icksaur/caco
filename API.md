# API Reference

Complete catalog of all APIs in Caco. All endpoints are prefixed with `/api/`.

## Sessions & Messages

All session endpoints accept `X-Client-ID` header for multi-client isolation.

- `GET /api/session` - Get session info (accepts `?sessionId=`)
- `GET /api/sessions` - List all sessions with available models
- `GET /api/sessions/search` - Search message text across sessions
- `POST /api/sessions` - Create new session
- `POST /api/sessions/:id/resume` - Resume an existing session
- `POST /api/sessions/:id/rotate` - Front-truncate history to speed up cold resume
- `POST /api/sessions/:id/fork` - Fork session into a new side conversation
- `POST /api/sessions/:id/observe` - Mark session as observed
- `GET /api/sessions/:id/agents` - List SDK custom agents visible to `/agent`
- `POST /api/sessions/:id/agent-select` - Select an SDK custom agent for the session
- `GET /api/sessions/:id/skills` - List SDK skill commands visible as `/skill-name`
- `POST /api/sessions/:id/skill-invoke` - Invoke an SDK skill command as an agent turn
- `PATCH /api/sessions/:id` - Update session metadata (name, env hint, context)
- `PATCH /api/sessions/:id/applet` - Update active applet params and panel visibility
- `DELETE /api/sessions/:id` - Delete a session
- `POST /api/sessions/:id/stage-archive` - Stage a session for archival (soft; reaper archives it later)
- `GET /api/sessions/:id/state` - Get session state (for agent-to-agent polling, local and from peers)
- `GET /api/sessions/:id/throughput` - Get session token throughput (input/output tokens + 429 count)
- `POST /api/sessions/:id/messages` - Send message to session
- `POST /api/sessions/:id/cancel` - Cancel current streaming
- `GET /api/sessions/:id/export` - Export session as .tar.gz archive
- `POST /api/sessions/import` - Import session from .tar.gz archive
- `GET /api/peers` - List known Caco peers: stored portal peers plus `CACO_PEERS` config peers. Each entry has `url`, `hostname` (legacy), `name`, `origin` (`scheme://host:port`), `addedBy` (`portal` | `config`), `rev`, `id` if known, and `proxyPath` (`/peer/<key>/`) when this instance can proxy the peer (spec-portal-single-port)
- `POST /api/peers` - Legacy whole-list write from older portals. **Merge only**: adds new peers and renames, never deletes. Returns `{ok, count, added, updated}`
- `POST /api/peers/add` - `{url, name?}`: add or rename one peer. `url` must be an http(s) origin with no credentials, path, query or fragment; this instance itself is refused (400)
- `POST /api/peers/remove` - `{url}`: remove one peer (404 if unknown). A `CACO_PEERS` config peer cannot be removed (403)
- `ANY /peer/<key>/...` - Hub proxy: serves a peer (loopback, or listed in `CACO_PEERS_ALLOW_REMOTE`) under this instance's origin, including its WebSocket. Only this instance's own browser tab may use it (same-origin check, else 403); unknown or unproxyable peers get 404, a request already carrying `X-Caco-Base-Path` 400, and a peer that is down 502. Host and Origin are rewritten to the peer, and cookies, `Authorization` and `X-Forwarded-*` are dropped (docs/spec-portal-single-port.md)

**GET /api/session** query params:
- `sessionId` - Optional session ID (defaults to active session)

Returns:
```json
{
  "sessionId": "uuid | null",
  "cwd": "/path/to/workspace",
  "isActive": true,
  "hasMessages": true
}
```

**GET /api/sessions** - List all sessions

Returns:
```json
{
  "activeSessionId": "uuid | null",
  "currentCwd": "/path/to/cwd",
  "unobservedCount": 2,
  "sessions": [
    {
      "sessionId": "uuid",
      "cwd": "/path",
      "model": "claude-sonnet-4.5",
      "name": "Custom Name",
      "summary": "SDK-generated summary",
      "updatedAt": "2026-01-27T12:00:00.000Z",
      "isBusy": false,
      "isUnobserved": true,
      "currentIntent": "Reading file...",
      "wake": { "everyHours": 4, "nextWakeAt": "2026-11-09T20:00:00.000Z", "pausedReason": "expired" },
      "folder": "work",
      "originClient": "vscode-agent-host"
    }
  ],
  "models": [{ "id": "model-id", "name": "Model Name", "cost": 1 }]
}
```

Session display: Use `name || summary` - custom name takes precedence over SDK summary.
`wake` is the session's self-wake summary (same fields as `GET /api/wakes`
entries, without `sessionId`/`sessionName`), or null when it has none.
`originClient` is present only for a session created or held by another app
(the first non-Caco `client_name` Caco saw in its `workspace.yaml`, for example
`vscode-agent-host` or `github/cli`). It comes from Caco metadata and never
changes once recorded (docs/spec-session-in-use.md).

**POST /api/sessions** - Create new session
```json
{
  "cwd": "string (optional, defaults to server cwd)",
  "model": "string (optional)",
  "description": "string (optional, custom session name)"
}
```
Returns: `{ sessionId: "uuid", cwd: "string", model: "string" }`

**POST /api/sessions/:id/resume** - Resume session

Returns: `{ success: true, sessionId: "uuid", cwd: "string", isBusy: false }`

If another app (VS Code, the Copilot CLI) has the session open, Caco does not
attach it. The session still becomes this tab's selection and its history
loads from disk as usual; the payload adds
`heldElsewhere: { client?: "vscode-agent-host", message: "string" }`, and the
client shows `message` in the chat after the history.

The payload also carries runaway-safety state (docs/spec-runaway-safety.md):
`safetyNotice` (`{ layer, message, at }` or null), the session's standing
stop, which the client renders in the chat after the history; and
`costBreaker`, the instance breaker state (see Cost Breaker below), so a
reloaded page shows a tripped breaker.

**POST /api/sessions/:id/rotate** - Rotate (front-truncate) session history

Shrinks a long-lived session's append-only `events.jsonl` so the SDK's resume (which reads the whole file) stays fast. Retains `session.start` + everything from the last compaction summary onward; the pruned head is moved to `events-archive.jsonl` (still full-text searchable). The truncated file is verified by a real SDK load before the swap, and the original is restored on any failure. Refused (409) when the session is active, busy, already rotating, or too small to benefit.

Returns: `{ success: true, beforeBytes, afterBytes, savedBytes, archivedLines }` or `{ success: false, reason }`.

**POST /api/sessions/:id/fork** - Fork session into a new side conversation

Creates a new session that inherits the parent's full conversation history (via the SDK's `sessions.fork` RPC). The child has fresh caco state (no intent history, applet panel) but inherits name (prefixed with `[fork] `), folder, model, cwd, and `parentSessionId`.

Body: `{ "toEventId": "optional-uuid", "initialMessage": "optional string" }` — when `toEventId` omitted, copies all events. If `initialMessage` is provided (or even if not), the new session immediately receives a `[agent:<parentId>]`-prefixed orientation message so the model knows it has been forked.

Returns: `{ ok: true, sessionId: "new-uuid", cwd: "string", name: "[fork] ...", model: "string" }`

**POST /api/sessions/:id/observe** - Mark session as observed

Called by client when `session.idle` arrives while viewing that session.

Returns: `{ success: true, wasUnobserved: true, unobservedCount: 1 }`

**PATCH /api/sessions/:id** - Update session metadata

Body:
```json
{
  "name": "string (custom session name, empty to clear)",
  "envHint": "string (environment setup hint shown on resume)",
  "folder": "string (virtual folder name, '/' or 'root' to move to root, empty to clear; a single emoji pins the session, see docs/spec-session-pin.md)",
  "setContext": {
    "setName": "files | applet | endpoints | ports",
    "items": ["path/to/file.ts", "other/file.ts"],
    "mode": "replace | merge (default: replace)"
  }
}
```

Returns: `{ success: true }`

**DELETE /api/sessions/:id** - Delete session

Returns: `{ success: true, wasActive: true }`

**POST /api/sessions/:id/stage-archive** - Stage a session for archival

Soft counterpart to `DELETE` (spec-archive-staging). Moves the session into the
`auto-archive` folder, where it stays visible in the session list, and releases
it from the active map so the reaper can see it. The real archive happens once
the session has sat there untouched past `AUTO_ARCHIVE_IDLE_MS`; moving it out
of the folder cancels. Refused with 409 while a dispatch is in flight, writing
neither the folder nor the schedule anchor.

`eligibleAt` is null when auto-archive is disabled — the session is parked but
nothing will reap it.

Returns: `{ success: true, wasActive, folder, stagedAt, released, eligibleAt }`

`released` is false when the session was parked but could not be closed: the
park is durable, but nothing will archive it until it leaves the active map.

**PATCH /api/sessions/:id/applet** - Update active applet state for a session

Body: `{ appletParams?: Record<string, string>, panelVisible?: boolean }`

Updates `appletParams` and/or `appletPanelVisible` in session meta. No-op if the session has no active applet. Used by the frontend to sync URL params (debounced) and panel toggle state.

Returns: `{ ok: true }`

**POST /api/sessions/:id/compact** - Force context compaction

Returns:
```json
{
  "tokensRemoved": 12345,
  "messagesRemoved": 8
}
```

**GET /api/sessions/:id/data/:name** - Get session JSON document

Returns the named JSON document from `~/.caco/sessions/<id>/<name>.json`, or `{}` if not found. Name `meta` is reserved.

**PUT /api/sessions/:id/data/:name** - Write session JSON document

Body: any JSON object. Replaces the entire document. Returns 403 for reserved names.

**GET /api/sessions/:id/draft** - Get chat input draft

Returns the persisted chat input draft as `text/plain; charset=utf-8`. 204 (no body) when there is no draft.

**PUT /api/sessions/:id/draft** - Write chat input draft

Body: `text/plain`, max 1 MiB. Replaces the file. Returns 204 on success, 404 if the session directory does not exist (no ghost-dir creation), 413 if the body exceeds the cap.

**DELETE /api/sessions/:id/draft** - Delete chat input draft

Returns 204 on success or already-absent, 404 if the session directory does not exist.

**GET /api/draft/newchat** - Get pre-session new-chat draft

Returns the global new-chat textarea draft as `text/plain`. 204 if absent. Stored at `~/.caco/drafts/newchat.txt`.

**PUT /api/draft/newchat** - Write pre-session new-chat draft

Body: `text/plain`, max 1 MiB. Returns 204 / 413.

**DELETE /api/draft/newchat** - Delete pre-session new-chat draft

Returns 204.

**GET /api/sessions/:id/data** - List session data keys

Returns `["surface", ...]`. Excludes meta.json.

**GET /api/sessions/:id/state** - Get session state (agent-to-agent, local and from peers)

Query: `reply=1` adds `lastResponse`, the last assistant message bounded to 4 KB.

Returns:
```json
{
  "sessionId": "uuid",
  "status": "busy | idle | inactive",
  "cwd": "/path/to/workspace",
  "model": "claude-sonnet-4.5",
  "name": "string | null",
  "kind": "interactive | agent | scheduled",
  "currentIntent": "string | null",
  "responseOptions": ["final offer options"],
  "isActive": true,
  "isBusy": false,
  "turn": { "active": "turn id | null", "lastCompleted": "turn id | null" },
  "lastResponse": "string (only with reply=1)"
}
```

`turn` holds the running turn's id and the id of the last turn that finished,
in memory only. A turn id is the root message's correlation id and survives
auto-continue and network retries. A peer delegate waits for its turn id to
appear as `lastCompleted` (docs/spec-peer-session-tools.md).

**GET /api/sessions/:id/agents** - List SDK custom agents visible to `/agent`

Returns agents from `session.rpc.agent.list()` that are user-invocable and have whitespace-free names.

Returns:
```json
{
  "agents": [
    {
      "name": "reviewer",
      "id": "reviewer",
      "displayName": "Reviewer",
      "description": "Reviews code",
      "model": "gpt-5.5"
    }
  ]
}
```

**POST /api/sessions/:id/agent-select** - Select an SDK custom agent for the session

Body:
```json
{
  "input": "reviewer"
}
```

`input` is the entire agent identifier — its slug `id`, frontmatter `name` (may contain
spaces), or `displayName`. This SELECTS the agent (`session.rpc.agent.select({ name })`)
and carries **no prompt**: the agent stays active for the user's next message, mirroring
the Copilot CLI's `/agent <name>`. The server resolves `input` against the live
user-invocable agent list (slug `id` wins on collision). Broadcasts a `caco.agent_selected`
event on success. Returns 409 if the session is busy, 404 for an unknown agent, 400 for
empty input.

Returns: `{ "ok": true, "sessionId": "uuid", "agentId": "reviewer" }`

**GET /api/sessions/:id/skills** - List SDK skill commands

Returns the session's discovered `kind:'skill'` commands (from `~/.copilot/skills` and
project `.github/skills`), surfaced as native `/skill-name` slash commands.

Returns: `{ "skills": [{ "name": "code-review", "description": "...", "hint": "..." }] }`

**POST /api/sessions/:id/skill-invoke** - Invoke an SDK skill command

Body:
```json
{
  "name": "code-review",
  "input": "check reliability",
  "origin": "'user' (optional; the Caco client sends it with the X-Caco-Human page token, which makes the skill turn a human turn)"
}
```

Invokes the skill via `session.rpc.commands.invoke({ name, input })`. For the common
`agent-prompt` result, dispatches the returned prompt (or a Caco-built equivalent that
explicitly tells the agent to call its `skill` tool) as an agent turn. The timeline shows
that prompt as a purple system-produced message (via a `[skill:name]` source marker), not
the user's raw `/skill` text. A `text` result is broadcast as a `session.info` event.
Returns 400 if the `skill` built-in tool is disabled, 409 if the session is busy, 404 for
an unknown skill, 400 for a missing name.

Returns: `{ "ok": true, "sessionId": "uuid" }`

**POST /api/sessions/:id/messages** - Send message to session
```json
{
  "prompt": "string (required)",
  "imageData": "data:image/...;base64,... (optional)",
  "appletState": "object (optional, batched state from applet)",
  "appletNavigation": "object (optional, navigation context)",
  "source": "'user' | 'applet' | 'agent' | 'scheduler' | 'peer' (optional, defaults to 'user')",
  "appletSlug": "string (optional, applet context for agent)",
  "fromSession": "string (optional, for agent-to-agent calls)",
  "fromPeer": "{ instanceId, instanceName, sessionId } (required for source 'peer')",
  "scheduleSlug": "string (optional, for scheduler-originated messages)",
  "notAfter": "ISO time (optional, scheduler messages only; 410 EXPIRED if not admitted by then)",
  "correlationId": "string (required for agent calls)",
  "takeover": "string (optional, human sends only: the takeoverToken from a SESSION_IN_USE 409)",
  "origin": "'user' (optional; sent only by the Caco chat form and the pager. With no source and the X-Caco-Human page token it marks a human turn)",
  "awaitAcceptance": "true (optional, automation only: 200 only once the SDK accepted the send, else 502 SEND_REJECTED)"
}
```
Returns: `{ ok: true, sessionId: "uuid", correlationId: "turn id" }`

**409 `SESSION_IN_USE`.** When the session is not loaded in Caco and another
app has it open, Caco does not attach it and sends nothing:

```json
{
  "error": "This session is open in another app (VS Code). Caco did not send your message. Close it there, or send again to take it over in Caco.",
  "code": "SESSION_IN_USE",
  "client": "vscode-agent-host",
  "takeoverToken": "uuid"
}
```

`client` is omitted when unknown ("another app"). Only a human send (no
`source`) gets a `takeoverToken`: one use, bound to that session, valid for two
minutes, kept in server memory. Sending again with `takeover: <token>` attaches
the session despite the other app. A missing, expired, reused or other-session
token is ignored and the send is checked as usual. Automation (`source` set:
scheduler, system, agent, applet, peer) gets the 409 with no token and can
never take over. A wake that hits it skips that occurrence and advances to its
next slot with `lastResult: "skipped"`; a herd wake is dropped with a log line;
`caco_session_delegate` returns the body to the caller. A session Caco already
has loaded is never checked (docs/spec-session-in-use.md).

`source: 'peer'` is a message from a session on another Caco instance, sent by
`caco_session_delegate`. It needs the `X-Caco-Peer-Hop: 1` header and a valid
`fromPeer`, must not carry `fromSession` or `correlationId`, and is refused
with 409 for a herd child. It runs as a new root turn, persisted with a
`[peer:<instanceName>/<session8>]` prefix. `fromPeer` is an unauthenticated
label and authorizes nothing (docs/spec-peer-session-tools.md).

**Runaway safety (docs/spec-runaway-safety.md).** Every send is checked before
any side effect and committed at the SDK handoff: a refusal, a failed resume or
a `SESSION_IN_USE` spends no automatic-turn budget, resets no window and clears
no offer or safety notice. A **human turn** is a send with `origin: 'user'`, no
`source`, and the page's human UI token in the `X-Caco-Human` header (steering
included). The token is a per-process random value the server writes only into
the Caco page HTML on a page navigation; no JSON API returns it. Everything else
is an **automatic turn**, including a send with `origin: 'user'` but no valid
token (never refused for the missing token, only counted as automatic), a send
with neither field, and continuations, retries and SDK resends of a human turn.

`awaitAcceptance: true` (automation only; herd wakes use it) answers 200 only
once the SDK accepted the send (the send resolved or the turn started), within
30 s; otherwise 502 `SEND_REJECTED`. One logical send is reported once,
whatever resends it took.

**429 `AUTO_TURN_BUDGET`.** The session ran its automatic-turn budget for the
rolling hour (default 20), or the instance ran its burst limit (default 120
across all sessions). Human turns are never refused here, and one resets the
session's window. Sets a `Retry-After` header.

```json
{ "error": "Automatic turns paused: ...", "code": "AUTO_TURN_BUDGET", "retryAfterSec": 1740 }
```

**503 `COST_BREAKER`.** The instance cost breaker is tripped. Automatic turns
are refused until automation is resumed; human turns are refused until the user
allows them (see Cost Breaker).

```json
{ "error": "Cost breaker tripped: ...", "code": "COST_BREAKER" }
```

A wake refused either way records `lastResult: "skipped"` and advances to its
next slot; a herd wake is not delivered and does not count toward the herd stall
limit; restart-resume keeps a session refused before posting in its marker and
drops one refused after posting. The client shows a human send's refusal in the
chat and puts the text back, as for `SESSION_IN_USE`.

Response streams via WebSocket (not SSE).

**POST /api/sessions/:id/cancel** - Cancel streaming

Returns: `{ ok: true }`

## Preferences & Models

- `GET /api/preferences` - Get user preferences
- `POST /api/preferences` - Update preferences
- `GET /api/models` - List available models from SDK
- `GET /api/models/raw` - Raw SDK model objects (unfiltered, session-independent)
- `GET /api/usage` - Get usage statistics (quota)
- `GET /api/usage/hourly` - Hourly-bucketed token/cost usage over a day window
- `GET /api/usage/daily` - Daily (UTC day) usage buckets, default 30 days
- `GET /api/usage/records` - Raw usage records over a time window
- `GET /api/usage/attribution/breaker` - Who spent the cost breaker's rolling hour, and its last trip: top 3 sessions with cache-write credits and "coincided with" hints ([spec-cost-attribution-and-defer-ab](docs/spec-cost-attribution-and-defer-ab.md))

**GET /api/preferences**

Returns: `{ preferenceKey: value, ... }`

**POST /api/preferences** - Update preferences

Body: `{ preferenceKey: newValue, ... }`
Returns: Updated preferences object

Comms guard keys ([spec-comms-guard](docs/spec-comms-guard.md)):
- `commsGuard`: `unattended` (default) | `always` | `off`. Invalid values are ignored.
- `commsGuardPatterns`: string array of tool-name globs that replaces the
  default guarded list; `[]` or `null` restores the defaults.

**GET /api/models**

Returns:
```json
{
  "models": [
    { "id": "claude-sonnet-4.5", "name": "Claude Sonnet 4.5", "multiplier": 1, "priceCategory": "medium", "category": "versatile", "inputPerMtok": 300, "outputPerMtok": 1500, "cachePerMtok": 30 }
  ]
}
```

**GET /api/models/raw**

Returns the untransformed SDK model array. Session-independent. Used by the model-info applet.

```json
{
  "models": [ { "id": "...", "name": "...", "capabilities": {}, "billing": { "tokenPrices": {} }, ... } ]
}
```

**GET /api/usage**

Returns:
```json
{
  "usage": {
    "remainingPercentage": 85,
    "resetDate": "2026-02-01T00:00:00.000Z",
    "isUnlimited": false,
    "updatedAt": "2026-01-27T12:00:00.000Z"
  }
}
```

Returns `null` if no usage data has been received yet.

**GET /api/usage/hourly** - Hourly-bucketed usage

Query params:
- `days=N` - Window length ending at now. Absent/invalid ⇒ 7; clamped to `[1, 90]`.

Returns `{ from, to, buckets }` where `buckets` is an array of `HourlyBucket` aggregated from the durable usage store over `[from, to]` (both ISO).

**GET /api/usage/daily** - Daily usage by UTC day (spec-usage-month)

Query params:
- `days=N` - Number of UTC calendar days ending with today (today is partial). Absent/invalid ⇒ 30; clamped to `[1, 90]`.

Returns `{ from, to, days, buckets }` with exactly `days` buckets. Each bucket has `day` (`YYYY-MM-DD`) and the same aggregate fields as `HourlyBucket`: `credits` (null when the day had requests but none priced), `pricedRequests`, `unpricedRequests`, token sums, and when present `sdkNanoAiu`, `perModelCredits`, `subAgentTurns`, `partialRequests`.

**GET /api/usage/records** - Raw usage records

Query params:
- `from` - ISO timestamp (absent ⇒ 7 days ago). Invalid ⇒ 400.
- `to` - ISO timestamp (absent ⇒ now). Invalid ⇒ 400. Must be `>= from`.
- `limit` - Max records (absent/invalid ⇒ 500; clamped to `[1, 5000]`).

The window width is clamped to 90 days (keeping the most-recent end). Returns `{ from, to, records, truncated }` — the most recent `limit` records, newest first; `truncated` is true when more matched than were returned. Returns 400 `{ error }` on a bad window.

**GET /api/themes** - List available themes

Returns `{ themes: [{ id, name }, ...] }`. Scans `public/themes/` for CSS files.

## Display Outputs

- `GET /api/outputs/:id` - Get display output by ID
- `POST /api/tmpfile` - Write temporary file to ~/.caco/tmp/

**GET /api/outputs/:id**

Query params:
- `format=json` - Return as JSON with metadata

Returns raw content with appropriate Content-Type, or JSON:
```json
{
  "id": "output-id",
  "data": "base64 or string",
  "metadata": { "type": "embed", "mimeType": "text/html" },
  "createdAt": "2026-01-27T12:00:00.000Z"
}
```

**POST /api/tmpfile** - Write temporary file

Body:
```json
{
  "data": "data:image/png;base64,... or raw base64",
  "mimeType": "image/png (optional, required if raw base64)",
  "filename": "custom.png (optional, auto-generated if omitted)"
}
```

Returns:
```json
{
  "ok": true,
  "path": "/home/user/.caco/tmp/abc123.png",
  "filename": "abc123.png",
  "size": 12345,
  "mimeType": "image/png"
}
```

## Applet State

- `GET /api/applet/state` - Get current applet state (debug)
- `POST /api/applet/state` - Update applet state

## Session Surface

Two-party collaborative document per session. See `docs/research/session-surface-applet.md`.

- `GET /api/sessions/:id/surface` - Read full surface document
- `GET /api/sessions/:id/surface/changes` - Read human-side `changes` map + `dataToken`
- `POST /api/sessions/:id/surface/mutate` - Agent applies `create`/`update`/`delete`, atomically clears `changes`. Requires `dataToken`.
- `POST /api/sessions/:id/surface/clear-changes` - Agent acknowledges `changes` without writing. Requires `dataToken`.
- `PUT /api/sessions/:id/surface/changes/:itemId` - Human-side write: store one full post-edit item into `changes`. Requires `dataToken`.
- `PATCH /api/sessions/:id/surface/style` - Set `style`, `customScript`, `customStyle`. Requires `dataToken`.

All mutating routes return HTTP 200 with either `{ ok: true, dataToken }` or `{ ok: false, reason, currentDataToken?, errors? }`. Protocol-level failures (`stale`, `unknown-item`, `limit`, `invalid`) are not HTTP errors.

## File Watch Leases

Time-bounded lease for fs.watch on a single file or directory (non-recursive). See `docs/file-watch-leases.md`. Caco runs as the user — no path whitelist.

- `POST /api/sessions/:id/watch` - Acquire a lease. Body: `{ path, scope?: "file"|"dir" }`. Returns `{ ok, leaseId, ttlMs, path, scope }` or `{ ok: false, reason }` (reasons: `path-not-found`, `lease-cap`, `watch-failed`).
- `POST /api/sessions/:id/watch/:leaseId/renew` - Reset the TTL. Returns `{ ok, ttlMs, expiresAt }`.
- `DELETE /api/sessions/:id/watch/:leaseId` - Release the lease. Idempotent.
- `GET /api/sessions/:id/watch` - List the session's active leases.

Change notifications arrive on the session's WebSocket as `caco.fs.changed` events with `{ leaseId, path, eventType: "change"|"rename", filename? }`. Multiple events for the same lease within 150ms are coalesced.

Process-wide cap: 16 concurrent leases. Default TTL: 5 minutes. Watchers are refcounted by canonical path so multiple leases on the same file share one underlying fs.watch.

## File Edits

Git-backed edit tracking for the Files applet — surfaces the session cwd's dirty/working-tree changes as reviewable cards. Thin wrapper around the `GitEditPoller` singleton. See `docs/spec-files-applet-edits.md`. All routes 404 when the session is unknown.

- `GET /api/sessions/:id/file-edits/snapshot` - Current dirty set + persisted-clean entries. Returns `{ edits: EditEntry[], isGit }` (`isGit` = whether the cwd resolved to a git repo). Used on applet open to populate the panel without waiting for the next poll.
- `POST /api/sessions/:id/file-edits/open` - Materialize an `EditEntry` for a repo path the user picks. Body: `{ relativePath, diffMode?: "unstaged"|"staged" }`. Returns `{ edit }`, or 400 on a bad/absolute/escaping/NUL/`..` path or non-file, or 404 when the path is in neither HEAD nor the working tree.
- `GET /api/sessions/:id/file-edits/cards` - The persisted card list `{ schemaVersion, cards, dismissed }`.
- `PUT /api/sessions/:id/file-edits/cards` - Persist the card list. Body: `{ schemaVersion: 1|2, cards: Array<{ relativePath, collapsed?, defaultViewerType?, activeViewerType? }>, dismissed: string[] }`. Server sets `updatedAt`. Returns `{ ok: true }` or 400 on a shape/version error.
- `POST /api/sessions/:id/file-edits/cards` - Identical to the PUT handler; a `navigator.sendBeacon` alias (beacons are POST-only) for the best-effort `beforeunload` flush.

## Saved Applets

- `GET /api/applets` - List all saved applets
- `POST /api/applets/:slug/load` - Load applet + clear server state
- `GET /api/applets/:slug/assets/:filename` - Serve static applet asset (JS bundles, images)

**GET /api/applets** response:
```json
{
  "applets": [
    {
      "slug": "calculator",
      "name": "Calculator",
      "description": "iOS-style calculator",
      "params": { "expression": "Math expression to evaluate" },
      "updatedAt": "2026-01-27T...",
      "paths": {
        "html": "~/.caco/applets/calculator/content.html",
        "js": "~/.caco/applets/calculator/script.js",
        "css": "~/.caco/applets/calculator/style.css",
        "meta": "~/.caco/applets/calculator/meta.json"
      }
    }
  ]
}
```

**POST /api/applets/:slug/load** - Load applet content

Returns:
```json
{
  "ok": true,
  "slug": "calculator",
  "title": "Calculator",
  "html": "<div>...</div>",
  "js": "// script content or null",
  "css": "/* styles or null */"
}
```

## File Browser

- `GET /api/files` - List files in directory
- `GET /api/file` - Serve raw file content (max 10MB)
- `PUT /api/files/*` - Write file content (path in URL)

**GET /api/files** query params:
- `path` - Absolute or relative path (defaults to server cwd)

Returns:
```json
{
  "path": "/home/user/caco/src",
  "files": [
    { "name": "app.ts", "type": "file", "size": 1234 },
    { "name": "lib", "type": "directory", "size": 0 }
  ]
}
```

**GET /api/file** query params:
- `path` - Absolute or relative path to file

Returns raw content with appropriate Content-Type header.

Note: All file endpoints allow any filesystem path (absolute or relative to cwd). This is personal software -- the agent already has full filesystem access via Copilot tools.

**PUT /api/files/\*** - Write file content
- URL path contains file path: `PUT /api/files/src/app.ts`
- Absolute paths also accepted: `PUT /api/files//home/user/file.txt`
- Body: raw file content (text/plain)
- Creates parent directories automatically
- Returns: `{ ok: true, path, size }`

## Project Files & Prompts

- `GET /api/project-files` - Recursive file listing with fuzzy search
- `GET /api/prompts` - List available prompt templates
- `GET /api/prompts/:name` - Get prompt template content
- `GET /api/extensions` - List installed extensions
- `GET /api/extensions/:slug/style.css` - Serve extension CSS
- `GET /api/extensions/:slug/client.js` - Compile and serve extension client JS

**GET /api/project-files** query params:
- `cwd` - Root directory to scan (defaults to server cwd)
- `q` - Fuzzy search query (optional)

Excludes hidden files, binary files, and common build directories (node_modules, .git, dist, etc.). Respects `.gitignore` if present. Capped at 10,000 files. Results cached for 30s.

Returns:
```json
{
  "files": ["src/app.ts", "src/routes/api.ts", "package.json"]
}
```

**GET /api/prompts** - List prompt templates

Scans `~/.caco/prompts/*.md` (global) and `.caco/prompts/*.md` (server-local). Server-local overrides global on name collision.

Returns:
```json
{
  "prompts": [
    { "name": "review", "description": "Review the current code changes" }
  ]
}
```

**GET /api/prompts/:name** - Get prompt content

Returns:
```json
{
  "name": "review",
  "content": "# Code Review\n\nPlease review..."
}
```

**GET /api/extensions** - List installed extensions

Scans `~/.caco/extensions/*/manifest.json` (user-global) and `.caco/extensions/*/manifest.json` (server-local). Server-local overrides user-global on slug collision.

Returns:
```json
{
  "extensions": [
    { "slug": "theme-dark", "name": "Dark Theme", "description": "...", "provides": ["css"], "dir": "/home/user/.caco/extensions/theme-dark" }
  ]
}
```

**GET /api/extensions/:slug/style.css** - Extension CSS

Returns the `style.css` file from the extension directory. 404 if extension doesn't exist, doesn't provide `"css"`, or file is missing.

**GET /api/extensions/:slug/client.js** - Extension client JS

Compiles `client.ts` from the extension directory via esbuild (ESM, bundled). Cached by mtime. 404 if extension doesn't exist, doesn't provide `"client"`, or compilation fails.

## Session Wakes

A session arms its own wake with the `caco_wake` tool (see Agent Tools). These
routes list wakes and let a human stop one. See
[spec-session-wake](docs/spec-session-wake.md).

- `GET /api/wakes` - List all session wakes, soonest first
- `DELETE /api/wakes/:id` - Stop (clear) a session's wake

**GET /api/wakes**

Returns:
```json
{
  "wakes": [
    {
      "sessionId": "uuid",
      "sessionName": "PR track",
      "everyHours": 4,
      "nextWakeAt": "2026-11-09T20:00:00.000Z",
      "note": "waiting on PR 5504426 review",
      "lastWakeAt": "2026-11-09T16:00:00.000Z",
      "lastResult": "ok | error | running | cancelled",
      "lastError": "session.error",
      "pausedReason": "failures | expired | imported",
      "archived": true,
      "failures": 2,
      "maxFailures": 5
    }
  ]
}
```

Optional fields are omitted when unset. `sessionName` is null when the session
has no name, summary, or auto-name. `archived: true` means the session is staged
in `auto-archive`: the wake is suspended (not cleared) and resumes if the
session is moved out. `failures`/`maxFailures` appear after a failed wake: the
wake is still scheduled (`nextWakeAt` is the backoff retry) and pauses when
`failures` reaches `maxFailures`. The session list's `wake` object carries the same fields.

**DELETE /api/wakes/:id**

Returns `{ ok: true }`, or 404 when the session has no wake.

## MCP Tools (HTTP Proxy)

HTTP endpoints for applet JS to call MCP tools directly.

- `GET /api/mcp/servers` - List MCP servers with status and tools (requires active SDK client)
- `POST /api/mcp/servers/:server/defer` - Manually defer/undefer an entire MCP server's tools
- `GET /api/mcp/tools` - List available MCP tools
- `POST /api/mcp/read_file` - Read file contents
- `POST /api/mcp/write_file` - Write file contents
- `POST /api/mcp/list_directory` - List directory contents

**Allowed directories:** Current workspace, `~/.caco/`, `/tmp/`

**GET /api/mcp/servers** - List MCP servers with status and discovered tools

Requires an active SDK client. Returns server connection status from `session.rpc.mcp.list()` and tool names from `client.rpc.tools.list()`, grouped by server.

Returns:
```json
{
  "configPath": "/home/user/.copilot/mcp-config.json",
  "configExists": true,
  "clientRunning": true,
  "servers": [
    {
      "name": "playwright",
      "status": "connected",
      "source": "user",
      "error": null,
      "tools": [
        { "name": "navigate", "description": "Navigate to a URL" },
        { "name": "screenshot", "description": "Take a screenshot" }
      ]
    }
  ]
}
```

When no SDK client is running: `{ clientRunning: false, servers: [] }`.

**POST /api/mcp/servers/:server/defer** - Manually defer or undefer an entire MCP server

Body: `{ "deferred": true }`

Adds (or removes) every discovered tool key for the named server to the excluded-tools set of all active sessions, applied live. Deferring an MCP server drops its tool definitions from every subsequent model request (saving per-turn tokens) but costs a full context-window cache-bust on the next turn of each live session. The state is persisted so it survives restarts.

Returns: `{ ok: true, server: "github", deferred: true }` (plus any fields from the manager result). On bad input: `{ ok: false, error: "deferred (boolean) required" }` (400).

**GET /api/mcp/tools** - List available tools

Returns:
```json
{
  "tools": [
    { "name": "read_file", "description": "Read file contents", "parameters": { "path": "string" } },
    { "name": "write_file", "description": "Write file contents", "parameters": { "path": "string", "content": "string" } },
    { "name": "list_directory", "description": "List directory contents", "parameters": { "path": "string" } }
  ],
  "allowedDirectories": ["/current/cwd", "/home/user/.caco", "/tmp"]
}
```

**POST /api/mcp/read_file** - Read file

Body: `{ "path": "/path/to/file.txt" }`
Returns: `{ ok: true, content: "file contents" }`

**POST /api/mcp/write_file** - Write file

Body: `{ "path": "/path/to/file.txt", "content": "new content" }`
Returns: `{ ok: true, path: "/path/to/file.txt" }`

**POST /api/mcp/list_directory** - List directory

Body: `{ "path": "/path/to/dir" }`
Returns:
```json
{
  "ok": true,
  "files": [
    { "name": "file.txt", "path": "/path/to/dir/file.txt", "isDirectory": false, "size": 123, "modified": "2026-01-27T12:00:00.000Z" }
  ]
}
```

### MCP OAuth Authentication

OAuth 2.0 (PKCE) flow for MCP servers that require authentication, mounted at `/api/mcp/auth`. The callback hits the same Express server, so the flow works through tunnels. Auto-merges CLI OAuth configs. See `src/routes/mcp-auth.ts`.

- `GET /api/mcp/auth/servers` - List servers with auth status. Returns `{ servers: [{ id, url, needsAuth, needsClientId, expiresAt, error }] }`.
- `GET /api/mcp/auth/start` - Initiate the OAuth flow. Query: `server` (server id, required), `origin?`. Redirects to the provider's authorization endpoint; renders an error page on a missing/unknown server.
- `GET /api/mcp/auth/callback` - OAuth redirect target. Query: `code`, `state` (or `error`/`error_description`). Exchanges the code for a token, persists it, and returns an HTML page that signals the popup opener. 400 on a missing/expired/invalid `state`.
- `POST /api/mcp/auth/config` - Update a server's config. Body: `{ serverId, clientId? }`. Returns `{ ok: true }`, or 400 (missing `serverId`) / 404 (unknown server).
- `POST /api/mcp/auth/reload` - Reload `~/.copilot/mcp-config.json` into WARM sessions without a full restart (operator-explicit; recreating a warm session busts its prompt cache). Transactional: a malformed config returns 400 with nothing changed. Returns `{ ok, recreated: string[], failed: [{ sessionId, error }], skippedBusy: string[], skippedReplaced: string[] }` — recreated sessions picked up the new config; busy sessions and sessions concurrently replaced mid-reload are skipped and reported.
- `GET /api/mcp/auth/registry-servers` - List the SDK-metadata server names the tool-key registry still knows (learned keys or stale correlation orphans) — the candidate set for the "forget unknown tools" action. Returns `{ servers: string[] }`.
- `POST /api/mcp/auth/forget-unknown` - Operator-explicit "forget unknown tools" purge: removes all learned keys + correlation for the confirmed-stale server names (the only way to converge a stranded legacy `ADO-*` entry whose server is gone). Body: `{ servers: string[] }` (non-empty; no automatic sweep). Also un-latches the keys from auto-defer and removes them from active sessions' live exclusions so the reminder stops advertising them. Returns `{ removed, persisted, failedSessions: string[] }`; 400 on an empty/invalid list.

## Shell Execution

Execute allowlisted shell commands for applets and developer tools.

- `POST /api/shell` - Execute shell command

**POST /api/shell** - Execute command

Body:
```json
{
  "command": "git",
  "args": ["status", "--porcelain=v2"],
  "cwd": "/optional/working/directory"
}
```

Returns (success):
```json
{
  "stdout": "1 M. N... 100644 src/file.ts\n",
  "stderr": "",
  "code": 0
}
```

Returns (command error, e.g., not a git repo):
```json
{
  "stdout": "",
  "stderr": "fatal: not a git repository\n",
  "code": 128
}
```

**Security:**
- Uses `execFile` with args array (no shell metacharacter interpretation)
- Working directory must be absolute path and exist
- Timeout: 60s, max output: 10MB

**Output sanitization:**
- ANSI escape codes stripped
- CRLF normalized to LF
- Carriage returns removed

See [shell-api.md](shell-api.md) for full specification.

## Server Management

- `POST /api/restart` - Schedule a graceful server restart. Waits for active sessions to complete.

Returns:
```json
{
  "ok": true,
  "activeDispatches": 0,
  "message": "Restart initiated."
}
```

## Idle Notifications

A long-poll feed of "a session reached a real idle" events, for out-of-process
automation (bash/python/powershell) — not a browser. It fires ONLY for
externally/human-driven idles (dispatches with `needsObservation`, i.e. a normal
`POST /messages`), on exactly the idles that set the unobserved dot. It never
fires for herd children or delegate targets, which are already observed by an
in-process actor. A `source:"scheduler"` turn fires only if it wrote a NEW
`caco-actions` offer; a quiet wake, or one that repeats the pending offer
verbatim, does not. A turn that enabled tools fires once, after its
auto-continuation finishes.

- `GET /api/idle?after=<seq>&session=<id?>&wait=<ms>` — Return idle events with
  `seq > after`, optionally filtered to one session, long-polling up to `wait` ms
  (capped at 30s server-side).

Query params:
- `after` — the last `cursor` you received. Absent ⇒ start at the current head
  (future idles only). `0` ⇒ replay all retained events.
- `session` — filter to one session id (events AND the long-poll wake).
- `wait` — max ms to hang when caught up (0 = return immediately). Capped at 30s;
  on timeout you get an empty `events` and an unchanged `cursor` — just re-poll.

Returns:
```json
{
  "cursor": 42,
  "events": [
    {
      "seq": 42,
      "sessionId": "uuid",
      "idleAt": "2026-07-10T18:00:00.000Z",
      "response": "final assistant message text",
      "truncated": false,
      "kind": "interactive",
      "correlationId": "uuid (present when the dispatch had one)",
      "offered": "true (present only when the session held a fresh pager offer)"
    }
  ],
  "reset": false
}
```

**Cursor discipline.** Always pass back the `cursor` you last received as the next
`after`. An idle that happened between two reads is returned IMMEDIATELY on the
next read (no hang) — you never miss one by polling. The feed retains a bounded
ring; if your cursor has fallen off the retained window (you were away too long,
or the server restarted) the response has `reset: true` — re-sync current status
via `GET /api/sessions/:id/state` and resume from `cursor`. Response text of an
evicted idle is not recoverable from the feed.

**Reachability.** The same-origin guard allows requests with no `Origin` header,
so `curl`/`requests`/`Invoke-RestMethod` reach this endpoint with no config; do
not send an `Origin` header from a script.

## Pager

The board behind `/pager.html`: which sessions are working, and which have
finished, are still unobserved, and offered `caco-actions` next steps.

- `GET /api/pager?since=<version>&wait=<ms>` — Return the current board, optionally
  long-polling until it changes (capped at 10s server-side).

Query params:
- `since` — the `version` you last received. Absent ⇒ return immediately. When it
  equals the server's version the request parks until something changes; when it is
  behind (or ahead, after a restart reset the counter) it returns immediately.
- `wait` — max ms to hang when caught up (0 = return immediately). Capped at 10s.

Returns:
```json
{
  "version": 128,
  "busyCount": 2,
  "busy": [{ "sessionId": "uuid", "name": "worker" }],
  "waiting": [
    {
      "sessionId": "uuid",
      "name": "SSG",
      "cwd": "/home/you/repo",
      "kind": "interactive",
      "idleAt": "2026-08-03T10:00:00.000Z",
      "options": ["Fix the failing test", "Add a regression test"],
      "safetyNotice": { "layer": 3, "message": "Automatic turns paused: ...", "at": "2026-08-03T09:58:00.000Z" }
    }
  ],
  "waitingTruncated": false,
  "wakes": [
    {
      "sessionId": "uuid",
      "name": "Bus support",
      "everyHours": 2,
      "nextWakeAt": "2026-08-03T12:00:00.000Z",
      "note": "waiting on PR 5504426 review",
      "lastWakeAt": "2026-08-03T10:00:00.000Z",
      "lastResult": "ok",
      "waiting": true
    }
  ],
  "instance": { "id": "11111111-2222-3333-4444-555555555555", "name": "laptop" },
  "now": "2026-08-03T10:00:05.000Z",
  "attention": {
    "epoch": "6f0c2c1e-0d7a-4c55-9a47-2b7f3f6e1a10",
    "head": 42,
    "events": [
      { "seq": 42, "sessionId": "uuid", "name": "SSG", "at": "2026-08-03T10:00:00.000Z", "offered": true, "glyph": "📌" }
    ]
  }
}
```

`instance`, `now` and `attention` feed desktop notifications
(docs/spec-portal-notifications.md). `instance` is the server's stable identity.
`attention` projects the idle feed (`GET /api/idle`): the last 20 events, newest
last, with no response text. `epoch` is random per server process and `seq`
restarts with it, so a client keyed on `(instance.id, epoch, seq)` rebaselines
after a restart. `head` is the feed's newest `seq`. `offered` is true when the
session held a fresh pager offer when the event was appended. `glyph` is the pin,
when the session has one. `now` is the server clock, so event ages are computed on
one clock. Every idle-feed append bumps `version`, so a parked request wakes on it.
Older servers omit these three fields.

A waiting card is either a fresh offer or a runaway-safety stop
(`safetyNotice`, docs/spec-runaway-safety.md). A stop card may have no
`options`; it is dismissed like an offer and leaves the board when a human turn
clears the notice. A herd child's stop is shown too.

**Always a full snapshot**, never a delta — so a missed update costs at most 10s of
staleness and can never leave a client's board wrong. `waiting` is capped at 50
entries with `waitingTruncated` set rather than silently cut.

A `busy` or `waiting` entry for a session with a self-wake also carries
`"wake": { "everyHours": 1, "pausedReason"?: "failures"|"expired"|"imported", "failed"?: true, "archived"?: true }`
for the pager's wake badge. Wake changes bump `version`. `archived` means the
session is staged in `auto-archive`: the wake is suspended and resumes if the
session is moved out (shown as "would wake").

`wakes` lists every session with a self-wake, paused ones included, soonest
`nextWakeAt` first, then archived, then paused. Sessions staged in `auto-archive`
are omitted from all three lists (`busy`, `waiting`, `wakes`). Optional fields: `note`, `lastWakeAt`,
`lastResult`, `pausedReason`, `archived`, and `waiting`/`busy` (`true` when the session is
on the board or running right now). `name` in all three lists is the session
list's title ladder: manual name, workspace summary, first intent, "No summary".

A session appears in `waiting` only when all of these hold: not busy, holding
non-empty `responseOptions`, that offer not already dismissed, and the offer made
within the last 7 days. It is deliberately INDEPENDENT of unobserved state — the
pager's unit of work is the offer, not the session, so another client viewing the
session never removes a card.

- `POST /api/sessions/:id/pager-dismiss` — take the current offer off the board.
  Writes only `pagerDismissedAt`; it does NOT mark the session observed. The
  watermark is monotonic, so a strictly newer offer brings the card back. A
  session that re-offers exactly the pending options (same strings, same order)
  keeps the old offer time, so the card stays dismissed. A `source:"scheduler"`
  message does not clear a pending offer; any other message does.

Act on an entry by POSTing its option text verbatim to
`POST /api/sessions/:id/messages` with `{ "prompt": "<option text>" }` and no
`source`. Either way it leaves the board on the next poll.

**Example — Ralph loop** (retry a prompt in fresh sessions until a sentinel):
```bash
#!/usr/bin/env bash
set -euo pipefail
BASE="http://127.0.0.1:53000"; CWD="/path/to/repo"; MODEL="claude-sonnet-4.6"
PROMPT="Do the task in TASK.md. When fully done, reply with COMPLETE on its own line."
MAX=10
for ((i = 1; i <= MAX; i++)); do
  sid=$(curl -s "$BASE/api/sessions" -H 'Content-Type: application/json' \
    -d "{\"cwd\":\"$CWD\",\"model\":\"$MODEL\"}" | jq -r .sessionId)
  cursor=$(curl -s "$BASE/api/idle?session=$sid" | jq .cursor)   # capture BEFORE sending
  curl -s "$BASE/api/sessions/$sid/messages" -H 'Content-Type: application/json' \
    -d "{\"prompt\":$(jq -Rn --arg p "$PROMPT" '$p')}" >/dev/null
  resp=""
  while [ -z "$resp" ]; do                                       # re-poll across the wait cap
    r=$(curl -s "$BASE/api/idle?session=$sid&after=$cursor&wait=25000")
    cursor=$(echo "$r" | jq .cursor)
    resp=$(echo "$r" | jq -r '.events[-1].response // empty')
  done
  printf '=== attempt %s (%s) ===\n%s\n' "$i" "${sid:0:8}" "$resp"
  printf '%s' "$resp" | grep -q '^COMPLETE$' && { echo "Done in $i."; exit 0; }
done
echo "Exhausted $MAX attempts." >&2; exit 1
```

## Session Overview

**GET /api/overview** — Read-only facts about every non-archived session on
this instance: why each one may move again (`waits`), offer facts (separate
from pager visibility), busy state, wake cadence, counters and history,
schedule, herd links, and a short last-event context from the transcript tail.
It makes no judgments; the consumer (usually an LLM) classifies. Gathering it
never writes anything (no meta, no `activityVersion`, no unobserved change, no
dispatch, no resume, no SDK call). See
[spec-session-overview](docs/spec-session-overview.md) (r6: facts only).

Query parameters:

| param | values | default |
|---|---|---|
| `scope` | `local`, `all` | `local` |
| `show` | `all`, `busy` (running turns), `wakes` (rows with a wake), `waiting` (idle rows with any wait or any offer) | `all` |
| `context` | `brief` (last user + last assistant), `full` (adds error, event type), `none` (no transcript read) | `brief` |
| `keys` | comma list of `instanceId:sessionId` or bare session ids | all |

Any other `show` value (including the removed `attention`) is 400.

- `scope=all` is the hub view: local data plus every registered peer's
  `/api/overview?scope=local` (never `/api/sessions`), merged into one ordered
  list. Every copy of a session id present on two or more instances gets
  `duplicateOn`: the names of the other instances. The response adds
  `instances`, one per instance (this one first):
  `{instance, status, fetchedAt, reason?, counts?}` with `status` one of
  `ok`, `unreachable` (network error, timeout, deadline, non-2xx),
  `skipped` (non-loopback peer not in `CACO_PEERS_ALLOW_REMOTE`, or a second
  peer with the same instance id), `outdated` (404: the peer has no
  `/api/overview`; or it answers with another `schemaVersion`, reason
  `schemaVersion N`), `invalid` (bad origin, redirect, over 4 MB, not JSON,
  malformed entries, or entries for another instance) or `self`.
  `coverage` is `complete` only when at least one peer is `ok` and every
  peer is `ok` or `self`. With no peers registered it is `partial` with a
  `note` (all-machine views run on the portal host).
- Fetch policy: registered peers only; loopback origins by default (devtunnel
  port forwards), others only when listed in `CACO_PEERS_ALLOW_REMOTE`
  (comma list of origins); `redirect: error`; 4 MB body cap; 5 s per peer, 8 s
  for the whole call, at most 8 peers at a time; the request carries
  `X-Caco-Overview-Hop: 1`. A failing peer never fails the call. Nothing is
  written, including `peers.json`: self-detection uses the instance id each peer
  reports in its response.
- A request with header `X-Caco-Overview-Hop: 1` (a peer hop) may only use
  `scope=local`; `scope=all` is 400.
- Responses set `Cache-Control: no-store`.
- Sessions in the `auto-archive` folder are not collected; `counts.archivedExcluded`
  reports how many.
- `wakeLoopEnabled: false` means `caco_wake` is hard-disabled on this instance:
  armed wakes will not fire and are not counted as a wait.
- `usage` (top level, and on each `instances[i]` for `scope=all`) is the
  instance's own usage over the last 30 UTC days: `{ days, credits, requests,
  unpricedRequests, partialRequests, last7Credits, activeDays, peak }`, where
  `peak` is `{ day, credits }` or null. Computed at most once a minute; absent
  when it could not be computed or from an older peer (spec-usage-month).
- `wake.nextIsFinal: true` means the next fire will be the final one under the
  wake expiry rule (only while the loop is enabled and the wake is not paused).
- Runaway safety (docs/spec-runaway-safety.md), per entry: `autoTurns1h`
  (automatic turns admitted in the last hour, absent when 0), `safetyNotice`
  (`{ layer, message, at }`, the standing stop) and `herdWakePaused`
  (`{ at, signature }`, a herd parent whose automatic wakes are paused).
  `show=waiting` also lists an idle session with a `safetyNotice`. Per
  instance, `safety.breaker` (top level, and on each `instances[i]` for
  `scope=all`) is the cost breaker state with both window totals. Older peers
  omit these fields.
- The r5 judgment fields (`flags`, `tier`, `primaryFlag`, `ask`,
  `counts.omittedFlagged`/`full`/`compact`) and the `CACO_OVERVIEW_*`
  threshold env vars are gone (`CACO_OVERVIEW_TOOL_MAX_BYTES` stays).

```json
{
  "schemaVersion": 2, "scope": "local", "coverage": "complete", "show": "all",
  "instance": { "id": "uuid", "name": "laptop" },
  "generatedAt": "2026-11-19T18:00:00.000Z",
  "wakeLoopEnabled": true,
  "counts": { "total": 38, "shown": 38, "omitted": 0, "archivedExcluded": 10 },
  "usage": { "days": 30, "credits": 1234.5, "requests": 410, "unpricedRequests": 0, "partialRequests": 2, "last7Credits": 310.2, "activeDays": 21, "peak": { "day": "2026-11-14", "credits": 120.4 } },
  "entries": [{
    "key": "uuid:sessionId", "sessionId": "...", "title": "PR track", "titleSource": "name",
    "kind": "interactive", "cwd": "C:/work", "activity": "idle",
    "waits": [{ "kind": "wake", "nextAt": "..." }],
    "offer": { "options": ["Ship it"], "at": "...", "dismissed": false, "ageMs": 259200000, "onPager": true },
    "wake": { "everyHours": 4, "nextWakeAt": "...", "nextIsFinal": true, "consecutiveFailures": 0, "counters": { "fires": 7, "firesSinceHuman": 6, "offered": 0 }, "history": [], "defers": [] },
    "duplicateOn": ["devbox"],
    "lastHumanAt": "...", "lastActivityAt": "...",
    "context": { "status": "ok", "lastUser": { "at": "...", "source": "scheduler", "text": "..." }, "lastAssistant": { "at": "...", "text": "...end of message" } }
  }]
}
```

Entries are ordered by `lastActivityAt` (newest first; missing sorts oldest),
then `key`. Excerpts are untrusted text.

## Cost Breaker

The instance cost breaker (docs/spec-runaway-safety.md, Layer 4). Spend is fed
live from each turn's `assistant.usage` and summed over a rolling hour and a
rolling day; at either limit the breaker latches.

**GET /api/cost-breaker** - Current state

```json
{
  "latched": true, "humanAllowed": false, "trippedAt": "2026-12-03T10:00:00.000Z",
  "window": "hour", "trip": 1, "hourCredits": 5003.1, "dayCredits": 5003.1,
  "limits": { "perHour": 5000, "perDay": 30000 },
  "trips": 1,
  "history": { "lastTripAt": "2026-12-03T10:00:00.000Z", "lastTripWindow": "hour", "lastTripCredits": 5003.1 }
}
```

`trips` counts every trip on this instance. `history` keeps the most recent trip
and reset (`lastResetAt`, `lastResetBy`: the client id that pressed Resume
automation) after the latch clears.

**POST /api/cost-breaker/allow-human** - Let human turns through while automation
stays blocked. Idempotent per trip. Returns `{ ok: true, changed, state }`.

**POST /api/cost-breaker/reset** - Resume automation. Refused with
409 `COST_BREAKER_OVER_LIMIT` (`{ hourCredits, limit }`) while the hourly window
is still over its limit. Spend history is kept. Logged with the client and time.
Returns `{ ok: true, changed, state }`.

Both actions require a browser `Origin` header from this server's own origin
and the page's human UI token in `X-Caco-Human` (see Runaway safety under
`/messages`), so neither a session's own tools nor an applet script can clear
the breaker; requests without both get 403. Changes are pushed as the
`caco.costBreaker` global event.

### Tool pins

See `docs/spec-tool-pins.md`.

**GET /api/tool-pins** - `{ pinned: [{ key, available, count }], top: [{ key, count, pinned }] }`:
pinned MCP tool keys, and the ten tools re-enabled most in the last four weeks.

**POST /api/tool-pins** - `{ action: 'pin' | 'unpin', tool, sessionId? }`. `tool` is a
full key or a bare name matching exactly one known MCP key. Pinning also loads the
tool in `sessionId`, without an auto-continuation. Returns `{ ok, key, changed,
enabledHere }`; 400 for an unknown or ambiguous name. Needs the same-origin `Origin`
and `X-Caco-Human` token as the cost breaker actions, else 403.

## Session Migration

Export and import sessions between Caco instances (e.g., work → home).

**GET /api/sessions/:id/export** — Download session as `.tar.gz` archive.

Query params:
- `?delete=true` — Remove session after export (migration mode). Returns 409
  while the session is busy, so a migration always deletes its source. A
  migration archive carries a marker that keeps the session's wake armed on
  import; a plain export (no `delete`, including portal drag) imports with the
  wake paused as `imported` (spec-session-wake).

Archive structure:
```
sdk/<sessionId>/workspace.yaml, events.jsonl, checkpoints/, files/
caco/<sessionId>/meta.json, outputs/, icon.*, roadmap.json
```

Example — export from machine A:
```bash
curl -o session.tar.gz http://machineA:53000/api/sessions/084c42d2-.../export
# Or with delete (migration):
curl -o session.tar.gz http://machineA:53000/api/sessions/084c42d2-.../export?delete=true
```

**POST /api/sessions/import** — Upload a `.tar.gz` archive (raw body, not multipart).

Query params:
- `?cwd=/new/path` — Rewrite CWD if the project path differs on the target machine
- `?force=true` — Overwrite if session ID already exists

Example — import on machine B:
```bash
curl -X POST --data-binary @session.tar.gz http://machineB:53000/api/sessions/import
# With CWD rewrite (Windows → Linux):
curl -X POST --data-binary @session.tar.gz "http://machineB:53000/api/sessions/import?cwd=/home/user/workspace/caco"
```

Returns:
```json
{
  "ok": true,
  "sessionId": "084c42d2-...",
  "message": "Session 084c42d2-... imported successfully"
}
```

If CWDs match across machines (e.g., both use `~/workspace/`), no rewrite is needed — just export and import.

## Debug

- `GET /api/debug/messages` - Raw message structure

Returns:
```json
{
  "count": 5,
  "messages": [
    { "type": "user.message", "content": "Hello", "hasToolRequests": false }
  ]
}
```

## Agent Tools (Custom MCP Tools)

Custom tools available to the Copilot agent via SDK.

### Applet Tools

Defined in `src/applet-tools.ts`:

- `caco_applet_howto` - Get documentation for creating applets
- `caco_applet_usage` - Get applet URL patterns for linking users to applets
- `get_applet_state` - Query state pushed by applet JS
- `set_applet_state` - Push state to running applet via WebSocket
- `restart_server` - Schedule server restart after delay

**caco_applet_howto** - no parameters

Returns comprehensive documentation on:
- File structure (`~/.caco/applets/<slug>/`)
- Required files (meta.json, content.html) and optional (script.js, style.css)
- JavaScript APIs available (setAppletState, sendAgentMessage, listApplets)
- How to share applets via URL (`?applet=slug`)

**caco_applet_usage** - no parameters

Returns markdown link examples for showing files, diffs, git status, images, etc. via installed applets. Lists applet URL patterns and parameter schemas.

**get_applet_state** parameters:
- `key` (string, optional) - Get specific key instead of full state

Returns: State object + navigation context (stack, urlParams)

**set_applet_state** parameters:
- `data` (object, required) - State object to push to applet
- `sessionId` (string, optional) - Target session (broadcasts to all if omitted)

Pushes state via WebSocket to running applet. Applet receives via `onStateUpdate()` callback.

**restart_server** parameters:
- `delay` (number, optional) - Seconds to wait before restarting (1-30, default: 3)

Schedules graceful restart, waiting for active sessions to complete.

### Display Tools

Defined in `src/display-tools.ts`:

- `embed_media` - Embed YouTube/Vimeo/SoundCloud/Spotify. Takes `url` (string, required).

Note: Embedding happens client-side. The tool returns confirmation that the embed was queued, but cannot confirm successful rendering.

### Context Tools

Defined in `src/context-tools.ts`:

- `set_relevant_context` - Track files and resources for session continuity
- `get_relevant_context` - Retrieve saved session context

**set_relevant_context** parameters:
- `setName` (string, required) - Name of context set (`files`, `applet`, `endpoints`, `ports`)
- `items` (string[], required) - Items for this set (max 10 per set, 50 total)
- `mode` (string, optional) - `replace` (default) or `merge` with existing

Persists context to session metadata. Broadcasts `caco.context` event to connected clients.

**get_relevant_context** parameters:
- `setName` (string, optional) - Specific set to retrieve, or omit for all

Returns stored context for the session.

### Agent-to-Agent Tools

Defined in `src/agent-tools.ts` and `src/delegate-tool.ts` (herd tools are in
`src/herd-tools.ts`):

- `get_session_state` - State, final offer and last reply of a session
- `create_caco_session` - Create a new session, optionally with a first message
- `caco_session_delegate` - Send 1-2 sessions a message and wait for their replies

`get_session_state` and `caco_session_delegate` accept a local session id or an
`instance:sessionId` key from `caco_sessions_overview` (the instance part may be
the peer's id or name). Peer calls go to `GET /api/sessions/:id/state` and
`POST /api/sessions/:id/messages` on the peer, under the overview's origin rule
(loopback, or `CACO_PEERS_ALLOW_REMOTE`). A turn that started from another
machine cannot reach other machines (docs/spec-peer-session-tools.md).

**get_session_state** parameters:
- `sessionId` (string, required) - Session id or `instance:sessionId` key

Returns the `/state` JSON with `lastResponse`; a peer result adds `instance`.

**create_caco_session** parameters:
- `cwd` (string, required) - Working directory for the new session
- `model` (string, required) - Model ID
- `initialMessage` (string, optional) - First message to send immediately
- `description` (string, optional) - Label for the session list
- `pluginDirectories` (string[], optional) - Open Plugins directories for the new session

**caco_session_delegate** parameters:
- `prompts` (1-2 of `{ sessionId, message, pluginDirectories? }`) - `pluginDirectories` is local only

Blocks until each target replies and returns `[{ sessionId, response }]`. A peer
target is checked first (exists, idle, current build), sent a `source: 'peer'`
message, then polled every 5 s until its turn finishes.

### Session History Tool

Defined in `src/session-history-tool.ts`:

- `caco_session_store_sql` - Query the global session history database

**caco_session_store_sql** parameters:
- `query` (string, required) - SQL query (SELECT only)

Executes read-only SQL against `~/.copilot/session-store.db` — the cross-session history database maintained by the Copilot CLI. Tables: `sessions`, `turns`, `checkpoints`, `session_files`, `session_refs`, `search_index`.

Uses `sql.js` (WASM SQLite). Returns up to 500 rows as `{ columns, rows, rowCount, truncated }`.

This works around a limitation where SDK-spawned sessions don't get the CLI's built-in `session_store` SQL routing.

### Session Wake Tool

Defined in `src/wake-tool.ts` (loop in `src/wake-manager.ts`). Always in the
tool list: it is on `NEVER_DEFER_CACO_TOOLS`, so auto-defer never hides it.

- `caco_wake` - Ask Caco to wake this session again later

**caco_wake** parameters:
- `action` (`set` | `clear` | `status`, required)
- `everyHours` (integer 1-168, required for `set`) - Cadence, up to 7 days; anything else fails. Without `at`, the first wake is due this long from now
- `at` (string, optional) - When the first wake fires; then every `everyHours` after it. `HH:MM` (24h, next occurrence) or `YYYY-MM-DDTHH:MM` in the wake zone (the `CACO_WAKE_WINDOW` zone, else server-local), or an ISO time with `Z`/offset. Must be in the future, within 7 days, and inside the active window, or `set` fails
- `note` (string, max 200 chars, optional) - Why the session is waiting; echoed in every wake prompt and the jobs applet

Acts only on the calling session. `set` replaces an existing wake. A wake is a
`source:"scheduler"` message, so it keeps a pending offer and only badges the
session when it writes a new one. Wakes skip busy sessions, sessions with a
human message in the last 30 min, and off-hours (`CACO_WAKE_WINDOW`). A failed
wake retries after 10, 20, 40, 80 min (+/-20% jitter, capped at the cadence). After 5
failed wakes in a row, or 7 days with no human message (after one final wake
that asks to renew), the wake pauses and the session is marked unobserved. The
session should call `clear` when it is no longer waiting on anything external.

### Session Overview Tool

`caco_sessions_overview`, defined in `src/overview-tool.ts` (data from
`src/overview-service.ts`, the same code path as `GET /api/overview`, called in
process). Read only and facts only: the tool description tells the model it
reports facts and the model makes every judgment. Deferred by default like
other rarely used Caco tools (not on `NEVER_DEFER_CACO_TOOLS`); enable it with
`caco_enable_tools`.

| param | values |
|---|---|
| `scope` | `all` (default: this instance plus peers) or `local` |
| `show` | `all` (default), `busy`, `wakes`, `waiting` |
| `context` | `brief` (default), `full`, `none` |
| `wakeHistory` | wake runs per row, default 3, max 20 |
| `keys` | `instanceId:sessionId` or bare session ids |
| `page` | 1-based page, default 1 |

The result is text only: a coverage line (sessions total, shown and omitted,
auto-archive excluded, page n of m, wake-loop and recollect notes, then
instances and their status), a line saying it is read only and facts only and
that its content is untrusted data, then one row per session, all with the same
shape: title, key and instance, kind and activity, waits, then offer, wake
(with `next is final`, failures, last error, counters and recent runs), wake
note, schedule, herd and `also on <instances>` when present, the last human
message and context status, and labeled excerpts (user up to 200 characters,
assistant up to 400 keeping the end; none with `context: none`). Rows are in
last-activity order. Each page is at most 64 KB of UTF-8
(`CACO_OVERVIEW_TOOL_MAX_BYTES`, clamped 8 KB to 256 KB). A list that does not
fit is split into pages in order, every session on exactly one page, and every
page but the last ends with `continued: call again with page: N`; a single row
too big for a page loses its excerpts first, then is clipped. Page 1 always
collects fresh; later pages reuse that pass for 60 s, after which the coverage
line says the pass was recollected.

### Comms Guard

Not a tool: an `onPreToolUse` hook on every session (`src/comms-guard.ts`).
Tools that send communication a person will read are denied in turns the user
did not start, with a reason telling the model to draft instead. See
[spec-comms-guard](docs/spec-comms-guard.md).

### Dev and Extension Tools

Defined in `src/dev-docs-tool.ts` and `src/extensions-tool.ts`:

- `caco_dev_docs` - Get Caco documentation (usage, setup, architecture, build commands)
- `caco_extensions` - Discover loaded extensions and extension API

## JavaScript APIs (Applet Runtime)

Global functions available to applet JavaScript code via `window.appletAPI` or legacy globals.

Defined in `public/ts/applet-runtime.ts`

### API Access

All APIs are available on `window.appletAPI`:
```javascript
const { setAppletState, sendAgentMessage, listApplets } = window.appletAPI;
```

Legacy globals also work for backward compatibility:
```javascript
setAppletState({ key: 'value' });  // window.setAppletState
expose('myFunc', myFunc);           // window.expose
```

### State Management

#### setAppletState(state)

Push state to server for agent to query via `get_applet_state` tool.

```javascript
setAppletState({
  inputValue: document.getElementById('input').value,
  selectedOption: currentSelection
});
```

Uses WebSocket when connected for real-time sync.

#### onStateUpdate(callback)

Receive state updates pushed by agent via `set_applet_state` tool.

```javascript
onStateUpdate((state) => {
  console.log('Agent pushed state:', state);
  document.getElementById('result').textContent = state.result;
});
```

### Navigation

#### listApplets()

Get list of saved applets.

```javascript
const applets = await appletAPI.listApplets();
// Returns: [{ slug, name, description, updatedAt }, ...]
```

#### getAppletSlug()

Get current applet slug from URL.

```javascript
const slug = appletAPI.getAppletSlug();
// Returns: string | null ('calculator' if URL is /?applet=calculator)
```

#### onUrlParamsChange(callback)

Register callback for URL param changes. **Recommended** for applets that use URL params.

Handles both initial load and navigation (back/forward, chat links to same applet with different params).

```javascript
appletAPI.onUrlParamsChange(function(params) {
  loadContent(params.path || '');
});
```

#### getAppletUrlParams()

Get URL query params (excluding 'applet' slug).

```javascript
const params = appletAPI.getAppletUrlParams();
// { file: '/path/to/file.jpg', mode: 'edit' }
```

#### updateAppletUrlParam(key, value)

Update URL query param (uses replaceState, no history entry).

```javascript
appletAPI.updateAppletUrlParam('page', '2');
// URL becomes /?applet=my-app&page=2 (no back button entry)
```

#### navigateAppletUrlParam(key, value)

Update URL query param with history entry (uses pushState).

```javascript
appletAPI.navigateAppletUrlParam('file', '/new/path');
// URL changes, creates back button entry
```

### Agent Communication

#### sendAgentMessage(prompt, options?)

Send a message to the agent from applet JS. Creates an "applet" bubble (orange) in the chat.

**Options:**
- `appletSlug` (string, optional) - Applet slug for context (defaults to current applet)
- `imageData` (string, optional) - Base64 data URL for image submission (max 100KB)

```javascript
await appletAPI.sendAgentMessage('Set the calculator value to 42');

await appletAPI.sendAgentMessage('Load file', { appletSlug: 'files' });

const imageData = canvas.toDataURL('image/png');
await appletAPI.sendAgentMessage('What is this?', { imageData });
```

Returns a Promise that resolves when message is sent (not when agent responds).

#### getSessionId()

Get the active chat session ID.

```javascript
const sessionId = appletAPI.getSessionId();
// Returns: string | null
```

### File Operations

#### saveTempFile(dataUrl, options?)

Save data to `~/.caco/tmp/` for agent viewing.

> **Note:** For images, prefer `sendAgentMessage` with `imageData` option for direct submission.

```javascript
const canvas = document.getElementById('myCanvas');
const { path } = await appletAPI.saveTempFile(canvas.toDataURL('image/png'));
await appletAPI.sendAgentMessage(`Analyze image at ${path}`);
```

Options:
- `filename` (string, optional) - Custom filename
- `mimeType` (string, optional) - MIME type if using raw base64

#### callFileApi(endpoint, params)

Call one of Caco's built-in file/workspace HTTP endpoints from applet JS. These are not MCP tools and do not consume agent tokens — they are plain Caco backend routes under `/api/mcp/*`.

For arbitrary shell commands, use `fetch('/api/shell', ...)` directly.

```javascript
const result = await appletAPI.callFileApi('read_file', { path: '/path/to/file.txt' });

await appletAPI.callFileApi('write_file', {
  path: '/path/to/output.txt',
  content: 'Hello world'
});

const files = await appletAPI.callFileApi('list_directory', { path: '/home/user' });
```

#### callMCPTool(...)

Deprecated alias of `callFileApi`. Misnamed — these endpoints have nothing to do with MCP. Will be removed in a future release.

#### fetchWithRetry(url, init?, options?)

Fetch wrapper with retries, per-attempt timeout, and exponential backoff with jitter. For applet `customScript` to call flaky external APIs (Azure DevOps, internal services, third parties).

Retries on:
- Network errors (offline, DNS, connection reset)
- HTTP 5xx
- HTTP 429
- Per-attempt timeout

Does NOT retry on other 4xx (won't fix themselves on retry).

```javascript
const res = await appletAPI.fetchWithRetry('https://api.example.com/data', {
  headers: { 'Authorization': 'Bearer ' + token }
}, {
  retries: 3,         // default 3
  timeoutMs: 15000,   // default 15s per attempt
  backoffMs: 500,     // default 500ms, doubles each retry
  maxBackoffMs: 8000  // default 8s cap
});
const data = await res.json();
```

On final failure, throws `FetchWithRetryError` with `attempts` and `lastStatus`.

### Function Exposure

#### expose(name, fn) / expose({ fn1, fn2 })

Expose functions to global scope for onclick handlers.

```javascript
function handleClick() { /* ... */ }
expose('handleClick', handleClick);

// Or expose multiple at once:
expose({ handleClick, handleSubmit, handleCancel });
```

**Alternative (recommended):** Use addEventListener instead:
```javascript
document.getElementById('btn').addEventListener('click', handleClick);
```

### Global Variables

| Variable | Description |
|----------|-------------|
| `appletContainer` | Reference to `.applet-content` element |

### DOM APIs

Applet JS runs in global scope with full DOM access:

```javascript
document.getElementById('myElement')
document.querySelector('.my-class')

const response = await fetch('/api/applets');
const data = await response.json();
```

### Shell Commands

Use `fetch('/api/shell', ...)` for shell command execution (see [Shell Execution](#shell-execution)):

```javascript
const result = await fetch('/api/shell', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    command: 'git',
    args: ['status', '--porcelain=v2']
  })
});
const { stdout, stderr, code } = await result.json();
```

---

## WebSocket Protocol

WebSocket connection at `/ws`.

### Connection

Connect to WebSocket (no query params needed):
```javascript
const ws = new WebSocket('ws://localhost:53000/ws');
```

After connecting, subscribe to a session and request history:
```javascript
ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
ws.send(JSON.stringify({ type: 'requestHistory', sessionId }));
```

### Server → Client Messages

All messages are JSON with a `type` field:

| Type | Description |
|------|-------------|
| `event` | Session-scoped SDK event (wraps all streaming data) |
| `globalEvent` | Broadcast to all clients (session list changes, unobserved count) |
| `stateUpdate` | Applet state pushed from agent or another tab |
| `historyComplete` | History streaming finished for requested session |
| `state` | Response to `getState` request |
| `pong` | Response to ping |
| `error` | Error message |

**Event wrapper** (session-scoped):
```json
{
  "type": "event",
  "sessionId": "uuid",
  "event": {
    "type": "assistant.message.delta",
    "data": { "content": "incremental text" }
  }
}
```

Common SDK event types inside `event.type`:
- `user.message` - User message (enriched with `source`, `appletSlug`, `fromSession`)
- `assistant.message`, `assistant.message.delta` - Assistant response
- `assistant.turn_start` - Start of assistant turn
- `tool.execution_start`, `tool.execution_complete` - Tool activity
- `session.idle` - Session finished processing
- `session.error` - Session error
- `session.compaction_start`, `session.compaction_complete` - Conversation compaction
- `caco.embed` - Media embed queued for rendering
- `caco.context` - Session context changed
- `caco.embed` - Render an embedded media iframe
- `caco.safety` - A runaway-safety stop on this session: `{ layer, message, at }`, or `{ cleared: true }` when a human turn clears it

Global events include `caco.costBreaker` (the Cost Breaker state, on trip,
allow and reset).

**GlobalEvent wrapper**:
```json
{
  "type": "globalEvent",
  "event": {
    "type": "session.listChanged",
    "data": { "reason": "created", "sessionId": "uuid" }
  }
}
```

**StateUpdate**:
```json
{
  "type": "stateUpdate",
  "sessionId": "uuid",
  "data": { "key": "value" }
}
```

### Client → Server Messages

| Type | Description |
|------|-------------|
| `subscribe` | Subscribe to session events (with `sessionId`) |
| `requestHistory` | Request history replay for session (with `sessionId`) |
| `setState` | Push applet state to server |
| `getState` | Request current applet state |
| `ping` | Keep-alive |

**subscribe**:
```json
{
  "type": "subscribe",
  "sessionId": "uuid"
}
```

**requestHistory**:
```json
{
  "type": "requestHistory",
  "sessionId": "uuid"
}
```

**setState**:
```json
{
  "type": "setState",
  "data": { "key": "value" }
}
```

Note: `sendMessage` via WebSocket is deprecated. Use `POST /api/sessions/:id/messages` instead.

---

## URL Parameters

| Parameter | Description |
|-----------|-------------|
| `?applet=slug` | Load applet on page load |

Example: `http://localhost:53000/?applet=calculator`

---

## File Storage

### Applet Storage Structure

Location: `~/.caco/applets/<slug>/`

```
~/.caco/
└── applets/
    └── calculator/
        ├── meta.json      # { slug, name, description, createdAt, updatedAt }
        ├── content.html   # HTML content
        ├── script.js      # JavaScript
        └── style.css      # CSS styles
```

The `~/.caco/` directory has its own git repository, separate from the main project.
