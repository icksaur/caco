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
in `src/usage-store.ts`).

**Window.** "30 days" means 30 UTC calendar days ending with today:
`from` is UTC midnight 29 days before today, `to` is now, and there are exactly
30 buckets, the last one partial. "Last 7 days" is the last 7 of those buckets.
This reads exactly 30 day files. (The hourly route keeps its sliding
`now - days * 24h` window.)

`aggregateDaily(days, now)` in `src/usage-store.ts` returns those dense buckets,
keyed by `day` (`YYYY-MM-DD`), with every `HourlyBucket` aggregate field:
`credits` (same null-when-all-unpriced rule), `pricedRequests`,
`unpricedRequests`, token sums, `sdkNanoAiu`, `perModelCredits`,
`subAgentTurns` and `partialRequests`. One per-record accumulation helper is
shared with `aggregateHourly`.

Days are UTC, matching the partitions; in Pacific time a day ends at 4 PM
(5 PM in daylight time). The applet labels bars by UTC date and its tooltip
says so.

`summarizeUsage(days, now)` returns the compact summary used by the overview:

```ts
interface UsageSummary {
  days: number;               // window, 30
  credits: number;            // sum of priced credits (raw, unrounded)
  requests: number;           // all requests
  unpricedRequests: number;   // requests with no price at all
  partialRequests: number;    // priced requests where some turns were unpriced (credits under-report)
  last7Credits: number;       // the last 7 buckets
  activeDays: number;         // buckets with at least one request
  peak: { day: string; credits: number } | null; // highest priced day; ties go to the most recent; null when nothing priced
}
```

Sums use raw values; rounding happens only for display. Display uses one rule
everywhere: whole credits at 100 or more, one decimal from 1 to 100, two
decimals below 1, and `0` for zero.

**Cost.** `summarizeUsage` is cached in memory for 60 seconds per instance,
since `/api/overview` is `no-store` and every call would otherwise stat 30
files. The applet's daily route is not cached.

### API

`GET /api/usage/daily?days=N` returns `{ from, to, days, buckets: DailyBucket[] }`
with exactly `days` buckets. `days` defaults to 30 and is clamped to 1-90, like
the hourly route.

### Overview

`SessionOverview` (local and each peer's) gains an optional
`usage?: UsageSummary`, computed by the instance itself. The hub's fan-out
validator (which rebuilds objects from known fields) adds a strict optional
reader for it: a malformed `usage` is dropped without dropping the peer, and
a peer without it still merges; no schema version bump. Each machine reports
its own spend.

For `scope=all`, instance metadata lives in `OverviewResult.instances`, built
separately from merged entries. `computeOverview` copies the local summary and
each valid peer summary into `instances[i].usage` explicitly.

Rendering in `caco_sessions_overview` (`src/overview-tool.ts`): a dedicated
header line, not part of the instance-status list:

```
usage 30d (UTC days): total 1,644 cr (7d 405) | laptop 1,234 cr (7d 310, 21 active days, peak 120 on 11-14) | devbox1 410 cr (7d 95, 6 active days, peak 80 on 11-20) | devbox2 n/a
```

The total comes first so it survives truncation; it appears only with more than
one instance and sums instances that reported usage. At most 10 instances are
listed, then `and N more`. An instance adds `, N unpriced` or `, N partial` when
nonzero, and `n/a` when it reported no usage (older build, unreachable). The
line goes through the existing `fitHeader` budget like the others.

### Applet

The Usage applet (`applets/usage/`) gets a two-way toggle:
**7 days (hourly)**, the current view and the default, and **30 days (daily)**,
fed by `/api/usage/daily?days=30`. The 30-day view uses the same bar chart and
totals line (`N cr over 30d`) with one bar per UTC day, labelled by date, and a
tooltip naming the UTC day. The choice is remembered in `localStorage` under
`caco:usage:view` (`7d` or `30d`; anything else means `7d`) and restored when
the applet loads. Refresh reloads the current view.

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

- **Cost.** 30 day files of a few dozen KB each; contents are cached by mtime
  and size, and the 60-second summary cache avoids 30 `stat` calls per overview.
- **Totals across machines.** The total line sums instances, which is right
  because each request is recorded only on the machine that ran it.
- **Sessions moved between machines.** Records stay where the request ran; a
  transferred session's old spend stays on the old machine. Correct for spend.
- **Missing pricing.** Models without rates show as unpriced, as today.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| The header line grows with many instances | Dedicated line: total first, at most 10 instances then "and N more", and the existing `fitHeader` clip |
| UTC days confuse a Pacific-time reader | Labels say "UTC days"; the applet tooltip names the UTC day |
| Credits under-report on partially priced requests | `partialRequests` is counted and shown, as in the applet |
| A malformed peer `usage` field breaks the merge | Strict optional validation; an invalid field is dropped, not the peer |

## Acceptance

| # | Criterion |
|---|---|
| U1 | `aggregateDaily(30, now)` returns exactly 30 buckets from UTC midnight 29 days ago through today; every aggregate field of a full day equals the sum of that day's 24 hourly buckets; an all-unpriced day has `credits: null` |
| U2 | `summarizeUsage` over a 35-day fixture counts only the last 30 buckets: credits, requests, unpriced, partial, last 7 buckets, active days, and the peak (ties to the most recent day; null when nothing priced) |
| U3 | `GET /api/usage/daily` defaults to 30 days and clamps 0 and 500 to 1 and 90; bucket count equals `days` |
| U4 | The local overview carries `usage`; a summary error omits it without failing the call; the summary is computed at most once per 60 seconds |
| U5 | The fan-out validator keeps a valid peer `usage`, drops a malformed one while keeping the peer, and accepts a peer without it; `scope=all` puts the local and peer summaries on `instances[i].usage` |
| U6 | The overview header usage line puts the total first, shows one segment per instance with unpriced and partial counts when nonzero, `n/a` for one without data, at most 10 instances then `and N more`, and stays within the header budget with 30 peers |
| U7 | The applet toggles between 7-day hourly and 30-day daily, fetches the matching endpoint, updates the caption and tooltips, and restores the choice from `localStorage` on reload (invalid values fall back to 7 days) |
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

Spec review (gpt-5.6-sol-fast, 2026-11-30) changes folded in: a fixed 30
calendar-bucket window; defined summary edge cases and display rounding;
`partialRequests` in the summary; a 60-second summary cache; a dedicated,
bounded usage header line with the total first; every hourly field in daily
buckets; explicit `instances[i].usage` propagation; `localStorage` for the
applet choice; DST-correct wording.
