# Runaway Safety

On 2026-12-02/03 one session on a devbox ran 35,794 turns in 21.5 hours (about
244,000 credits, roughly $2,400, at an average of about 11,350 credits an hour). A
herd parent with one idle child was re-woken after every turn with the same
`[system:herd]` summary; each turn replied "No updates, waiting." without resuming or
disowning the child, went idle, and was woken again two seconds later. Nothing in
Caco bounded it: the herd stall guard was specified but never built, automatic turns
had no rate limit, and there was no cost ceiling. This spec adds four independent
bounds, so the next loop of any shape stops within minutes and a few dollars.

Units: Caco prices turns in credits; 1 credit is about $0.01.

## Goals

- **Herd wakes converge.** A parent is not re-woken over an unchanged herd.
- **Any automatic loop is bounded.** A session cannot run more than a small number of
  turns per hour that no human asked for, whatever the trigger.
- **A cost ceiling for the whole instance,** hourly and daily, that catches both a
  fast loop and a slow, sustained one.
- **Visible.** Every stop is logged, appears in the affected session's chat, puts the
  session on the pager, and notifies.
- **A human can always continue** without handing a running loop a fresh allowance.

## Design

### Definitions

- **Human turn:** a dispatch admitted for a new message the user typed or tapped in a
  Caco client (chat send or a pager send/option), identified at the route by the
  client marker (`origin: 'user'`, set only by the chat form and the pager), no
  `source`, and the page's human UI token in `X-Caco-Human` (see Threat model).
  A missing `source` alone is not proof of a person, and neither is the marker
  without the token: such a send is an automatic turn, never refused for it.
- **Automatic turn:** every other dispatch, including continuations, retries, and SDK
  resends that inherit a human root (`humanRooted` lineage is kept for its existing
  uses, but does not make a follow-on a human turn for these limits), herd wakes,
  scheduler wakes, restart-resume, agent, peer, applet and auto-continue.
- **Admission:** two steps on every path that sends to the SDK (route dispatch,
  in-process continuations, retries, steering, SDK resend). `checkAdmission`
  refuses before any side effect and changes nothing. `admitDispatch` is the
  final check and the commit, run synchronously at the SDK handoff after all
  fallible preparation (resume, client health, `beforeSend`): it reserves an
  automatic turn's budget, or resets the window and clears the notice for a
  human turn, and only then is the offer cleared and the message sent. A send
  that throws before reaching the SDK returns its reservation
  (`releaseAdmission`). So a refusal, a failed resume or a `SESSION_IN_USE`
  changes nothing.

### Layer 1: herd stall guard

Specified in `spec-session-orchestration` (Guardrail 2), corrected here:

- The signature is over each child's `sessionId:status:lastIdleAt`, with `idle` and
  `inactive` normalized to one status, so an eviction or reload of an idle child is
  not "progress".
- Only **delivered** wakes count. `dispatchWake` returns a typed outcome (`admitted`,
  `busy`, `in-use`, `refused`, `failed`); the counter is advanced after an
  `admitted` result, inside the per-parent serialized evaluation. The wake asks
  the route to `awaitAcceptance`, so `admitted` means the SDK accepted the send
  (it resolved, or the turn started) within 30 s; a rejected or silent send is
  `failed` and not counted. Resends of the same wake are one acceptance.
- After `HERD_STALL_LIMIT` (10) delivered wakes over one unchanged signature, the
  parent is **paused** for herd wakes: `herdWakePaused: { at, signature }` in parent
  meta. A paused parent gets no automatic herd wake until the signature changes or a
  `caco_herd resume` succeeds. A restart does **not** clear the pause.
- If the meta write fails, an in-memory pause applies for the process lifetime and a
  `[SAFETY]` line is logged (fail closed).
- On pause, the parent gets the standard safety notice (below).

### Layer 2: herd wake spacing

A herd parent is woken at most once per hour over an unchanged signature, matching
the one-hour minimum of `caco_wake`. A changed signature (a child really ran again,
was added or disowned) is delivered at once, but no more than once per
`HERD_WAKE_MIN_MS` (60 s) per parent; within that interval only the latest state is
delivered, once, when it ends (one replaceable timer per parent, cleared on delete and
disown). The deadline is measured from the last admitted wake, so repeated triggers
cannot postpone it.

