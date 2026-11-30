# Restart Resume

## Goals

An agent developing Caco from inside Caco calls `restart_server` to load its
backend changes. Today that ends its work: the restart waits for every turn to
finish, the server comes back, and nothing prompts the caller again. Carl has
to type something to get it moving.

- `restart_server` takes an option to resume the caller after the restart.
- After the new server is listening, each session that asked gets exactly one
  prompt: "Caco server restarted. If you are seeing this, the restart was
  successful and you can continue work."
- It works for both restart paths: Caco spawning its own replacement, and a
  service manager (systemd) starting a fresh process.
- It never fires twice for one request, never fires long after the request, and
  cannot drive an unattended restart loop.

Non-goals: resuming a turn that was cut off mid-flight (restart already waits
for all turns to finish), resuming sessions that did not call the tool, and any
change to the wake scheduler.

## Design

### Why not the wake scheduler

The wake manager (`src/wake-manager.ts`) is the wrong vehicle. It skips a
session with a human message in the last 30 minutes (`WAKE_HUMAN_QUIET_MS`),
which is exactly the state a restart happens in. It only fires inside the
active window, its cadence is whole hours, and its index lives in session meta
with run history. A restart resume is a one-shot, seconds after boot, that must
fire regardless of window or recent human activity.

What is reused is the delivery: the same message-route POST the wake runtime
makes (`src/wake-runtime.ts`), with `source: 'scheduler'` and
`scheduleSlug: 'restart'`. That gives, for free:

- resume of an inactive session before dispatch (the route already does it);
- the `[scheduler:restart]` prefix, so the transcript shows where it came from;
- a pending offer is not cleared (scheduler messages keep it);
- `lastUsedAt` is not touched, so it does not count as human activity;
- observation semantics of a wake turn.

### Tool

`restart_server` (`src/applet-tools.ts`) gains `resume?: boolean`, default
`false`. Most callers restart only to apply an update and have nothing left to
do; an automatic extra turn would spend tokens for nothing. Agents developing
Caco itself pass `resume: true`. The handler already has `sessionRef`; when `resume` is true it calls
`requestRestart({ resumeSessionId: sessionRef.id })`.

The result text changes. With resume: "Server restart scheduled. End your turn
now; when the server is back this session will receive a message and can
continue." Without resume it keeps today's "This MUST be your final action."
The tool description gets one short line: "Set resume: true to be prompted
again after the restart, when you have more work to do (for example, testing a
change to Caco itself)." The unused `delay` parameter is left alone.

### Restart manager

`src/restart-manager.ts` keeps a `Set<string>` of session ids to resume,
filled by `requestRestart`. A session id that is not a valid session id
(`isValidSessionId`) is ignored. In `checkAndRestart`, after the idle checks
pass and before `onAllIdleCallback`, spawn, or exit, it writes the marker with
`writeResumeMarker` (below). A write failure is logged and the restart goes
ahead; losing the resume is better than refusing to restart.

`_resetForTest` clears the set.

### Marker

A new module `src/restart-resume.ts` owns the file
`STORAGE_ROOT/restart-resume.json` (`STORAGE_ROOT` from `src/storage-paths.ts`,
so `CACO_HOME` is honoured):

```json
{ "version": 1, "writtenAt": "2026-11-30T22:14:00.000Z", "fromPid": 1234,
  "sessions": [{ "id": "<uuid>", "chain": 1 }] }
```

- Written atomically (temp file plus rename), like other `.caco` stores.
- `chain` counts consecutive auto-resumed restarts for that session (see loop
  cap). It is computed and persisted at write time.
- Session ids are unique and valid; at most 20 entries, extra are dropped and
  logged.

Pure helpers, injectable for tests:

- `writeResumeMarker(ids, deps)`.
- `takeResumeMarker(deps)`: read, then delete, then validate. Delete happens
  before any prompt is sent, so a crash during delivery cannot repeat it.
  **Fail closed:** if the delete fails, it returns `[]` and logs, because a
  marker that cannot be removed would replay on every boot. Returns `[]` for
  a missing, unreadable, malformed, wrong-version, or stale file (`writtenAt`
  older than `RESUME_MAX_AGE_MS`, 10 minutes, or in the future by more than a
  minute). A malformed file is deleted too. Entries are re-validated and
  de-duplicated on read.

