# Cost attribution and the deferral A/B

Status: Part 1 implemented (Dec 22). Part 2 waits for a week of Part 1 data.
Builds on `cost-observability.md` and its Sol review.

Implementation notes (Part 1):
- `src/cost-breaker.ts`: per-minute charges by session and source,
  `onAccepted` before `evaluate`, `attributionFor`, and
  `history.lastTripAttribution` with the crossing charge.
- `src/turn-ledger.ts`: `~/.caco/metrics/turns/`, 30-day retention, off
  until `initTurnLedger` (server boot).
- `src/turn-signals.ts`: exclusion revision (baseline then change), recreate
  reason, compaction, model change, idle between root calls.
- `src/spend-attribution.ts`: hints and the per-session detail.
- `GET /api/usage/attribution/breaker` and the Last hour / Last trip panels in
  the usage applet. The trip attribution is also written to `safety.log`.
- Not done: the per-charge `chargeId`/`dispatchId` fields, and showing the top
  sessions inside the breaker notice.

## Goals

Carl's heavy use should stay under the breaker's 5,000 credits per hour. Two
things stand in the way:

1. When the breaker trips, nothing says which sessions spent the money or why.
2. Nobody knows whether tool deferral plus re-enable saves money or costs it.

Part 1 answers "what spent the money?" Part 2 is an opt-in experiment that
answers "is deferral worth it?" Part 1 ships first. Part 2 depends on its
per-turn records.

Non-goals:
- Changing the breaker limits or the manual resume.
- Changing deferral defaults before the experiment says so.
- Any experiment behavior for users who did not opt in.

## Design

Two parts. Part 1 is per-session spend attribution for the breaker; Part 2
is an opt-in A/B on auto-defer.

## Part 1: per-turn spend ledger and top 3

### Data

A new append-only file per UTC day: `~/.caco/metrics/turns/YYYY-MM-DD.jsonl`.
One line per charge the breaker accepts.

Ordering matters. `CostBreaker.record()` returns "tripped", not "accepted",
and `evaluate()` fires `onTrip` before it returns. So the breaker gains an
`onAccepted(charge, bucket)` hook that fires after dedupe and the bucket add,
and **before** `evaluate()`. The ledger line is written from that hook. The
breaker also keeps an in-memory per-session sum for each minute bucket. The
trip snapshot reads that sum, not the disk, so the charge that crossed the
limit is included and the safety path never scans files.

Disk and breaker can still disagree (write failure, boot, pruning). Every view
shows **unattributed credits** = breaker total minus ledger total for the
window, rather than hiding the gap.

Charges come from `recordTurnSpend` and `recordDispatchEstimate` in
`src/dispatch-admission.ts`. Known gaps, recorded and not fixed here:
- Teardown estimates only fire when a dispatch saw no usable usage at all.
  Partial telemetry undercounts.
- Usage arriving after teardown is ignored.
- Each retry attempt can incur its own estimate. Estimates have no dedupe key.

Each line carries a `chargeId` (unique), the `usageEventId` when there is one,
and a `dispatchId`, so retries and replays can be told apart in tests.

```ts
interface TurnSpend {
  ts: string;              // ISO, charge time
  sessionId: string;
  turnId: string | null;   // assistant.usage event id; null for estimates
  credits: number;         // exactly what the breaker charged
  source: 'tokens' | 'sdk-aiu' | 'estimate';
  model: string | null;
  initiator?: 'root' | 'sub-agent' | 'mcp-sampling';
  // Raw signals. Absent means not measured.
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  idleMs?: number;         // since this session's previous ROOT assistant.usage
  exclusionsRev?: number;  // session exclusion-set revision at charge time
  exclusionsChanged?: boolean;
  recreated?: 'resume' | 'mcp-reload' | 'model-switch' | 'other'; // first root usage after it
  compacted?: boolean;     // a compaction finished since the previous root usage
  modelChanged?: boolean;  // root model differs from the previous root usage
  arm?: 'A' | 'B';         // Part 2 only
}
```

`idleMs` is measured between root `assistant.usage` events, not between
charges. Estimates, sub-agent calls, and long inference would distort a
charge-to-charge gap.

