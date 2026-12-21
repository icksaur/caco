/**
 * Safety notice (spec-runaway-safety): the one visible trace of a runaway-safety
 * stop on a session. Persisted in meta (`safetyNotice`), pushed live to the chat
 * as a `caco.safety` event (shown in its own keyed notice element), put on the pager as
 * its own card, and announced once through the idle feed, which drives the
 * desktop notification. A human turn clears it.
 */

import type { SafetyNotice, SessionMeta } from './session-meta-store.js';

export interface SafetyNoticeDeps {
  updateMeta: (sessionId: string, mutate: (m: SessionMeta) => void) => boolean;
  getMeta: (sessionId: string) => SessionMeta | undefined;
  broadcast: (sessionId: string, event: { type: string; data: Record<string, unknown> }) => void;
  /** Announce the stop (idle feed -> pager attention -> desktop notification). */
  announce: (sessionId: string, message: string, kind: string) => void;
  /** Wake the pager's long poll. */
  bump: () => void;
  now: () => number;
}

let deps: SafetyNoticeDeps | null = null;
let breakerLatched: () => boolean = () => false;

/** Wire the real effects (server boot) or fakes (tests). Unset: notices are no-ops. */
export function setSafetyNoticeDeps(d: SafetyNoticeDeps | null): void {
  deps = d;
}

/** Where the cost breaker's latch is read (dispatch-admission wires the live one). */
export function setBreakerLatchedProvider(fn: () => boolean): void {
  breakerLatched = fn;
}

/**
 * The notice as it should be shown now. A layer-4 (cost breaker) notice stands
 * only while the breaker is tripped: once someone resumes automation the stop is
 * over, even for a session that has not run a turn since. Other layers stand until
 * a human turn (or, for herd pauses, a herd change) clears them.
 */
export function activeSafetyNotice(notice: SafetyNotice | undefined | null): SafetyNotice | undefined {
  if (!notice) return undefined;
  if (notice.layer === 4 && !breakerLatched()) return undefined;
  return notice;
}

/**
 * Record a stop. Idempotent per layer and message: a notice already standing
 * for the same stop is not re-announced, so a refused loop notifies once.
 * Returns true when a new notice was written.
 */
export function setSafetyNotice(sessionId: string, layer: SafetyNotice['layer'], message: string): boolean {
  if (!deps) return false;
  const d = deps;
  const existing = d.getMeta(sessionId)?.safetyNotice;
  if (existing && existing.layer === layer && existing.message === message) return false;
  const notice: SafetyNotice = { layer, message, at: new Date(d.now()).toISOString() };
  const written = d.updateMeta(sessionId, m => { m.safetyNotice = notice; });
  d.broadcast(sessionId, { type: 'caco.safety', data: { ...notice } });
  if (!written) return false;
  d.bump();
  d.announce(sessionId, message, d.getMeta(sessionId)?.kind ?? 'interactive');
  return true;
}

/** Clear the notice (a human turn). Returns true when one was cleared. */
export function clearSafetyNotice(sessionId: string): boolean {
  if (!deps) return false;
  const d = deps;
  if (!d.getMeta(sessionId)?.safetyNotice) return false;
  const written = d.updateMeta(sessionId, m => { m.safetyNotice = undefined; });
  if (written) {
    d.bump();
    d.broadcast(sessionId, { type: 'caco.safety', data: { cleared: true } });
  }
  return written;
}