### Boot

In `server.ts`, right after `listen()` and **before** the other boot-time
producers (`scanHerdsOnBoot()`, `startWakeManager()`), `await
deliverRestartResume()`. Running first means a resume target is claimed (its
turn admitted) before a herd re-wake or a self-wake can occupy it and make the
resume POST fail as busy. The later producers then see the session busy and
defer as they already do. A herd parent may still act before its restarting
child finishes its resumed turn; that is the same as any child turn today.

Delivery takes the marker and, for each entry, POSTs
`/api/sessions/<id>/messages` on `SERVER_URL` with
`{ prompt: RESUME_PROMPT, source: 'scheduler', scheduleSlug: 'restart', notAfter }`.
Entries are sent one at a time:

- Each POST is bounded by `min(20 s, overall deadline, marker expiry)`, both
  as a client abort and as `notAfter`. The route refuses (410) a scheduler
  message whose `notAfter` has passed, checked on arrival and again after it
  resumes an inactive session, so a client that gave up cannot cause a late
  turn. `notAfter` on a non-scheduler message is a 400.
- The marker age is re-checked before every POST, so a slow earlier entry
  cannot push a later one past `RESUME_MAX_AGE_MS`.
- The whole delivery has a 60 s absolute deadline, after which the remaining
  entries are dropped and logged, and boot continues to start the other
  producers.
- A session whose meta write throws or returns false is left out; the others
  are still written.
- A non-2xx, timeout, or network error is logged and the next entry is tried.
  No retry: the marker is already gone, and a retry loop on a broken session
  is worse than a missed resume, which a human recovers from with one message.

Before posting, the session is skipped (logged) when it no longer exists or is
in the auto-archive folder.

### Capability boundary

The resume is a scheduler message, so its turn is not human-rooted
(`humanRooted: false` in the route). Guarded communication tools (comms
guard) stay restricted in that turn, as in any wake. This is intended: a
restart must not extend the human's authorization into an unattended turn. The
prompt says so, so the agent asks rather than tries:
"Caco server restarted. If you are seeing this, the restart was successful and
you can continue work. This turn is not human-initiated, so guarded
communication tools are unavailable until Carl sends a message."

### Loop cap

A session that restarts, is resumed, and restarts again forms a chain. Session
meta gains `restartResumeChain?: number`:

- At marker write time, `chain` is `(meta.restartResumeChain ?? 0) + 1`,
  and that value is persisted to meta **before** the session goes into the
  marker. The old server is idle at that point, so no resumed turn can race
  it. If the meta write fails (`updateSessionMeta` returns false), the session
  is left out of the marker: no counted chain, no resume.
- A human message clears it, in both accepted human paths of the route: the
  normal dispatch (`!source`, beside the `lastUsedAt` update) and the
  `mode: 'immediate'` steering path, which returns earlier.
- An undelivered resume (stale, dropped) leaves the chain one higher than the
  resumes actually received. That only makes the cap stricter, and the next
  human message resets it.

When `chain` would exceed `RESUME_MAX_CHAIN` (5), the session is not written
into the marker. The cap is checked when the tool is called too, so the result
can say so: "Auto-resume skipped: this session has restarted 5 times in a row
without a human message." The restart still happens.

### Configuration

Constants in `src/config.ts`: `RESUME_MAX_AGE_MS = 10 min`,
`RESUME_MAX_CHAIN = 5`, `RESUME_POST_TIMEOUT_MS = 20 s`,
`RESUME_DELIVERY_DEADLINE_MS = 60 s`, `RESUME_PROMPT`. No environment variables.

## Invariants

- A resume request produces at most one prompt, ever. The marker is deleted
  before the first POST, and nothing is delivered if the delete fails.
- No resume is sent from a marker older than `RESUME_MAX_AGE_MS`.
- Only sessions that called `restart_server` with resume enabled are prompted.
- The resume message is a scheduler message: it never clears a pending offer
  and never updates `lastUsedAt`.
- A resume failure never blocks or delays a restart, and never blocks boot.
- No session is auto-resumed more than `RESUME_MAX_CHAIN` times in a row
  without a human message. The count is persisted before the resume exists.
