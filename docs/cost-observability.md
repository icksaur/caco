# Cost observability

Status: living doc. How Caco measures what it spends, what each cost-saving
feature claims, and how we judge whether those features pay for themselves.

This doc is the map. Feature detail lives in the linked specs.

## Why this exists

Caco has grown many cost features: tool deferral, auto-defer, pins, the
enable-tools autocontinue, workflow shaping, the new-session context cap, and
the cost breaker. Each one reports its own benefit. Almost none report their
own cost. The result is a footer that mostly shows wins, and a breaker that
trips with no answer to "what spent the money?"

The goal: every cost feature should be measurable as **net** credits, and a
breaker trip should be explainable in one glance.

## Where the numbers come from

| Source | Written by | Has session | Has cause | Survives restart | Pricing |
|---|---|---|---|---|---|
| `assistant.usage` per turn | SDK event | yes | no | in `events.jsonl` | none (tokens only) |
| `session.usage_record` | SDK event | yes | no | in `events.jsonl` | authoritative: `copilotUsage.tokenDetails` (input, cache_read, cache_write, output, with `costPerBatch`) |
| Usage store `~/.caco/metrics/usage/YYYY-MM-DD.jsonl` | `src/usage-store.ts`, one record per request | yes | no | yes | Caco catalog rates |
| Session throughput (`src/session-throughput.ts`) | `recordUsage` per turn | yes | no | no (memory) | Caco catalog rates |
| Cost breaker ledger (`src/cost-breaker.ts`) | per turn, deduped | yes (per-minute by session, since Dec 22) | no | yes (snapshot) | Caco catalog rates, fallback 500/50/2500 |
| Spend ledger `~/.caco/metrics/turns/` (`src/turn-ledger.ts`) | per accepted breaker charge | yes | raw signals | yes, 30 days | same as the breaker |
| Tool last-use stamps (`src/tool-usage-store.ts`) | tool calls | no (system-wide) | n/a | yes | none |
| Re-enable counts (`src/tool-enable-stats.ts`) | enable_tools | no (weekly per tool) | n/a | yes | none |

### Pricing caveat

Every Caco-computed figure prices a turn as:

```
fresh * input + cacheRead * cache + output * output
```

where `fresh = inputTokens - cacheReadTokens`. That treats cache **writes** as
plain input. Anthropic bills cache writes at 1.25x input, so on Opus and Sonnet
the cache-write input component of a rebuild is under-reported by about 20%
in the footer, the usage store, and `priceTurn`. Whole-turn error is smaller.

Breaker exceptions (`src/dispatch-admission.ts`):
- It converts SDK `totalNanoAiu` at 1 AIU per credit when token counts are
  all zero.
- It prices unknown models at the most expensive known rates, then falls back
  to 500/50/2500.
- It charges the session's last price, or 5 credits, for a dispatch with no
  usable usage.

`session.usage_record.copilotUsage.tokenDetails` carries billed figures, but
its granularity and join keys need validating before it is treated as
per-turn truth. `sdkNanoAiu` in the usage store is not converted.

## Surfaces

### Footer (per session, `public/ts/context-footer.ts`)

- **Yellow `≈Ncr`**: session spend since server start, priced per turn at the
  model that ran it. Marked partial when some turns had no price.
  Resets on restart.
- **Red `×≈Ncr`**: the cache-miss slice. A miss is a turn that read exactly
  zero cache on a non-empty prompt (`spec-footer-cache-miss.md`). Priced at the
  active model's rate, hidden under Auto.
  - It does **not** catch partial busts. A re-enable or tool-block change keeps
    the system-prompt prefix warm, reads a little cache, and rewrites the rest.
    Those turns are not counted as misses, but they cost almost as much.
- **`⟲N`**: round trips. Tooltip has token totals and the last request.
- **`↯≈Ncr` saved**: claimed savings (`spec-deferred-savings.md`, workflow and
  shaping). It sums:
  - Workflow and shaping input saved (exact tokens).
  - Lean-context compounding (estimate).
  - Deferred tool definitions accrued at cache rate (gross, optimistic
    estimate).
  - Minus workflow script output.
  - **It does not subtract** the cache busts that deferral causes when a tool
    is re-enabled. The code says so: "a warm defer/reveal cache-bust is billed
    separately, not netted."

### Usage applet (`applets/usage`)

- 7 days by hour or 30 days by UTC day, bars split by model.
- Unpriced and partial hours are marked.
- No per-session view, no cause view, no breaker overlay.

### Session overview

- One 30-day usage line per instance (`spec-usage-month.md`).
- Breaker state per instance with last trip and reset
  (`spec-runaway-safety.md`).

### Cost breaker

- Rolling hour (default 5,000 cr) and day (default 30,000 cr).
- Trips refuse auto turns. Manual "Resume automation" is required.
- Records the window and credits at trip time, but not which sessions or
  causes produced them.

## What drives cost

From the b7eebb7e analysis (Dec 2026, about 510k context on Opus):

- 88% of lifetime credits were full-prefix rebuilds, not new work.
- In one hour:
  - 4 rebuilds came from idle gaps over the 5-minute cache TTL (885 cr).
  - 4 came from tool re-enables (873 cr).
  - 1 came from a server restart (193 cr).

