/**
 * Re-enable counts per tool (spec-tool-pins).
 *
 * A sliding month of four weekly buckets keyed by the UTC Monday that starts each
 * week, persisted at ~/.caco/tool-enable-stats.json. Fed from the
 * `caco_enable_tools` success path with the keys actually enabled. Every read prunes
 * against the clock, so an expired week never counts even when nothing was recorded.
 *
 * When the file is absent at startup, a one-time background scan of session history
 * seeds the buckets with proven enables (start paired with a successful completion).
 */

import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { createInterface } from 'readline';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { renameWithRetry } from './fs-retry.js';

export const WEEKS_KEPT = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_MS = 2000;

type Weeks = Record<string, Record<string, number>>;

let storeFile = join(process.env.CACO_TOOL_STATE_DIR || join(homedir(), '.caco'), 'tool-enable-stats.json');
let now: () => number = () => Date.now();
let weeks: Weeks = {};
let loaded = false;
let dirty = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** While the backfill runs, live enables are held here and merged into its result. */
let buffered: Array<{ at: number; keys: string[] }> | null = null;

/** The UTC Monday (YYYY-MM-DD) starting the week that contains `ms`. */
export function weekKey(ms: number): string {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * DAY_MS;
  return new Date(monday).toISOString().slice(0, 10);
}

/** The week keys still in the window: the current one and the three before it. */
function keptWeeks(): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < WEEKS_KEPT; i++) out.add(weekKey(now() - i * 7 * DAY_MS));
  return out;
}

function prune(): void {
  const keep = keptWeeks();
  for (const k of Object.keys(weeks)) if (!keep.has(k)) { delete weeks[k]; dirty = true; }
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    const data = JSON.parse(readFileSync(storeFile, 'utf8')) as { weeks?: unknown };
    if (data && typeof data.weeks === 'object' && data.weeks) weeks = data.weeks as Weeks;
  } catch {
    weeks = {};
  }
}

function writeNow(): void {
  timer = null;
  if (!dirty) return;
  try {
    mkdirSync(dirname(storeFile), { recursive: true });
    const tmp = `${storeFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, weeks }));
    renameWithRetry(tmp, storeFile);
    dirty = false;
  } catch (e) {
    console.warn('[TOOL-STATS] write failed:', e instanceof Error ? e.name : typeof e);
    schedule();
  }
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(writeNow, FLUSH_MS);
  (timer as { unref?: () => void }).unref?.();
}

function add(at: number, keys: Iterable<string>): void {
  const wk = weekKey(at);
  if (!keptWeeks().has(wk)) return;
  const bucket = (weeks[wk] ??= {});
  for (const k of keys) bucket[k] = (bucket[k] ?? 0) + 1;
  dirty = true;
}

/** Count one enable for each key, now. */
export function recordEnables(keys: readonly string[]): void {
  if (keys.length === 0) return;
  if (buffered) { buffered.push({ at: now(), keys: [...keys] }); return; }
  ensureLoaded();
  prune();
  add(now(), keys);
  schedule();
}

/** Re-enables per tool over the kept weeks. */
export function monthCounts(): Map<string, number> {
  ensureLoaded();
  prune();
  const out = new Map<string, number>();
  for (const bucket of Object.values(weeks)) {
    for (const [k, n] of Object.entries(bucket)) out.set(k, (out.get(k) ?? 0) + n);
  }
  return out;
}

/** Tools by month count, highest first (ties by key), skipping `exclude`. */
export function topEnabled(limit: number, opts: { min?: number; exclude?: ReadonlySet<string> } = {}): Array<{ key: string; count: number }> {
  return [...monthCounts()]
    .filter(([k, n]) => n > (opts.min ?? 0) && !opts.exclude?.has(k))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

/** Write pending counts now (shutdown). */
export function flushToolEnableStats(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  writeNow();
}

const ENABLED_RE = /Enabled \d+ tool\(s\): (.*?)\. They are NOT callable/;

/** The enabled keys in a `caco_enable_tools` result text, or null. */
export function parseEnabledKeys(text: string): string[] | null {
  const m = ENABLED_RE.exec(text);
  if (!m) return null;
  const keys = m[1].split(',').map(s => s.trim()).filter(Boolean);
  return keys.length ? keys : null;
}

/** Proven enables in one events.jsonl: a start paired with a successful completion. */
export async function scanEventsFile(file: string, sinceMs: number): Promise<Array<{ at: number; keys: string[] }>> {
  const starts = new Map<string, number>();
  const out: Array<{ at: number; keys: string[] }> = [];
  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('caco_enable_tools') && !line.includes('Enabled ')) continue;
    let ev: { type?: string; timestamp?: string; data?: Record<string, unknown> };
    try { ev = JSON.parse(line) as typeof ev; } catch { continue; }
    const d = ev.data ?? {};
    const id = typeof d.toolCallId === 'string' ? d.toolCallId : null;
    if (!id) continue;
    if (ev.type === 'tool.execution_start' && d.toolName === 'caco_enable_tools') {
      const at = Date.parse(ev.timestamp ?? '');
      const args = d.arguments as { names?: unknown } | undefined;
      if (!Number.isNaN(at) && at >= sinceMs && Array.isArray(args?.names) && args.names.length > 0) starts.set(id, at);
      continue;
    }
    if (ev.type === 'tool.execution_complete' && starts.has(id)) {
      const at = starts.get(id)!;
      starts.delete(id);
      if (d.success !== true) continue;
      const content = (d.result as { content?: unknown } | undefined)?.content;
      let text = typeof content === 'string' ? content : '';
      try { const j = JSON.parse(text) as { textResultForLlm?: unknown }; if (typeof j.textResultForLlm === 'string') text = j.textResultForLlm; } catch { /* plain text */ }
      const keys = parseEnabledKeys(text);
      if (keys) out.push({ at, keys });
    }
  }
  return out;
}

/** Seed from session history once, when no store exists. Never throws. */
export async function backfillIfAbsent(stateDir = join(homedir(), '.copilot', 'session-state')): Promise<number> {
  if (existsSync(storeFile)) return 0;
  buffered = [];
  const since = now() - WEEKS_KEPT * 7 * DAY_MS;
  const found: Array<{ at: number; keys: string[] }> = [];
  try {
    for (const dir of readdirSync(stateDir)) {
      const file = join(stateDir, dir, 'events.jsonl');
      try {
        if (statSync(file).mtimeMs < since) continue;
        found.push(...await scanEventsFile(file, since));
      } catch { /* missing or unreadable file */ }
    }
  } catch (e) {
    console.warn('[TOOL-STATS] backfill scan failed:', e instanceof Error ? e.name : typeof e);
  }
  const live = buffered;
  buffered = null;
  ensureLoaded();
  for (const r of [...found, ...live]) add(r.at, r.keys);
  dirty = true;
  writeNow();
  return found.length;
}

/** Test-only. */
export function _resetToolEnableStatsForTest(opts: { file?: string; now?: () => number } = {}): void {
  if (timer) clearTimeout(timer);
  timer = null;
  weeks = {};
  loaded = false;
  dirty = false;
  buffered = null;
  if (opts.file) storeFile = opts.file;
  now = opts.now ?? (() => Date.now());
}
