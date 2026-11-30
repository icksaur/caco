# Usage over a month

## Goals

Carl wants to watch his own Copilot usage over a longer window than a week, so
he stays under budget while coworkers are hitting limits. Two places:

- `caco_sessions_overview` shows one short usage line per Caco instance: the
  last 30 days, so a model (or Carl) sees spend across every machine at once.
- The Usage applet shows a 30-day view with one bar per day, next to the
  existing 7-day hourly view.

Daily granularity is enough for 30 days; hourly is too fine.

Non-goals: budgets, alerts or limits; GitHub's own quota numbers (Caco only
knows what it ran); per-session or per-model breakdown in the overview line;
changing how usage records are written.

## Design

### Data

No new storage. Caco already writes one record per request to
`~/.caco/metrics/usage/YYYY-MM-DD.jsonl` (UTC day partitions, read with a cache
in `src/usage-store.ts`). Daily aggregation reads at most 31 day files.

`aggregateDaily(fromTs, toTs)` in `src/usage-store.ts` returns dense UTC-day
buckets with the same fields as `HourlyBucket` (`credits` with the same
null-when-all-unpriced rule, `pricedRequests`, `unpricedRequests`, token sums,
`sdkNanoAiu`, `perModelCredits`), keyed by `day` (`YYYY-MM-DD`). It shares the
per-record accumulation with `aggregateHourly` (one helper, two bucket keys).

Days are UTC, matching the partitions. For Carl (UTC-8) a "day" ends at 4 PM
local; the applet labels bars by UTC date and says so in a tooltip.

`summarizeUsage(days, now)` returns the compact summary used by the overview:

```ts
interface UsageSummary {
  days: number;               // window, 30
  credits: number;            // sum of priced credits
  unpricedRequests: number;   // requests that could not be priced
  requests: number;           // all requests
  last7Credits: number;       // the most recent 7 days
  activeDays: number;         // days with at least one request
  peak: { day: string; credits: number } | null;
}
```

### API

`GET /api/usage/daily?days=N` returns `{ from, to, buckets: DailyBucket[] }`.
`days` defaults to 30 and is clamped to 1-90, like the hourly route.

### Overview

`SessionOverview` (local and each peer's) gains an optional
`usage?: UsageSummary`, computed by the instance itself over the last 30 days.
The hub's fan-out validator accepts it as an optional, strictly validated
field, so an older peer without it still merges; no schema version bump. Peers
already compute their own overview, so every machine reports its own spend.

Rendering in `caco_sessions_overview` (`src/overview-tool.ts`), in the header,
one line per instance plus a total when there is more than one:

```
usage 30d (UTC days): laptop 1,234 cr (7d 310), 21 active days, peak 120 on 11-14 | devbox1 410 cr (7d 95) | devbox2 0 cr | total 1,644 cr (7d 405)
```

An instance with unpriced requests adds `, N unpriced`. An instance whose
overview has no `usage` (older build, unreachable) is shown as `n/a`.
`GET /api/overview` returns the same data on each instance entry
(`instances[i].usage`), so the merged pager or other tools can use it later.

### Applet

The Usage applet (`applets/usage/`) gets a two-way toggle:
**7 days (hourly)**, the current view, and **30 days (daily)**, new and fed by
`/api/usage/daily?days=30`. The 30-day view uses the same bar chart and totals
line (`N cr over 30d`) with one bar per UTC day. The choice is remembered in
applet state.

## Invariants

1. Usage records and how they are written are unchanged.
2. Daily and hourly buckets agree: the sum of a day's hourly buckets equals that
   day's daily bucket.
3. `credits` is never inflated or invented: unpriced requests are counted
   separately and never priced at zero.
4. The overview never fails because of usage: a summary error omits `usage` for
   that instance.
5. A peer's usage is computed by the peer from its own records; the hub never
   reads another machine's files.

## Considerations

- **Cost.** 30 day files of a few dozen KB each, already cached by
  mtime and size. The summary runs on every overview call; cheap enough.
- **Totals across machines.** The total line sums instances, which is right
  because each request is recorded only on the machine that ran it.
- **Sessions moved between machines.** Records stay where the request ran; a
  transferred session's old spend stays on the old machine. Correct for spend.
- **Missing pricing.** Models without rates show as unpriced, as today.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| The header line grows with many instances | One short segment per instance; the existing header budget truncates with "and N more" |
| UTC days confuse a Pacific-time reader | Labels say "UTC days"; the applet tooltip shows the local time range of each bar |
| A malformed peer `usage` field breaks the merge | Strict optional validation; an invalid field is dropped, not the peer |

## Acceptance

| # | Criterion |
|---|---|
| U1 | `aggregateDaily` returns dense UTC-day buckets; a day's bucket equals the sum of its 24 hourly buckets; an all-unpriced day has `credits: null` |
| U2 | `summarizeUsage` computes credits, requests, unpriced, last 7 days, active days and the peak day over a fixture spanning 35 days (only the last 30 count) |
| U3 | `GET /api/usage/daily` defaults to 30 days and clamps 0 and 500 to 1 and 90 |
| U4 | The local overview carries `usage`; a summary error omits it without failing the call |
| U5 | The fan-out validator keeps a valid peer `usage`, drops an invalid one, and accepts a peer without it |
| U6 | The overview header shows one usage segment per instance, `n/a` for one without data, unpriced counts when present, and a total for more than one instance |
| U7 | The applet toggles between 7-day hourly and 30-day daily, remembers the choice, and labels the 30-day bars by UTC day |
| U8 | README and API.md document the daily route, the overview field and the applet toggle |

## Plan

| Phase | Work | Files |
|---|---|---|
| 1 | `aggregateDaily` (shared accumulation with hourly), `summarizeUsage`, `/api/usage/daily` (U1-U3) | `src/usage-store.ts`, `src/routes/usage.ts`, tests |
| 2 | Overview `usage` field, fan-out validation, header line (U4-U6) | `src/session-overview.ts`, `src/overview-service.ts`, `src/overview-fanout.ts`, `src/overview-tool.ts`, tests |
| 3 | Applet 30-day daily view and toggle (U7) | `applets/usage/*` |
| 4 | Docs (U8) | `README.md`, `API.md` |

## Rationale

Carl (2026-11-30): a one-line, per-instance usage window in the session
overview, sliding over one month, with the applet showing a month too, and
daily aggregation rather than hourly. Reusing the existing day-partitioned
records keeps this a read-side change: nothing about recording usage moves.
