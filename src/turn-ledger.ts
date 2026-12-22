/**
 * Per-charge spend ledger (spec-cost-attribution Part 1): one JSON line per
 * charge the cost breaker accepts, in `<dir>/YYYY-MM-DD.jsonl` (UTC days). It
 * carries the raw signals the usage applet turns into "coincided with" hints.
 *
 * Off until `initTurnLedger` points it at a directory (server boot), so tests
 * and tools that never boot the server write nothing.
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'fs';
import { join } from 'path';
import type { ChargeSource } from './cost-breaker.js';
import type { RecreateReason } from './turn-signals.js';

export const LEDGER_RETENTION_DAYS = 30;

export interface TurnSpend {
  ts: string;
  sessionId: string;
  credits: number;
  source: ChargeSource;
  turnId?: string;
  model?: string;
  initiator?: 'root' | 'sub-agent' | 'mcp-sampling';
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** cacheWriteTokens priced at the input rate the charge used. */
  writeCredits?: number;
  idleMs?: number;
  exclusionsRev?: number;
  exclusionsChanged?: boolean;
  recreated?: RecreateReason;
  compacted?: boolean;
  modelChanged?: boolean;
}

let dir: string | null = null;

export function initTurnLedger(d: string | null, now = Date.now()): void {
  dir = d;
  if (!d) return;
  try {
    mkdirSync(d, { recursive: true });
    const cutoff = dayKey(now - LEDGER_RETENTION_DAYS * 86_400_000);
    for (const f of readdirSync(d)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1] < cutoff) { try { unlinkSync(join(d, f)); } catch { /* ignore */ } }
    }
  } catch { /* the ledger is best-effort */ }
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function appendTurnSpend(rec: TurnSpend): void {
  if (!dir) return;
  try {
    appendFileSync(join(dir, `${dayKey(Date.parse(rec.ts))}.jsonl`), JSON.stringify(rec) + '\n');
  } catch { /* best-effort: views report the gap as unattributed */ }
}

/** Ledger lines with `from <= ts < to`. */
export function readTurnSpends(fromMs: number, toMs: number): TurnSpend[] {
  if (!dir) return [];
  const out: TurnSpend[] = [];
  for (let day = Date.parse(dayKey(fromMs)); day < toMs; day += 86_400_000) {
    let text: string;
    try { text = readFileSync(join(dir, `${dayKey(day)}.jsonl`), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line) as TurnSpend;
        const t = Date.parse(r.ts);
        if (typeof r.sessionId === 'string' && typeof r.credits === 'number' && t >= fromMs && t < toMs) out.push(r);
      } catch { /* skip a torn line */ }
    }
  }
  return out;
}