A rebuild costs about `context tokens * input rate * 1.25`. At 500k on Opus
that is about 310 cr each. Context size is the multiplier on every other cause,
which is why the new-session cap exists (`spec-new-session-context-cap.md`).

### Rebuild causes we can name

| Cause | Signal available today | Caco feature involved |
|---|---|---|
| Idle gap > 300 s | gap between turns in `events.jsonl` | none (user pacing). The breaker's manual resume makes gaps longer. |
| Tool re-enable | `enable_tools` call before the turn | deferral, auto-defer, autocontinue |
| Model switch | `switchedDuringRequest` | none |
| Server restart / resume | session resume event | restart_server, deploys |
| Compaction | compaction event | context window and infinite sessions |
| Breaker hold | latch period overlaps the gap | cost breaker |
| First turn | turn index 0 | none |

## Feature ledger: claimed benefit vs real cost

Every cost feature should be listed here with how its benefit and its cost are
measured. "Not measured" is the honest default.

| Feature | Claimed benefit | Benefit measured by | Cost it causes | Cost measured by |
|---|---|---|---|---|
| Tool deferral (manual and auto) | smaller tool block every turn | `deferredDefsTokensAccrued` at cache rate (gross estimate) | a full or partial rebuild on each re-enable; one extra round trip via autocontinue | **not measured** |
| Tool pins | fewer re-enables | re-enable counts per tool | larger tool block always | not measured |
| enable-tools autocontinue | no human round trip after enabling | none | the turn that rebuilds the prefix | not measured |
| Workflows and output shaping | fewer round trips and less input | exact tokens, footer `↯` | script output tokens | footer `↯` (estimated) |
| New-session context cap | cheaper rebuilds, earlier compaction | none yet | possible quality loss, more compactions | not measured |
| Cost breaker | caps runaway spend | trips (count, window, credits) | held sessions go cold, so resume pays a rebuild; human attention | **not measured** |
| Restart with resume | dev loop speed | none | one rebuild per active session | not measured |

## How we intend to measure

1. **Price from the bill.** Prefer `copilotUsage.tokenDetails` (with
   cache_write) over catalog math wherever it exists. Keep catalog pricing as
   the fallback for live footer figures.
2. **Classify every expensive turn.** For any turn with a large cache write
   (more than about 20% of its prompt), assign one cause from the table above,
   using the nearest preceding signal. Persist the cause on the usage record.
3. **Net every feature.** A feature's ledger line is benefit minus attributed
   rebuild cost. Show net, and show the gross parts in a tooltip.
   - Deferral net = accrued savings - re-enable rebuilds - autocontinue turns.
   - Breaker cost = rebuilds whose gap overlaps a latch period.
4. **Explain the breaker.** On trip, and in the usage applet for any hour,
   show the top 3 sessions by credits, each with its credits split by cause
   (new work, idle rebuild, re-enable rebuild, restart, compaction, other).
5. **Judge features by net, not by claim.** A feature that is net negative for
   two weeks of Carl's real usage is a candidate for removal or a default
   change, whatever its tooltip says.

## Proposed: usage applet hour breakdown

When an hour bar is clicked (or on a "Last hour" panel at the top):

```
Last hour: 4,159 cr (breaker 5,000)
1. b7eebb7e  "zephyr inbound"   2,140 cr  rebuild 1,760 (idle 885, re-enable 873) · work 380
2. 084c42d2  "caco dev"           1,210 cr  rebuild 410 (restart 193, idle 217) · work 800
3. 9a1f...   "oncall"               420 cr  work 420
```

- Data: the usage store (per request, has sessionId) plus a per-turn cause
  tag. Cause needs new persistence; everything else exists.
- The same block should be written to the safety log and shown in the breaker
  notice at trip time.

## Review (Sol, Dec 22)

Accepted as findings. The plan above is not yet revised to match.

- Cause attribution by nearest event is a guess. A re-enable after a 300 s gap
  costs nothing extra because the prefix was already cold. A feature's cost is
  the incremental write versus the same call without the change. Record raw
  signals (read and write tokens, tool-block revision, gap, model, initiator)
  and derive labels that can overlap ("tool set changed; also idle"). Leave
  ambiguous and historical causes as unknown. Rank by absolute credits, not by
  a percentage threshold.
- The usage store cannot explain a trip. Records land on request completion,
  while the breaker charges live. The breaker ledger should persist session,
  minute, charge, and pricing source, and snapshot the top 3 plus "others" at
  trip time. The applet shows two views: breaker contributors, and top
  sessions for a clicked bar.
- Re-enables on a warm cache are the strongest candidate for a net loss.
  Turning off autocontinue alone may just move the same cost to a manual turn.
- Settle deferral with a session-level A/B on new sessions: current deferral
  versus a stable visible tool set. Compare spend per task along with
  completion and retries.
- Treat the breaker as a safety control. Measure blocked attempts and recovery
  delay, not every cold return during a latch.

## Open questions

- Is the 20% cache-write threshold right for "rebuild"? Partial busts on a
  large context can still be expensive at 10%.
- Should the footer's red figure switch from "zero cache read" to "cache write
  above threshold", so partial busts count?
- Should the breaker auto-resume once the hour drops under the limit, given
  that every held session pays a rebuild on return?
