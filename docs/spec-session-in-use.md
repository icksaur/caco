# Sessions Open in Another App

Caco lists Copilot sessions created by other apps (VS Code, the Copilot CLI). Today
Caco also attaches to and sends into them while the other app still holds the session.
Both apps then write one history, neither streams the other's turn, and VS Code only
shows Caco's messages after a restart. This spec makes Caco refuse to attach a session
another app holds, says so in the chat, and lets the user take over on purpose by
sending again.

## Goals

- **Show where a session comes from.** A session created by another app carries a
  small client tag ("VS Code", "CLI") in the session list, where the age is today.
- **Do not hijack by accident.** Caco never attaches a session another app holds
  unless the user explicitly takes it over.
- **Say it in the chat.** The refusal renders as a message in the conversation, styled
  like other in-chat errors, so the user can read it at their own pace. A toast alone
  is not enough.
- **Keep the user's text.** A refused prompt is never lost.
- **Take over by sending again.** Sending again from the tab that saw the warning,
  within a short window, proceeds knowingly, as Caco does today.
- **File VS Code and CLI sessions once.** A VS Code or Copilot CLI session Caco
  discovers in the root is moved to a `VS Code` or `Copilot CLI` folder one time. If
  the user moves it back out, it stays out.

Non-goals: syncing live streaming or history between two apps holding a session;
detecting another app attaching later, while Caco already holds the session; moving a
session another app holds.

## Design

### The signal (from the runtime)

