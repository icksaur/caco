/**
 * Durable usage store: append-only JSONL partitioned by UTC day
 * (~/.caco/metrics/usage/YYYY-MM-DD.jsonl). Partitioning bounds a windowed
 * read to the ≤(window-days + 1) day-files it intersects rather than the whole
 * history. Best-effort: writes never throw into the dispatch path; corrupt/
 * partial lines are skipped on read. Single-process (no cross-process lock).
 */

import { appendFileSync, mkdirSync, readFileSync, existsSync, statSync } from 'fs';
import { join } from 'path';
import { STORAGE_ROOT } from './storage-paths.js';
import type { UsageRecord } from './usage-metrics.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function usageDir(): string {
  return join(STORAGE_ROOT, 'metrics', 'usage');
}

/** UTC date key (YYYY-MM-DD) for an ISO timestamp. */
function dayKey(ts: string): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function dayFilePath(dayKeyStr: string): string {
  return join(usageDir(), `${dayKeyStr}.jsonl`);
}

/** The day-partition file paths intersecting [fromTs, toTs] (inclusive), whether
 *  or not they exist. Bounds read I/O to the window. */
export function dayFilesInWindow(fromTs: string, toTs: string): string[] {
  const from = new Date(fromTs).getTime();
  const to = new Date(toTs).getTime();
  if (!isFinite(from) || !isFinite(to) || to < from) return [];
  const out: string[] = [];
  // Start at UTC midnight of the from-day, step one day until past to.
  const startDay = Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), new Date(from).getUTCDate());
  for (let t = startDay; t <= to; t += DAY_MS) {
    out.push(dayFilePath(new Date(t).toISOString().slice(0, 10)));
  }
  return out;
}

/** Append one record to its UTC-day partition. Synchronous single-line append
 *  (atomic per line) so parallel sessions never interleave. Best-effort. */
export function appendUsageRecord(record: UsageRecord): void {
  try {
    const dir = usageDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(dayFilePath(dayKey(record.ts)), JSON.stringify(record) + '\n');
  } catch {
    /* best-effort telemetry; never disturb dispatch */
  }
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  records: UsageRecord[];
}
const fileCache = new Map<string, CacheEntry>();

function readDayFile(path: string): UsageRecord[] {
  if (!existsSync(path)) return [];
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return [];
  }
  const cached = fileCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.records;
  }
  const records: UsageRecord[] = [];
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as UsageRecord);
      } catch {
        /* skip corrupt/partial line */
      }
    }
  } catch {
    return [];
  }
  fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, records });
  return records;
}

/** Records whose ts is within [fromTs, toTs], ascending by ts. Reads only the
 *  day-files intersecting the window. */
export function readUsageRecords(fromTs: string, toTs: string): UsageRecord[] {
  const from = new Date(fromTs).getTime();
  const to = new Date(toTs).getTime();
  if (!isFinite(from) || !isFinite(to) || to < from) return [];
  const out: UsageRecord[] = [];
  for (const path of dayFilesInWindow(fromTs, toTs)) {
    for (const r of readDayFile(path)) {
      const t = new Date(r.ts).getTime();
      if (isFinite(t) && t >= from && t <= to) out.push(r);
    }
  }
  out.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  return out;
}

export interface HourlyBucket {
  hour: string;
  /** Sum of priced requests' credits; null when the hour has requests but none priced. */
  credits: number | null;
  pricedRequests: number;
  unpricedRequests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Σ per-call nano-AIU. Absent when no record in the hour reported it — 0
   *  would claim the SDK priced these calls at nothing. */
  sdkNanoAiu?: number;
  /** Credits per model that ran in this hour. A key is null when any
   *  contributing record could not price that model; other keys keep their sum. */
  perModelCredits?: Record<string, number | null>;
  /** Turns run by sub-agents. Their spend IS in `credits`; this only shows the split. */
  subAgentTurns?: number;
  /** Requests where some turns priced and some did not, so `credits` under-reports. */
  partialRequests?: number;
}

type BucketCounts = Omit<HourlyBucket, 'hour'>;