The **exclusion revision** is a per-session counter bumped by the
success-gated exclusion setter and the create and resume seeds. It tracks
`excludedTools` only. It does **not** see an MCP reload that keeps the same
exclusions but changes definitions, an SDK reconnect, or a server inventory
change. Those show up as `recreated` where the session manager knows the
reason, and otherwise as `unknown`. A live model switch is captured by
`modelChanged`.

Dedupe is the breaker's: a charge the breaker ignores as a repeat is not
written.

Retention matches the usage store: 30 days, files pruned at startup.

### Rebuild cost and labels

Labels are derived at read time, never stored, so they can be revised without
rewriting history. A turn can carry more than one label.

- `writeCredits` = `cacheWriteTokens * input rate`, at the same rates the
  breaker used for the charge. This is the cache-write component **as
  charged**, which reconciles with the breaker total. The billed figure (with
  the 1.25x Anthropic uplift) is a separate, labeled estimate in the tooltip.
- Hints ("coincided with"), applied when `cacheWriteTokens > 0`:
  - `idle` when `idleMs > 300_000`.
  - `tools` when `exclusionsChanged`.
  - `resume`, `mcp-reload`, `model-switch` from `recreated` / `modelChanged`.
  - `compaction` when `compacted`.
  - `first` when it is the session's first root usage.
  - `unknown` when none apply.
- Hints are **non-additive**. A turn with `idle` and `tools` shows both. The UI
  lists credits per hint as "coincided with" and never sums them into a
  breakdown or calls the remainder "work".
- A hint is a diagnostic, not a debit. A write can be ordinary prefix growth,
  and a tool change does not prove incremental cost. Judging deferral is
  Part 2's job, not the labels'.

No percentage threshold. Ranking uses absolute credits.

### Breaker trip snapshot

When the breaker trips, it sums its in-memory per-session minute buckets for
the tripping window (hour or day) and stores:

```ts
interface TripAttribution {
  window: 'hour' | 'day';
  totalCredits: number;
  crossing: { sessionId: string; credits: number }; // the charge that tripped it
  top: Array<{ sessionId: string; title?: string; credits: number;
               writeCredits: number; hints: Record<string, number> }>; // up to 3
  others: { sessions: number; credits: number };
  unattributedCredits: number;
  sdkAiuCredits: number;     // source 'sdk-aiu'
  estimatedCredits: number;  // source 'estimate'
}
```

Hints in the snapshot come from the ledger when it is readable after the trip.
The safety path itself needs only the in-memory sums.

- Kept in the breaker snapshot as `history.lastTripAttribution`.
- Written to `safety.log` as one line.
- Shown in the breaker notice under "Stopped <time>." as up to three short
  lines: title, credits, and top label.

### Usage applet

Two panels above the chart:

- **Last hour:** the breaker's own rolling-hour total and limit, then the top
  3 sessions with title (linked), credits, cache-write credits, "coincided
  with" hints, turn count, and model. Then "others", unattributed, SDK-AIU,
  and estimated credits.
- **Last trip:** the stored attribution, shown when a trip exists.

API: `GET /api/usage/attribution/breaker` returns the live hour from the
breaker's in-memory sums plus ledger hints.

Cut from v1: clicked-hour drilldown and overview or footer additions.

## Part 2: opt-in deferral A/B

### Opt-in

Two locks, both required for enrollment **and** for treatment:

1. Env var `CACO_EXPERIMENT_DEFER_AB=1`, read once at startup.
2. A local marker file `~/.caco/experiments/defer-ab.local` containing this
   machine's hostname. It is not synced, not in the repo, and is created by
   hand. A mismatched hostname counts as absent.

If either lock is missing, the experiment is inert: no assignment, no
treatment, no footer marker, no behavior change. Arm metadata already stored
on a session is kept for analysis only and never applies treatment. That
covers sessions copied to another machine and the period after opt-out.

There is no preference, slash command, or synced setting. `start.ps1` does not
set the env var.

### Assignment

- Only sessions created by `ensureSession` with no supplied id, while both
  locks are present. Forks, reopens, resumes, and older sessions are not
  enrolled.