The Copilot runtime records exclusive use per process: each process that holds a
session writes `inuse.<pid>.lock` in the session folder, and every `session.start` and
`session.resume` event carries `alreadyInUse: boolean` ("whether the session was
already in use by another client at resume time"). Verified on session `936137d0`: VS
Code created it with `alreadyInUse: false`; Caco's resume at 17:29:13Z recorded
`alreadyInUse: true` because VS Code still held it. The SDK also exposes
`rpc.sessions.releaseLock({ sessionId })` ("releases the in-use lock held by this
process").

`workspace.yaml` carries `client_name`: `sdk` for Caco-created sessions, `github/cli`
for the Copilot CLI, `vscode-agent-host` for VS Code. It names the client that created
or last resumed the session, so Caco records the first non-Caco value it sees rather
than reading it live.

### Where the check lives: the attach transaction

Clicking a session in Caco already attaches it (`POST /resume` -> `switchSession` ->
`resume`), and so do `reloadHistory`, cold-recovery resumes inside `dispatchMessage`,
auto-continue and retries, skill and agent lookups, and the pending startup resume. A
check only in the message route would never see a fresh resume. So the check lives in
the one place every path goes through: `SessionManager._doResume`, inside the
per-session resume lock, **before** the handle is published to `activeSessions`.

Every cold attach carries an intent:

- `view` (opening a chat, history reload): may never take over.
- `send` (a human message): may take over only with a valid take-over token.
- `automation` (wake, herd, agent, peer, applet, skill, auto-continue, retry): may
  never take over.

Internal continuations reuse an already-admitted handle; if they must cold-resume
again, they re-check with intent `automation`.

### Observing `alreadyInUse`

After `resumeSession` resolves and **before** the handle is published, `_doResume`
awaits `session.rpc.metadata.snapshot()` and reads `alreadyInUse` ("true when the
session was detected to be in use by another process at construction time. Local
consumers may surface a confirmation prompt before fully attaching"). That is an
awaited, per-attempt verdict, unlike a notification whose arrival time is not
guaranteed.

- `true`: in use elsewhere.
- `false`: free.
- The snapshot call throws: unknown. The session is left unattached (released as on a
  refusal) and the caller gets a retryable error. Unknown never grants admission.
- The snapshot succeeds but has no `alreadyInUse` field (an older runtime): treated as
  free, logged once per session. This is the only fail-open case and is tied to the
  runtime not supporting the field.

The `session.resume` event's own `alreadyInUse` (via `onEvent`) is logged for
diagnostics only and never decides admission.

### Admission is per request

The resume lock serializes attaches, but authority is per request. Each caller
acquires the per-session lock in turn and, after acquiring it, re-checks
`activeSessions`: if another request already attached (admitted) the session, it
reuses that handle; otherwise it runs its own resume and snapshot with its own intent.
A `send` request's token is consumed only when that request turns an otherwise
refused attach into an admitted one. A view queued behind a token send therefore sees
the admitted session; a token send queued behind a refused view runs its own attach and
takes over.

### Unadmitted sessions are never repaired or recreated

`_doResume` has recovery paths that can mutate a session before a verdict exists: the
missing-journal branch that recreates the session with the same id, and recoverable
resume errors that rewrite or repair the journal. Same-id recreation is allowed only
for a session positively identified as Caco-owned (Caco meta exists and
`originClient` is unset and `workspace.clientName` is `sdk` or absent), and only when
a runtime lock check proves it free: the session folder lists, and no running process
other than Caco or its runtime holds an `inuse.<pid>.lock` (a folder that cannot be
listed is a retryable error, a live foreign lock a refusal). The recreated handle then
goes through the same snapshot admission as a resume before it is published. Journal
repair for a failed resume (which has no verdict) runs only for a Caco-owned session,
under the maintenance claim, after a fresh runtime lock check right before the write;
a failed lock lookup, a live foreign lock or a held claim surfaces the repairable error
instead.

### Refusal: release and keep the session unattached

When in use elsewhere and the intent may not take over:

1. Caco releases its claim: `rpc.sessions.releaseLock({ sessionId })`, then
   `session.disconnect()`, both awaited. If either fails, the session is still not
   published and is marked `heldElsewhere` with the handle and what is left to clean
   up; the error is logged. Every later attach retries that cleanup first. Once it
   succeeds the mark is cleared and the attach is checked as usual; until then only a
   human send with a valid token re-attaches it.
2. The handle is never published to `activeSessions`. Concurrent callers waiting on
   the same resume lock get the same refusal.
3. `_doResume` throws `SessionInUseError { client?: string }`.

The resume itself may append a `session.resume` event and touch metadata; no user turn
is ever sent or appended.

How each caller surfaces it:

- `/resume` (opening a chat): the tab's server-side selection is committed to the
  requested session independently of the SDK attach, and the route returns the normal
  resume payload plus `heldElsewhere: { client }`. History is streamed from disk as
  today (`requestHistory` already reads `events.jsonl`), and the chat shows the in-chat
  notice after history loads. The session is viewable, not attached.
- `POST /messages`, human, no valid token: `409 { error, code: 'SESSION_IN_USE', client,
  takeoverToken }`. The `error` text: "This session is open in another app (VS Code).
  Caco did not send your message. Close it there, or send again to take it over in
  Caco." With no known client: "another app". The token is one-use, bound to the
  session, valid 2 minutes.
- Automation sends: 409 `SESSION_IN_USE` with no token.
- Cold recovery inside `dispatchMessage`: `session.error` with `restorePrompt: true` and
  `code: 'SESSION_IN_USE'`.

### Taking over

The client keeps the `takeoverToken` for that session, in memory in that tab, and sends
it with the next human send to that session (`takeover: <token>` in the body). The
server validates and reserves it under the session's resume lock, before the SDK is
touched, and consumes it only at admission (an attach that turns out free, or fails,
returns it unused); a missing, expired, reused or wrong-session
token is ignored and the send is checked as usual. Automation can never mint or present
a token. So the UX is still "send again", but only the tab that saw the warning can take
over. With a valid token, `_doResume` keeps the attach despite `alreadyInUse` and clears
`heldElsewhere`.

### Automation outcomes

- Wakes: `SESSION_IN_USE` skips this occurrence. The wake advances to its next slot with
  `lastResult: 'skipped'` and reason "open in another app". It is not a failure and does
  not retry the same slot (unlike `SESSION_BUSY`). A skipped final occurrence expires
  the wake (`pausedReason: 'expired'`) as a fired final wake would.
- Herd notifications to a session held elsewhere are dropped with a log line.
- Peer delegation returns the 409 body (`error`, `code`, `client`) to the caller.

### In-chat notice and prompt restore (client)

- Precedent: `session.error` already renders in the chat as an `assistant-activity`
  block, "Error: <message>" (`dom-regions.ts` 'session.error'), styled like tool
  output. The client renders the notice from the HTTP response (or the `/resume`
  payload) with `renderEvent({ type: 'session.error', data: { message } })`, not from a
  WebSocket event, so event ordering and the stale-error filter do not matter.
- If the target session is not on screen when the 409 arrives, the notice is queued
  for that session and rendered when it is next shown.
- Prompt restore: the raw draft (before trimming) is captured per request at send
  time. On `SESSION_IN_USE` it is restored to that session's input if the input is
  empty or still holds the sent text; if the user has typed something newer, the newer
  draft is kept and the original is appended below it after a blank line. Only a
  composer bound to that session is written; otherwise the text is merged into that
  session's draft cache and saved as its persisted draft, so navigation or a reload
  does not misplace or lose it. Busy is
  cleared and the form re-enabled as on any failed POST.
- A toast may accompany the notice, never replace it.

### Session list: client tag instead of age

- The age in row 1 (`.session-age`, `session-panel.ts` ~789-794) is removed.
- In its place, when the session's origin client is known and is not Caco, a tag
  shows: `VS Code` for `vscode-agent-host`, `CLI` for `github/cli`, else the raw name
  trimmed to 16 characters. Tooltip: "Seen in <client>. Caco will not attach while that
  app has it open." ("Seen in", because `client_name` records the last client, not
  provably the creator.)
- Origin: `SessionWorkspace` gains `clientName` (from `client_name`). The list item
  shows `originClient` from Caco meta only; it never reads `workspace.clientName` live,
  so a tag cannot appear and then vanish after a resume rewrites the workspace.
- The pin glyph stays at the far right. The pager is unchanged.

### First sighting: record the origin, file client sessions once

`_discoverSessions` (`src/session-manager.ts` ~938) already reads each session's
`workspace.yaml` on every scan (startup, `refreshCache`, imports). Right after that
read, for a session whose Caco meta has no `originClient`, or no `clientFiled` yet:

1. If `workspace.clientName` is present and is not `sdk`, set meta `originClient` to
   it if unset (write-once).
2. In the same meta write, if `clientFiled` is unset, set it, and when the session has
   no folder (it is in the root) file it into its client folder: `VS Code` for
   `vscode-agent-host`, `Copilot CLI` for `github/cli`. `clientFiled` is the one-time
   marker: once set, the scan never files the session again.

So:

- A session already in any folder (a user folder, a pin glyph, auto-archive) is never
  moved; it still gets `originClient`.
- A user who moves a filed session back to the root keeps it there: `clientFiled` is
  set, so the scan never files it again.
- Rollout of CLI filing (Dec 2026): CLI sessions recorded before it existed have
  `originClient` but no `clientFiled`, so each gets its one filing on the next scan. A
  VS Code session recorded before `clientFiled` existed already had its one filing, so
  it is marked filed and not moved (one in the root was moved back by the user).
- The write is one `updateSessionMeta` per session, until `clientFiled` is set. A scan
  that finds both already set does no write.
- A session Caco created itself (`sdk`) never gets `originClient` and is never touched.
- A session under a maintenance claim is skipped by the scan, as today, and is handled
  on a later scan.
- The first-sighting write runs per session in its own try/catch. Missing meta is
  created; corrupt meta (`updateSessionMeta` returns false) or a write error is logged
  and the session is still registered; origin and filing count as recorded only after
  the combined write succeeds, so a failed write is retried on the next scan.
- Recording before attach: `_doResume` also runs the first-sighting step (record
  `originClient` from `workspace.yaml`) before calling `resumeSession`, so a session
  that appears between scans is recorded before a Caco resume can rewrite
  `client_name`. Filing into a client folder happens only in the discovery scan. If that
  write fails for a foreign workspace, the attach stops with a retryable error rather
  than resume and risk losing the origin.

### Foreign sessions are never auto-archived

Today the auto-archive reaper (`src/session-archive-reaper.ts`) skips sessions without
Caco meta, which is what has kept foreign sessions safe. The first-sighting write
creates meta for them, so the reaper must exclude foreign sessions explicitly: any
session whose meta has `originClient` is never auto-parked, never reaped, and is
skipped in the staged-session recheck under the maintenance claim. Auto-park and that
recheck also refuse a session whose `workspace.yaml` currently names a client other
than `sdk`, covering one whose `originClient` write has not landed. A user may still
archive one by hand.

### Transfer

Session export and import (`src/routes/sessions.ts`) and archive files
(`.caco-session.tar.gz`, manual and automatic, via `exportToFile`) copy the SDK
directory through one filtered copy. They exclude `inuse.*` files on both sides
(including legacy archives), so a lock never travels to another machine.

## Invariants

- I1. A refused attach sends and appends no user turn.
- I2. After a refusal the session is not in `activeSessions`, and Caco has released its
  lock or marked the session `heldElsewhere`.
- I3. Every cold attach goes through the check; no path publishes a handle first.
- I4. Only a human send presenting a valid one-use token takes over; automation and
  view never do.
- I5. A session Caco already holds is never refused by this check.
- I6. A refused human prompt is never lost: restored, or appended under a newer draft.
- I7. Caco files a session into its client folder (`VS Code`, `Copilot CLI`) at most
  once, only from the root, only on the scan that sets `clientFiled`.
- I8. An unknown in-use verdict never admits an attach.
- I9. A session with `originClient` is never auto-parked or reaped.

## Considerations

- The check is at attach time, so a session Caco has open stays usable even if VS Code
  opens it afterwards; VS Code already warns in that direction.
- Tokens are in memory; a server restart drops them and the next send re-checks.
- Opening a held session in Caco costs one resume plus release; A8 measures it on a
  large history. If slow, a later change can make cold viewing disk-only.
- Older runtimes without `alreadyInUse` behave as today (unknown means free).

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| A path attaches without the check | Check inside `_doResume` under the resume lock (I3, A2) |
| Concurrent send sees the handle before refusal | Handle published only after the check |
| Lock not actually released | `releaseLock` plus disconnect; `heldElsewhere` on failure; A8 two-process test |
| Flag fires for Caco's own stale lock after restart | A8 restarts Caco with its own session open |
| Take-over by a tab that never saw the warning | One-use token bound to the session, held by the warned tab |
| Prompt lost or clobbered | Raw draft per request; append under newer drafts |
| Wake loop re-attaching a held session | Skip the occurrence and advance the slot |

## Acceptance

- A1. Unit (session manager): `_doResume` with the snapshot reporting `alreadyInUse: true`
  and intent view, automation, or send without a token releases (releaseLock and
  disconnect), never publishes the handle, and throws `SessionInUseError`; with a valid
  token it publishes; a release failure
  marks `heldElsewhere`.
- A2. Unit: concurrent resumes of one held session all get the refusal;
  `dispatchMessage` cold recovery and auto-continue re-check as automation.
- A3. Unit (routes): `/resume` returns `heldElsewhere` and history still streams;
  `/messages` from a human returns 409 with a token; a send with that token proceeds
  and consumes it; a reused, expired, or other-session token is checked normally;
  automation gets 409 without a token; an already-active session is never checked.
- A4. Unit (client): a 409 `SESSION_IN_USE` renders the in-chat `session.error` block,
  restores the raw prompt with whitespace intact, keeps a newer draft and appends the
  original, queues the notice for a session not on screen, stores the token for the
  next send, clears busy, and re-enables the form.
- A5. Unit (automation): a wake skips and advances the slot with
  `lastResult: 'skipped'`; herd drops with a log; peer delegation passes the body
  through.
- A6. Unit (session list): no age element; `VS Code` / `CLI` / raw tag from
  `originClient`; no tag for Caco sessions; origin persisted on first sighting.
- A7. Unit (transfer): export and import omit `inuse.*`.
- A9. Unit (discovery): a root `vscode-agent-host` session gets `originClient` and
  folder `VS Code` on the first scan; after the user moves it to the root, later scans
  leave it there; a foldered or pinned VS Code session gets `originClient` but keeps
  its folder; a root `github/cli` session is filed into `Copilot CLI` once, including
  one recorded before CLI filing existed, while a VS Code session recorded earlier is
  not moved; an `sdk` session is untouched; a scan with `clientFiled` set writes nothing.
- A10. Unit (admission): the snapshot verdict decides (true refuses, false admits, a
  throwing snapshot leaves it unattached, a missing field admits and logs); a token
  send queued behind a refused view takes over and consumes its token; a view queued
  behind an admitted send reuses the handle; the missing-journal recreate and journal
  repair do not run for a foreign or unadmitted session.
- A11. Unit (reaper): a session with `originClient` is never parked or reaped,
  including one moved back to the root and one already staged.
- A12. Unit (discovery robustness): missing, corrupt, and unwritable meta on first
  sighting do not abort the scan; the session is registered and retried next scan.
- A13. Unit (`/resume`): a held session still becomes the tab's selection and returns
  the normal payload plus `heldElsewhere`.
- A8. Manual (two processes): with a chat open in VS Code, click it in Caco: history
  shows with the notice and Caco's lock file is gone; send: refused in chat, prompt
  restored; send again: proceeds. Restart Caco with one of its own sessions open, open
  it and send: not refused. Note the open-time cost on a large history.

## Plan

1. `SessionWorkspace.clientName`; first-sighting `originClient` and one-time
   `VS Code` filing in `_discoverSessions`; `originClient` on the list item. A9.
2. `_doResume` intent, snapshot verdict, per-request admission, release, `SessionInUseError`,
   `heldElsewhere`; thread intents through every caller. A1, A2.
3. Routes: `/resume` heldElsewhere; `/messages` 409, token, take-over; dispatch cold
   recovery; wake, herd, peer outcomes; transfer lock exclusion. A3, A5, A7.
4. Client: in-chat notice (including queued), raw-draft restore, token handling,
   heldElsewhere on open. A4.
5. Session list: remove age, add the tag and CSS. A6.
6. Docs: README (sessions from other apps), `API.md` (409 `SESSION_IN_USE`, `takeover`,
   `heldElsewhere`).
7. Manual A8.

## Rationale

The runtime already decides "in use by another client" and records it on every resume,
so Caco reads that verdict instead of inventing a lock protocol. Opening a chat already
attaches, so the check sits in the single attach transaction every path shares, before
a handle becomes usable. Rendering the refusal from the response through the existing
`session.error` block reuses the in-chat error style, and a one-use token keeps
"send again" deliberate.

### Review (Sol, 2026-12-03)

Folded: check moved into the attach transaction with intents, because opening a chat
already attaches (1, 2); explicit `releaseLock` and `heldElsewhere` (3); per-attempt
`onEvent` instead of a disk tail, unknown fails open with a log (4); one-use token bound
to the warned tab (5); raw-draft restore that never clobbers a newer draft, and a queued
notice (6); wake skip-and-advance, herd and peer outcomes (7); lock files excluded from
transfer (8).

### Review round 2 (Sol, 2026-12-03)

Folded: foreign sessions excluded from auto-archive (1); admission from the awaited
`metadata.snapshot().alreadyInUse`, unknown never admits (2); no recreate or repair
before admission (3); per-request admission and token consumption (4); list tag from
meta only, recorded before attach, "Seen in" wording (5); `/resume` commits the
selection independently of attach (6); per-session failure isolation in the scan (7).