function emptyCounts(): BucketCounts {
  return { credits: 0, pricedRequests: 0, unpricedRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
}

/** Add one record to a bucket. Shared by hourly and daily aggregation. */
function accumulate(bucket: BucketCounts, r: UsageRecord): void {
  bucket.inputTokens += r.inputTokens;
  bucket.cachedTokens += r.cachedTokens;
  bucket.outputTokens += r.outputTokens;
  if (r.requestCredits === null || r.requestCredits === undefined) {
    bucket.unpricedRequests += 1;
  } else {
    bucket.pricedRequests += 1;
    bucket.credits = (bucket.credits ?? 0) + r.requestCredits;
  }

  // Amendment fields. Each stays ABSENT unless a record actually carries it,
  // so a pre-amendment bucket is distinguishable from a measured zero.
  if (r.sdkNanoAiu !== undefined) {
    bucket.sdkNanoAiu = (bucket.sdkNanoAiu ?? 0) + r.sdkNanoAiu;
  }
  if (r.perModelBreakdown) {
    const perModel = (bucket.perModelCredits ??= {});
    for (const [model, group] of Object.entries(r.perModelBreakdown)) {
      // Once a model is unpriced in this bucket it stays null: a partial sum
      // would read as the model's full cost.
      if (model in perModel && perModel[model] === null) continue;
      perModel[model] = group.credits === null ? null : (perModel[model] ?? 0) + group.credits;
    }
  }
  const subAgent = r.initiatorBreakdown?.subAgent;
  if (subAgent) {
    bucket.subAgentTurns = (bucket.subAgentTurns ?? 0) + subAgent.turns;
  }
  if (r.creditsComplete === false) {
    bucket.partialRequests = (bucket.partialRequests ?? 0) + 1;
  }
}

/** A bucket with requests but none priced → credits: null. */
function settleCredits(bucket: BucketCounts): void {
  if (bucket.pricedRequests === 0 && bucket.unpricedRequests > 0) bucket.credits = null;
}

/** UTC-hour buckets over [fromTs, toTs], dense (every hour present). `credits`
 *  sums only priced requests; an all-unpriced hour is null (distinct from an
 *  empty hour's 0). Pure over the read rows. */
export function aggregateHourly(fromTs: string, toTs: string): HourlyBucket[] {
  const from = new Date(fromTs).getTime();
  const to = new Date(toTs).getTime();
  if (!isFinite(from) || !isFinite(to) || to < from) return [];
  const byHour = new Map<string, HourlyBucket>();
  const hourKey = (ms: number): string => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();

  const startHour = Math.floor(from / HOUR_MS) * HOUR_MS;
  for (let t = startHour; t <= to; t += HOUR_MS) {
    const hour = new Date(t).toISOString();
    byHour.set(hour, { hour, ...emptyCounts() });
  }
  for (const r of readUsageRecords(fromTs, toTs)) {
    const bucket = byHour.get(hourKey(new Date(r.ts).getTime()));
    if (bucket) accumulate(bucket, r);
  }
  for (const bucket of byHour.values()) settleCredits(bucket);
  return [...byHour.values()].sort((a, b) => a.hour.localeCompare(b.hour));
}

export interface DailyBucket extends BucketCounts {
  /** UTC date, YYYY-MM-DD. */
  day: string;
}

/** The window of `days` UTC calendar days ending with today (spec-usage-month):
 *  from UTC midnight `days - 1` days before today through `now`. */
export function dailyWindow(days: number, now: number = Date.now()): { from: string; to: string } {
  const d = new Date(now);
  const todayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return { from: new Date(todayStart - (days - 1) * DAY_MS).toISOString(), to: new Date(now).toISOString() };
}

/** Exactly `days` dense UTC-day buckets ending with today (the last one partial). */
export function aggregateDaily(days: number, now: number = Date.now()): DailyBucket[] {
  if (!Number.isInteger(days) || days < 1) return [];
  const { from, to } = dailyWindow(days, now);
  const byDay = new Map<string, DailyBucket>();
  const start = new Date(from).getTime();
  for (let i = 0; i < days; i++) {
    const day = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
    byDay.set(day, { day, ...emptyCounts() });
  }
  for (const r of readUsageRecords(from, to)) {
    const bucket = byDay.get(dayKey(r.ts));
    if (bucket) accumulate(bucket, r);
  }
  for (const bucket of byDay.values()) settleCredits(bucket);
  return [...byDay.values()];
}

export interface UsageSummary {
  days: number;
  /** Sum of priced credits, unrounded. */
  credits: number;
  requests: number;
  unpricedRequests: number;
  /** Priced requests where some turns were unpriced: credits under-report. */
  partialRequests: number;
  last7Credits: number;
  activeDays: number;
  /** Highest priced day; ties go to the most recent; null when nothing priced. */
  peak: { day: string; credits: number } | null;
}

/** Compact summary of the last `days` UTC days, for the session overview. */
export function summarizeUsage(days: number, now: number = Date.now()): UsageSummary {
  const buckets = aggregateDaily(days, now);
  const s: UsageSummary = { days, credits: 0, requests: 0, unpricedRequests: 0, partialRequests: 0, last7Credits: 0, activeDays: 0, peak: null };
  buckets.forEach((b, i) => {
    const requests = b.pricedRequests + b.unpricedRequests;
    s.requests += requests;
    s.unpricedRequests += b.unpricedRequests;
    s.partialRequests += b.partialRequests ?? 0;
    if (requests > 0) s.activeDays += 1;
    const credits = b.credits ?? 0;
    s.credits += credits;
    if (i >= buckets.length - 7) s.last7Credits += credits;
    if (b.pricedRequests > 0 && (s.peak === null || credits >= s.peak.credits)) s.peak = { day: b.day, credits };
  });
  return s;
}

const SUMMARY_TTL_MS = 60_000;
let summaryCache: { at: number; days: number; value: UsageSummary } | null = null;

/** `summarizeUsage`, computed at most once per minute (the overview is no-store). */
export function cachedUsageSummary(days: number, now: number = Date.now()): UsageSummary {
  if (summaryCache && summaryCache.days === days && now - summaryCache.at < SUMMARY_TTL_MS && now >= summaryCache.at) {
    return summaryCache.value;
  }
  const value = summarizeUsage(days, now);
  summaryCache = { at: now, days, value };
  return value;
}

/** Test seam. */
export function _resetUsageSummaryCache(): void {
  summaryCache = null;
}