- The arm is assigned **before** `createSession` is called, because the
  exclusions are sent at creation. It is written to `meta.experiment =
  { name: 'defer-ab', arm, since }` along with the other new-session meta.
- Arm = low bit of a hash of the session id.
- The arm is fixed for the session's life.

### Arms

The only difference between the arms is auto-defer.

- **A (control):** new-session auto-defer and cold-resume auto-defer as
  today.
- **B:** no new-session auto-defer and no cold-resume auto-defer.

Manual defer, pins, enable_tools, reveal, and autocontinue behave identically
in both arms. Blocking mid-session defer in B was cut, because it would add a
second treatment.

Shared state:
- The auto-defer recency store and the MCP latch are system-wide. B's tool use
  keeps tools "recent" and so shrinks A's auto-defer set.
- During the pilot, A's auto-defer verdict is computed from a **fixed seed**:
  a snapshot of the recency store taken when the experiment starts. The live
  store keeps updating for other purposes. The analysis reports the seed date.
- Pins and the manual-defer preference are frozen during the pilot. A change
  is logged as a deviation with a timestamp.

### Visibility

- A small `A` or `B` badge in the footer next to the model, shown only while
  both locks are present.

### Unit and metric

- Unit: a **task attempt** = one enrolled session. Carl tags each with a
  workload type at close (`code`, `investigation`, `oncall`, `chat`), and
  marks it complete or abandoned.
- Primary metric: total credits per completed task attempt, from the Part 1
  ledger (sub-agent charges included via `sessionId`).
- Guardrails: completion rate, retries, turns per task, and peak rolling-hour
  spend.
- Recorded covariates: model, starting context cap, final context size,
  workload type, enable_tools count.

### Analysis

`GET /api/usage/experiment/defer-ab` and a section in the usage applet, shown
only while both locks are present:

- Per arm and per workload type: attempts, completion rate, median and IQR of
  credits per completed attempt, turns per attempt, enable_tools count, and
  cache-write credits with a `tools` hint.
- A bootstrap 90% interval for the difference in medians.

Pre-registered rule, written before enrollment:

- Time box: 4 weeks, or 40 completed attempts per arm, whichever comes first.
- B wins if the 90% interval for (B - A) credits per completed attempt lies
  below zero and B's completion rate is not lower by more than 5 points.
- A wins on the mirror condition.
- Otherwise the result is inconclusive. Keep the current default and close the
  experiment. Inconclusive is an expected and acceptable outcome.

## Levers for staying under 5,000 credits per hour

Part 2 is not the main lever. Even recovering the whole 873-credit tool slice
from the worst observed hour is an optimistic upper bound, before paying for
larger tool blocks.

1. **Context on the top spenders.** The 40% cap only applies to new sessions
   and only triggers compaction. It does not shrink existing heavy sessions.
   Part 1's top 3 shows which sessions to compact, fork, or move to a cheaper
   model.
2. **Restarts.** A restart does not rebuild every session at once. Each one
   pays on its next use, and restart-resume sends work right away. Batch
   deploys and restarts.
3. **Idle rebuilds.** Measure the `idle` hint first. Keep-warm is deferred
   until measured savings exceed its own spend.
4. **Tool rebuilds.** Settled by Part 2.

## Acceptance

- Ledger: one line per accepted charge, written before trip evaluation; none
  for a deduped repeat; source tags; distinct ids for retries.
- Trip snapshot: includes the crossing charge; top 3 + others + unattributed
  = window total; trip at boot; minute rollover; ledger write failure.
- Revision: the exclusion setter and seeds bump it; a no-op set does not.
- Hints: idle measured between root usages; overlap shown, never summed.
- Opt-in: with either lock missing, no meta field, no badge, and auto-defer
  unchanged on both create paths. Stored arm with locks missing applies no
  treatment.
- Assignment: before createSession; deterministic; never on reopen or fork.
- Arm B: no auto-defer on create or cold resume; everything else identical.
- Fixed seed: A's verdict ignores recency updates after the seed.

## Plan

1. Part 1: breaker attribution, spend ledger, signals, route, applet panels. Done.
2. Collect a week of ledger data and review the hints for the top spenders.
3. Decide on Part 2. If it goes ahead: add the two opt-in locks, assignment, arm B, and the analysis view.
