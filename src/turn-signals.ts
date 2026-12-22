/**
 * Per-session raw signals for the spend ledger (spec-cost-attribution Part 1).
 *
 * Session code notes events (exclusion changes, recreates, compactions) and the
 * ledger takes a snapshot per charge. Pending flags are consumed by the next ROOT
 * usage only: idle time and "what changed since last time" are about the root
 * agent's own prompt, not a sub-agent's. In memory; a restart starts fresh, and
 * the first charge after it is marked by the resume note.
 */

export type RecreateReason = 'create' | 'resume' | 'warm-recreate' | 'mcp-reload' | 'model-switch';

export interface TurnSignals {
  /** Since this session's previous root usage. Absent when unknown. */
  idleMs?: number;
  exclusionsRev: number;
  exclusionsChanged?: boolean;
  recreated?: RecreateReason;
  compacted?: boolean;
  modelChanged?: boolean;
}

interface State {
  rev: number;
  revAtLastRoot: number;
  /** Sorted, joined excluded-tool keys last sent; absent until first seen. */
  exclusions?: string;
  lastRootAt?: number;
  lastRootModel?: string;
  recreated?: RecreateReason;
  compacted?: boolean;
}

const states = new Map<string, State>();

function get(sessionId: string): State {
  let s = states.get(sessionId);
  if (!s) { s = { rev: 0, revAtLastRoot: 0 }; states.set(sessionId, s); }
  return s;
}

/** The excluded-tool set sent to the SDK (live update or create/resume seed).
 *  Bumps the revision only when the set differs from the last one seen; the
 *  first set seen in this process is a baseline, not a change. */
export function noteExclusionsSet(sessionId: string, excluded: readonly string[]): void {
  const s = get(sessionId);
  const key = [...new Set(excluded)].sort().join('\n');
  if (s.exclusions !== undefined && s.exclusions !== key) s.rev += 1;
  s.exclusions = key;
}

/** The SDK session was created or re-attached. Latest reason wins. */
export function noteRecreated(sessionId: string, reason: RecreateReason): void {
  get(sessionId).recreated = reason;
}

export function noteCompaction(sessionId: string): void {
  get(sessionId).compacted = true;
}

/** Snapshot the signals for one charge. A root charge consumes the pending flags. */
export function takeTurnSignals(sessionId: string, opts: { root: boolean; model: string | null; now: number }): TurnSignals {
  const s = get(sessionId);
  if (!opts.root) return { exclusionsRev: s.rev };
  const out: TurnSignals = { exclusionsRev: s.rev };
  if (s.lastRootAt !== undefined) out.idleMs = Math.max(0, opts.now - s.lastRootAt);
  if (s.rev !== s.revAtLastRoot) out.exclusionsChanged = true;
  if (s.recreated) out.recreated = s.recreated;
  if (s.compacted) out.compacted = true;
  if (opts.model && s.lastRootModel && opts.model !== s.lastRootModel) out.modelChanged = true;
  s.lastRootAt = opts.now;
  s.revAtLastRoot = s.rev;
  if (opts.model) s.lastRootModel = opts.model;
  s.recreated = undefined;
  s.compacted = undefined;
  return out;
}

export function forgetTurnSignals(sessionId: string): void {
  states.delete(sessionId);
}

export function _resetTurnSignals(): void {
  states.clear();
}
