/**
 * Automatic-turn budget (spec-runaway-safety Layer 3).
 *
 * Counts admitted automatic turns per session and across the instance in a
 * rolling hour. A human turn resets the session's window. The timestamps are
 * persisted so a restart does not grant a fresh budget. Pure apart from the
 * injected clock and persist callback.
 */

export const HOUR_MS = 60 * 60 * 1000;

export interface AutoTurnLimits {
  /** Per session per rolling hour; 0 disables. */
  perSession: number;
  /** Across all sessions per rolling hour; 0 disables. */
  instance: number;
}

export interface AutoTurnSnapshot {
  version: 1;
  sessions: Record<string, number[]>;
  instance: number[];
}

export type BudgetCheck =
  | { ok: true }
  | { ok: false; scope: 'session' | 'instance'; count: number; limit: number; retryAfterSec: number };

export class AutoTurnBudget {
  private sessions = new Map<string, number[]>();
  private instance: number[] = [];

  constructor(private readonly opts: { now: () => number; persist?: (s: AutoTurnSnapshot) => void }) {}

  load(s: AutoTurnSnapshot | null | undefined): void {
    this.sessions.clear();
    this.instance = [];
    if (!s || s.version !== 1) return;
    const valid = (v: unknown): number[] => Array.isArray(v) ? v.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)) : [];
    for (const [id, ts] of Object.entries(s.sessions ?? {})) {
      const list = valid(ts);
      if (list.length) this.sessions.set(id, list);
    }
    this.instance = valid(s.instance);
    this.prune();
  }

  snapshot(): AutoTurnSnapshot {
    this.prune();
    return { version: 1, sessions: Object.fromEntries(this.sessions), instance: [...this.instance] };
  }

  /** Automatic turns admitted for the session in the last hour. */
  count(sessionId: string): number {
    const cutoff = this.opts.now() - HOUR_MS;
    return (this.sessions.get(sessionId) ?? []).filter(t => t > cutoff).length;
  }

  instanceCount(): number {
    const cutoff = this.opts.now() - HOUR_MS;
    return this.instance.filter(t => t > cutoff).length;
  }

  check(sessionId: string, limits: AutoTurnLimits): BudgetCheck {
    this.prune();
    const now = this.opts.now();
    const own = this.sessions.get(sessionId) ?? [];
    if (limits.perSession > 0 && own.length >= limits.perSession) {
      return { ok: false, scope: 'session', count: own.length, limit: limits.perSession, retryAfterSec: retryAfter(own, limits.perSession, now) };
    }
    if (limits.instance > 0 && this.instance.length >= limits.instance) {
      return { ok: false, scope: 'instance', count: this.instance.length, limit: limits.instance, retryAfterSec: retryAfter(this.instance, limits.instance, now) };
    }
    return { ok: true };
  }

  /** Record one admitted automatic turn (call only after `check` passed). */
  reserve(sessionId: string): void {
    const now = this.opts.now();
    const own = this.sessions.get(sessionId) ?? [];
    own.push(now);
    this.sessions.set(sessionId, own);
    this.instance.push(now);
    this.persist();
  }

  /** Undo the latest reservation for a send that never reached the SDK. */
  release(sessionId: string): void {
    const own = this.sessions.get(sessionId);
    if (!own?.length) return;
    const at = own.pop()!;
    if (!own.length) this.sessions.delete(sessionId);
    const i = this.instance.lastIndexOf(at);
    if (i >= 0) this.instance.splice(i, 1);
    this.persist();
  }

  /** A human turn: the session starts a new window. The instance window stays. */
  resetSession(sessionId: string): void {
    if (!this.sessions.delete(sessionId)) return;
    this.persist();
  }

  private prune(): void {
    const cutoff = this.opts.now() - HOUR_MS;
    for (const [id, ts] of this.sessions) {
      const kept = ts.filter(t => t > cutoff);
      if (kept.length) this.sessions.set(id, kept); else this.sessions.delete(id);
    }
    this.instance = this.instance.filter(t => t > cutoff);
  }

  private persist(): void {
    if (!this.opts.persist) return;
    try { this.opts.persist(this.snapshot()); } catch { /* the in-memory budget still applies */ }
  }
}

/** Seconds until enough of the oldest entries leave the window to admit one more. */
function retryAfter(sorted: number[], limit: number, now: number): number {
  const oldest = sorted[sorted.length - limit] ?? sorted[0] ?? now;
  return Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
}
