/**
 * Spend attribution views (spec-cost-attribution Part 1). Pure: takes the
 * breaker's window attribution and the ledger lines for the same window and
 * adds, per top session, turn counts, models, cache-write credits and
 * "coincided with" hints.
 *
 * Hints are non-additive diagnostics. A turn that wrote cache after an idle gap
 * AND a tool change counts its write credits under both, so the per-hint
 * figures never sum to a breakdown.
 */

import type { SessionSpend, WindowAttribution } from './cost-breaker.js';
import type { TurnSpend } from './turn-ledger.js';

export const IDLE_HINT_MS = 300_000;

export type SpendHint = 'idle' | 'tools' | 'first' | 'resume' | 'recreate' | 'mcp-reload' | 'model-switch' | 'compaction' | 'unknown';

export interface SessionDetail extends SessionSpend {
  title?: string;
  turns: number;
  subAgentTurns: number;
  models: string[];
  /** Cache-write tokens priced at the input rate the charges used. */
  writeCredits: number;
  /** Write credits on turns that coincided with each hint (non-additive). */
  hints: Partial<Record<SpendHint, number>>;
  /** Ledger credits for this session in the window (may trail the breaker's). */
  ledgerCredits: number;
}

export interface AttributionView extends Omit<WindowAttribution, 'top'> {
  top: SessionDetail[];
}

/** The hints a turn coincided with; empty for a turn that wrote no cache. */
export function hintsFor(t: TurnSpend): SpendHint[] {
  if (!(t.cacheWriteTokens && t.cacheWriteTokens > 0)) return [];
  const out: SpendHint[] = [];
  if (typeof t.idleMs === 'number' && t.idleMs > IDLE_HINT_MS) out.push('idle');
  if (t.exclusionsChanged) out.push('tools');
  switch (t.recreated) {
    case 'create': out.push('first'); break;
    case 'resume': out.push('resume'); break;
    case 'warm-recreate': out.push('recreate'); break;
    case 'mcp-reload': out.push('mcp-reload'); break;
    case 'model-switch': out.push('model-switch'); break;
  }
  if (t.modelChanged && !out.includes('model-switch')) out.push('model-switch');
  if (t.compacted) out.push('compaction');
  if (out.length === 0) out.push('unknown');
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function enrichAttribution(
  a: WindowAttribution,
  lines: readonly TurnSpend[],
  titleOf: (sessionId: string) => string | undefined,
): AttributionView {
  const bySession = new Map<string, TurnSpend[]>();
  for (const l of lines) {
    let arr = bySession.get(l.sessionId);
    if (!arr) { arr = []; bySession.set(l.sessionId, arr); }
    arr.push(l);
  }
  const top = a.top.map((s): SessionDetail => {
    const ls = bySession.get(s.sessionId) ?? [];
    const hints: Partial<Record<SpendHint, number>> = {};
    let write = 0;
    let ledger = 0;
    let sub = 0;
    const models = new Set<string>();
    for (const l of ls) {
      ledger += l.credits;
      if (l.model) models.add(l.model);
      if (l.initiator && l.initiator !== 'root') sub += 1;
      const w = l.writeCredits ?? 0;
      write += w;
      for (const h of hintsFor(l)) hints[h] = (hints[h] ?? 0) + w;
    }
    for (const k of Object.keys(hints) as SpendHint[]) hints[k] = r2(hints[k]!);
    const title = titleOf(s.sessionId);
    return {
      ...s,
      ...(title && { title }),
      turns: ls.length,
      subAgentTurns: sub,
      models: [...models],
      writeCredits: r2(write),
      hints,
      ledgerCredits: r2(ledger),
    };
  });
  return { ...a, top };
}