### Herd wake text

The summary is rewritten so it is not read as a reminder:

> [system:herd] Herd notice (not a `caco_wake` reminder): N of your child sessions
> have finished or stopped. Call `caco_herd_state` once, then for each child either
> `caco_herd resume` with the next task or `caco_herd disown` it if its work is done.
> If you cannot decide, tell the user what is blocking. Do not reply that you are
> waiting, and do not set a wake for this.

Children are never disowned automatically.

### Layer 3: per-session automatic-turn budget

- At most `AUTO_TURNS_PER_HOUR` (default 20, configurable, 10 is a reasonable
  setting) automatic turns per session in any rolling hour. A human turn on the
  session resets its window.
- Reservation happens in `admitDispatch`; recent admissions are persisted (per
  session, timestamps for the last hour) so a restart does not grant a fresh budget.
- Over budget: refused before the SDK. `/messages` returns
  `429 { code: 'AUTO_TURN_BUDGET', retryAfterSec }`; in-process paths skip with a log
  line.
- Typed outcomes for automation: a scheduler wake records `skipped` and advances its
  slot (no retry, no failure); a herd wake is not delivered (Layer 1 does not count
  it); restart-resume keeps its marker unconsumed only if the refusal happened before
  posting, otherwise the resume is dropped with a log line.
- An instance-wide automatic burst limit (default 120 automatic turns per rolling
  hour across all sessions) bounds fan-out into fresh sessions.

### Layer 4: instance cost breaker