- Resume delivery runs before other boot-time producers and is bounded in
  time.
- A resumed turn is never human-rooted.

## Considerations

- **Two sessions request a restart.** The set holds both; the marker carries
  both; each gets one prompt. Order is insertion order.
- **The restart never happens** (a session stays busy forever). No marker is
  written, nothing changes. The request lives only in memory.
- **The replacement crashes on boot.** The marker stays. If Carl starts Caco by
  hand within 10 minutes, the resume fires then, which is still correct: the
  caller asked to continue once the server is back. Later than that it is
  dropped as stale.
- **Systemd path.** The process exits and systemd starts a new one; the marker
  on disk covers it. No dependence on `CACO_RESTART_HANDOFF`.
- **Restart requested by a peer-dispatched or herd child session.** It is a
  session like any other and is resumed the same way. The resume message is
  not routed back to the peer.
- **The caller session is the one open in Carl's browser.** The browser
  reconnects after the restart and shows the resume turn streaming, like any
  scheduler message.
- **`resume` omitted or false.** Today's behaviour exactly, and no extra turn.
- **A second restart request before the first fires.** Same set; requesting
  twice from one session yields one entry.

## Risks and Mitigations

- **Unattended restart loop burns credits.** Chain cap of 5 without a human
  message, enforced at marker write time.
- **Stale marker fires at a confusing moment.** 10 minute age limit, and the
  prompt text says what happened.
- **Marker parse bugs crash boot.** `takeResumeMarker` never throws; delivery
  has its own catch and a hard deadline, so boot always proceeds.
- **Marker cannot be deleted** (permissions, lock). Fail closed: no delivery.
- **Another boot producer takes the session first.** Resume delivery runs
  before herd and wake producers.
- **Agents keep treating restart as final.** Tool description and result text
  both say to end the turn and expect a resume.

## Acceptance

- Unit tests (`restart-resume.test.ts`): write then take returns the entries
  and removes the file; take on missing, malformed, wrong-version, stale, and
  future-dated files returns `[]` and leaves no file; a failed delete returns
  `[]`; duplicate and invalid entries are dropped on read; chain computation,
  persistence before marker write, meta-write failure excludes the session,
  and cap; 20-entry limit.
- Restart manager tests: a resume id is written before the exit/spawn handler
  runs; a write failure still restarts; duplicate ids collapse.
- Tool test: `resume` defaults to false and records nothing;
  `resume: true` records `sessionRef.id`; cap message appears at chain 5.
- Delivery test with injected fetch, clock, and meta: one POST per entry with
  `source: 'scheduler'` and `scheduleSlug: 'restart'`; archived and missing
  sessions skipped; one failure does not stop the next; a stalled first POST
  times out and the second still goes; an entry that ages past the limit
  during delivery is dropped; the overall deadline stops delivery.
- Boot order test: `server.ts` awaits resume delivery before
  `scanHerdsOnBoot()` and `startWakeManager()`.
- Route test: a human message and an immediate-mode steering message both
  clear `restartResumeChain`; a scheduler message does not.
- Live: in this session, call `restart_server`; after the restart the session
  receives `[scheduler:restart] Caco server restarted...` once and continues.
- Gates: tsc, eslint `--max-warnings 0`, full vitest, `check:specs`.

## Plan

1. `src/restart-resume.ts` with marker write/take, chain helper, delivery, and
   unit tests.
2. Restart manager: resume set, marker write in `checkAndRestart`, tests.
3. `restart_server` tool: `resume` option, new texts, cap message, tests.
4. Session meta `restartResumeChain`; clear on human message in the route;
   test.
5. Boot hook in `server.ts` after listen, before herd scan and wakes.
6. Update `src/prompts.ts` and `src/dev-docs-tool.ts` lines that call restart
   the final action; update README restart notes.
7. Gates, then live test from this session.

## Rationale

The marker file is the only state that survives both restart paths, and a
read-then-delete file is the simplest way to get at-most-once delivery across a
process boundary. Reusing the scheduler message source rather than adding a new
one keeps transcript rendering, offer handling, and observation unchanged.
`resume` defaults to false because most restarts only apply an update (for
example a fan-out of a pull to peers) and an automatic extra turn would cost
tokens for nothing. Developing Caco from inside it is the case that opts in.