- **Feed:** a breaker ledger updated live from each turn's `assistant.usage` event
  (deduplicated by turn id), priced at the turn's model rates; a turn with no model
  id or no rates is priced at the most expensive known rate for its token counts.
  A usage event with no token counts is priced from the SDK billing figure
  (`copilotUsage.totalNanoAiu`, 1 AIU counted as 1 credit) when it is present and
  plausible; otherwise it is not accounting. A dispatch that ends with no usable
  accounting counts a fixed estimate (the session's last priced turn). The ledger
  is persisted (growth batched for 2 s, flushed synchronously before a managed
  restart spawns its replacement and on SIGINT or a fatal exit) and restored
  before any boot producer (restart-resume, herd boot scan, wakes) runs.
- **Limits:** `COST_BREAKER_CREDITS_PER_HOUR` default 5,000 (about $50) and
  `COST_BREAKER_CREDITS_PER_DAY` default 30,000 (about $300), both rolling; `0`
  disables either. Preferences and env vars.
- **Trip:** when either window crosses its limit, the breaker latches. In-flight turns
  finish (it can overshoot by what they spend; this is a circuit, not a hard ceiling).
  New automatic turns are refused (`503 { code: 'COST_BREAKER' }`), and so are human
  turns until the user acts.
- **Resume:** "Allow my messages" in the breaker banner (and
  `POST /api/cost-breaker/allow-human`) lets human turns through while automation
  stays blocked; the spend history is kept. "Resume automation"
  (`POST /api/cost-breaker/reset`) clears the latch for automation only after the
  hourly window has fallen back under its limit, and is logged with the client and
  time. Both actions need the same origin and the human UI token, and are
  idempotent per trip. A reset while the day window is still over its limit
  acknowledges that overage; the acknowledgement is dropped as soon as the day
  total (before a new charge) is back under the limit, so a later fresh crossing
  trips again.
- **Banner:** the breaker has its own persistent banner, not the toast. It keeps
  both actions, shows a failed action's error inline, is never replaced by an
  unrelated toast, and leaves only when the state clears.
- **State on reconnect:** the breaker state is part of the initial client payload, so
  a reloaded page shows it.

### Safety notice (all layers)

When a layer stops a session's work, Caco persists a safety notice on the session
(meta `safetyNotice: { layer, message, at }`), shows it in its own keyed element
above the chat input (separate from transcript errors, so a history reload does
not drop it), marks the session as waiting on the user so it appears on the pager
(a pager card with the notice text, separate from offers), and raises the desktop
notification. The live `caco.safety` event sets or clears it (`{ cleared: true }`),
and the resume payload reconciles it on every history load and reconnect. A human
turn clears it. Human sends refused by the breaker restore the prompt through the
same path as `SESSION_IN_USE`.

### Threat model (human turns and breaker actions)

The limits must not be lifted by the automation they bound. A human turn resets
a session's budget, and the breaker actions let turns through again, so both
require the per-process human UI token (`src/human-token.ts`):

- The server generates it at start and writes it only inline into the HTML of
  `/` and `/pager.html` on a page navigation (`Sec-Fetch-Mode: navigate` to a
  document or frame). A same-origin `fetch('/')` from an applet script carries
  `Sec-Fetch-Mode: cors` or `same-origin` and gets the page without it. No JSON
  API returns it.
- The page reads it once into a module closure and deletes the global, and the
  bootstrap script removes its own element, before any applet script runs. It
  is never stored on `window`, in the DOM or in storage. The workflow runner and
  session tools run in other processes and never receive it.
- A request without a valid token is an automatic turn for `/messages` (never
  refused for it), and 403 for the breaker actions (which also keep the
  same-origin check).

Residual risk, accepted: local code that can run as the user (a session tool,
`curl`) can request the page itself without `Sec-Fetch-*` headers, or forge
them, and read the token; an applet script in the page could create a frame of
the Caco page or wrap `window.fetch` to observe the header on a later human
send. The token stops accidental and casual self-unblocking (a session posting
`origin: 'user'`, an applet calling the breaker routes), not a determined local
process, which could also edit Caco's own state files.

### Visibility

- One `[SAFETY]` log line per stop with session id, layer and counts.
- The session overview reports per session `autoTurns1h`, `safetyNotice`, and
  `herdWakePaused`; per instance the breaker state and both window totals.

## Invariants

- I1. No session runs more than `AUTO_TURNS_PER_HOUR` automatic turns in any rolling
  hour between human turns, across restarts.
- I2. A herd parent receives at most `HERD_STALL_LIMIT` delivered wakes over one
  unchanged (normalized) signature, never more than one per hour over an unchanged
  signature, and never more than one per minute in any case.
- I3. While the breaker is latched, no automatic turn is admitted; no human turn is
  admitted until the user allows it.
- I4. Every stop is visible in the session's chat and on the pager, and no human
  prompt is lost.
- I5. Admission is checked on every path that sends to the SDK, before side effects.

## Considerations

- Defaults are far above normal use: a 1 h wake is at most 1 automatic turn an hour; a
  working herd changes its signature and gets human turns.
- Auto-continue chains (tool reveal) count as automatic turns; their own cap of 3
  stays.
- The breaker is per instance; the portal shows each instance's state through the
  overview. A cross-machine cap is out of scope.
- The incident would have been stopped by Layer 1 after 10 delivered wakes, by Layer
  2 at one wake per hour, by Layer 3 after 20 turns, and by Layer 4 within the hour if
  the first three had been disabled (11,350 credits an hour crosses 5,000).

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| A path bypasses limits | One shared `admitDispatch` at every SDK send (I5) |
| Restart grants fresh allowance | Persisted herd pause, budget timestamps, breaker ledger and latch |
| Breaker misses a slow loop | Daily window; live usage feed |
| Breaker evaded by unpriced or unreported usage | Highest-rate pricing; per-dispatch estimate |
| Reset hands the loop another allowance | Human allowance separate from automation; automation resets only under the hourly limit |
| Budget blocks a legitimate automation | Configurable; a human turn resets; notice explains |
| Timers leak | One replaceable timer per parent, cleared on delete and disown |

## Acceptance

- A1. Unit (Layer 1): with a real parent-idle path, 100 parent idles over a stuck child
  deliver exactly 10 wakes; refused or busy wakes do not count; idle/inactive flips do
  not count; the pause survives a restart; a child change or successful resume lifts
  it; a failed resume does not; a failed meta write pauses in memory.
- A2. Unit (Layer 2): unchanged-signature wakes at most once per hour; changed
  signatures at most once per 60 s with the latest state delivered once; one timer per
  parent.
- A3. Unit (wake text): the summary contains the herd-notice wording and no "wait"
  instruction.
- A4. Unit (Layer 3): the 21st automatic turn in an hour is refused; continuations and
  retries of a human message count; a new human turn resets; budget survives restart;
  the instance burst limit refuses the 121st; wakes record `skipped` and advance;
  refusal happens before offers are cleared.
- A5. Unit (Layer 4): live usage feeds the ledger and dedupes by turn id; unpriced and
  missing usage are counted; hourly and daily limits trip; in-flight turns finish;
  allow-human admits human turns only; reset is refused while over the hourly limit;
  state survives restart and is present in the reconnect payload.
- A6. Unit (notice): each layer's stop persists a notice, renders it in chat on live
  and history load, creates a pager card, notifies once, and is cleared by a human
  turn; a breaker-refused human send restores the prompt. A layer-4 (breaker) notice
  is shown only while the breaker is tripped: after Resume automation it is gone
  from chat, the pager and the overview even for a session with no turn since. Chat
  and pager show when the stop happened.
- A7. Unit (replay): 1 turn every 2 s at 4.45 credits is stopped by Layer 1 within 10
  delivered wakes; with Layer 1 off, by Layer 3 at 20; with Layers 1-3 off, by the
  hourly breaker under 5,000 credits plus in-flight overshoot; a sustained 4,000
  credits an hour trips the daily window.
- A8. Manual: on a devbox with low limits, trip each layer once; see the chat notice,
  pager card, notification, overview state; allow human; reset automation.

## Plan

1. Layer 1 corrections on the working-tree guard (typed wake outcome, normalized
   status, persisted pause, fail-closed), new wake text. A1, A3.
2. `admitDispatch` at every SDK send path; human-turn marker in the chat form and
   pager. Layer 3 with persisted timestamps and the instance burst limit; typed
   automation outcomes. A4.
3. Layer 2 spacing. A2.
4. Safety notice: meta, chat render, pager card, notification. A6.
5. Layer 4: live ledger, limits, latch, allow-human and reset routes, persistence,
   reconnect payload, client toast and notice actions. A5.
6. Overview fields, `[SAFETY]` logs, replay test. A7.
7. Docs: README (safety limits), `API.md` (`AUTO_TURN_BUDGET`, `COST_BREAKER`, routes).
8. Manual A8.

## Rationale

The loop needed only one missing guard to happen, so the fix is several independent
ones: Layer 1 stops this exact pattern, Layers 2 and 3 stop any automatic loop
regardless of its shape, and Layer 4 stops spending even when everything else misses.
All of them sit in one admission point so no send path can skip them, persist across
restarts so a restart is not an escape hatch, and surface in the chat and pager so a
stop is never silent.

### Review (Sol, 2026-12-03)

Folded: Layer 1 counts only delivered wakes, normalizes idle/inactive, pauses across
restarts, fails closed (findings 1-4); the wake text is a herd notice and never
auto-disowns (5); Layer 2 uses a minimum interval for all herd wakes with one trailing
delivery, set to one hour for unchanged state per the owner (6); human turns are
fresh user actions only, with one shared atomic admission at every send and persisted
budget plus an instance burst limit (7); the breaker uses a live usage ledger, a daily
window, honest overshoot, and restore-before-boot (8); reset keeps history and lets
human turns through while automation stays paused (9); typed refusal outcomes, a
persisted safety notice with a pager card, and state on reconnect (10). Owner choices:
20 automatic turns per session per hour, $50/hour and $300/day.

### Review (2026-12-03, implementation)

Folded: human turns and breaker actions need the human UI token, with the threat
model above (1); admission is a side-effect-free check plus a commit at the SDK
handoff, with a release for a send that never reached the SDK (2); the day window
rearms against the pre-charge total (3); usage with no token counts uses the SDK
billing figure or the dispatch estimate (4); the batched ledger is flushed before
a managed restart and on exit (5); herd wakes count only SDK-accepted sends (6);
the breaker has its own persistent banner (7); the safety notice is a keyed
element reconciled from every resume payload, set and cleared live (8).
