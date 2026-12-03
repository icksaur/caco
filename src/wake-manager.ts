/**
 * Session self-wake manager (spec-session-wake). Owns `meta.wake` and its
 * in-memory index, runs the per-tick decision, fires wakes, and settles each
 * wake when its turn really ends. All I/O is injected (see wake-runtime.ts for
 * the real wiring) so the loop is unit-testable with fakes.
 */

import type { SessionMeta, WakeState, WakeDeferKind } from './session-meta-store.js';
import { decideWake, buildWakePrompt, resolveWakeAt, type WakeWindowSpec } from './wake-core.js';
import type { TurnOutcome } from './turn-outcome.js';
import {
  carryHistory, emptyCounters, finishRun, noteRetry as withRetry, recordDefer, sanitizeWakeHistory, startRun, undoStart,
} from './wake-history.js';

export interface WakeConfig {
  minHours: number;
  maxHours: number;
  noteMax: number;
  maxActive: number;
  maxRunning: number;
  maxFailures: number;
  humanQuietMs: number;
  expireMs: number;
  turnTimeoutMs: number;
  window: WakeWindowSpec;
  archiveFolder: string;
  /** First retry delay after a failure; doubles per failure, capped at the cadence. */
  retryBaseMs: number;
}

/** Backoff for the Nth consecutive failure (1-based): base * 2^(n-1), capped at
 *  the cadence, with +/-20% jitter so wakes that failed together do not retry together. */
export function wakeRetryDelayMs(failures: number, baseMs: number, cadenceMs: number, random: () => number): number {
  const raw = Math.min(cadenceMs, baseMs * 2 ** Math.max(0, failures - 1));
  return Math.round(raw * (0.8 + 0.4 * random()));
}

export interface WakeManagerDeps {
  now(): number;
  listSessionIds(): string[];
  getMeta(id: string): SessionMeta | undefined;
  /** Read-modify-write that never creates a missing meta. False = not written. */
  updateMeta(id: string, mutate: (m: SessionMeta) => void): boolean;
  isBusy(id: string): boolean;
  /** POST the wake prompt as `source:'scheduler'`; resolves the HTTP status, or the
   *  status plus the error `code` from the body. */
  post(id: string, prompt: string): Promise<number | { status: number; code?: string }>;
  markUnobserved(id: string): void;
  toolDisabled(): boolean;
  log?(msg: string): void;
  /** Jitter source; Math.random by default. */
  random?(): number;
  config: WakeConfig;
}

export type WakeSetResult = { ok: true; wake: WakeState } | { ok: false; error: string };

const iso = (ms: number) => new Date(ms).toISOString();
const DAY_MS = 24 * 60 * 60 * 1000;
/** A repeated defer of the same kind for the same dueAt is persisted at most this often;
 *  the ticks in between are counted in memory and merged into the next write. */
const DEFER_PERSIST_MS = 60 * 60 * 1000;
/** The scheduling fields a 409 restore puts back (history and counters are kept). */
const SCHEDULING_KEYS = ['nextWakeAt', 'lastWakeAt', 'lastResult', 'lastError', 'finalWakeAt'] as const;

function restoreScheduling(next: WakeState, prev: WakeState): void {
  const n = next as unknown as Record<string, unknown>;
  const p = prev as unknown as Record<string, unknown>;
  for (const k of SCHEDULING_KEYS) {
    if (p[k] === undefined) delete n[k]; else n[k] = p[k];
  }
}

export function createWakeManager(deps: WakeManagerDeps) {
  const cfg = deps.config;
  const index = new Map<string, WakeState>();
  let executing = false;
  /** Sessions whose wake POST is in flight. An outcome that arrives meanwhile is
   *  held here: it may belong to a human turn that won the race (then the POST
   *  gets 409 and the outcome is dropped), or to the wake's own fast turn (then
   *  it is applied once the POST is accepted). Only the first outcome is kept. */
  const inFlight = new Map<string, { outcome: TurnOutcome; reason?: string } | null>();
  /** Unpersisted defer ticks per session, keyed by the dueAt they deferred. */
  const deferBuf = new Map<string, { dueAt: string; count: number }>();
  const log = (msg: string) => deps.log?.(`[WAKE] ${msg}`);

  /** The single write path for `meta.wake`; keeps the index in step. */
  function write(id: string, mutate: (cur: WakeState | undefined, meta: SessionMeta) => WakeState | undefined): WakeState | undefined {
    let out: WakeState | undefined;
    const ok = deps.updateMeta(id, m => {
      out = mutate(m.wake ? { ...m.wake } : undefined, m);
      if (out) m.wake = out; else delete m.wake;
    });
    if (!ok) { index.delete(id); return undefined; }
    if (out) index.set(id, { ...out }); else index.delete(id);
    return out;
  }

  function refresh(id: string): void {
    const w = deps.getMeta(id)?.wake;
    if (w) index.set(id, { ...w }); else index.delete(id);
  }

  /** Close a slot that cannot settle (restart, transfer): an `interrupted` run,
   *  not counted as a failure. */
  function interrupt(cur: WakeState, meta: SessionMeta, reason: string, lastError: string): WakeState {
    const next: WakeState = { ...cur };
    if (next.lastResult === 'running') { next.lastResult = 'error'; next.lastError = lastError; }
    return finishRun(next, { nowMs: deps.now(), outcome: 'interrupted', reason, offerAt: meta.responseOptionsAt });
  }

  /** Boot: rebuild the index from meta. A `running` wake cannot survive a
   *  restart, so it is recorded as interrupted (not counted as a failure). */
  function rebuild(): void {
    index.clear();
    deferBuf.clear();
    for (const id of deps.listSessionIds()) {
      const w = deps.getMeta(id)?.wake;
      if (!w) continue;
      if (w.lastResult === 'running' || w.pendingRun) {
        write(id, (cur, m) => cur && interrupt(cur, m, 'restart', 'interrupted by restart'));
      } else {
        index.set(id, { ...w });
      }
    }
  }

  function activeCount(excluding?: string): number {
    let n = 0;
    for (const [id, w] of index) if (id !== excluding && !w.pausedReason) n++;
    return n;
  }

  function runningCount(): number {
    let n = 0;
    for (const w of index.values()) if (w.lastResult === 'running') n++;
    return n;
  }

  function set(id: string, everyHours: unknown, note?: unknown, at?: unknown): WakeSetResult {
    if (typeof everyHours !== 'number' || !Number.isInteger(everyHours) || everyHours < cfg.minHours || everyHours > cfg.maxHours) {
      return { ok: false, error: `everyHours must be a whole number from ${cfg.minHours} to ${cfg.maxHours}.` };
    }
    if (note !== undefined && typeof note !== 'string') return { ok: false, error: 'note must be a string.' };
    const trimmed = typeof note === 'string' ? note.trim() : '';
    if (trimmed.length > cfg.noteMax) return { ok: false, error: `note must be at most ${cfg.noteMax} characters.` };
    if (at !== undefined && typeof at !== 'string') return { ok: false, error: 'at must be a string.' };
    const now = deps.now();
    let firstAt = now + everyHours * 60 * 60 * 1000;
    if (typeof at === 'string' && at.trim()) {
      const r = resolveWakeAt(at, now, cfg.window);
      if (!r.ok) return { ok: false, error: r.error };
      firstAt = r.ms;
    }
    if (activeCount(id) >= cfg.maxActive) {
      return { ok: false, error: `Wake limit reached: at most ${cfg.maxActive} sessions may have an active wake.` };
    }
    if (!deps.getMeta(id)) return { ok: false, error: 'Session metadata not found.' };
    const wake = write(id, prev => {
      // Re-arming from inside a running wake keeps that wake's bookkeeping, so
      // the turn still settles (and a final wake still pauses) when it ends.
      const running = prev?.lastResult === 'running';
      const next: WakeState = {
        everyMinutes: everyHours * 60,
        registeredAt: prev?.registeredAt ?? iso(now),
        nextWakeAt: iso(firstAt),
        consecutiveFailures: running ? prev!.consecutiveFailures : 0,
      };
      if (trimmed) next.note = trimmed;
      if (prev?.lastWakeAt) next.lastWakeAt = prev.lastWakeAt;
      if (prev?.lastResult) next.lastResult = prev.lastResult;
      if (prev?.lastError) next.lastError = prev.lastError;
      if (running && prev?.finalWakeAt) next.finalWakeAt = prev.finalWakeAt;
      // History and counters survive a re-arm; only `clear` drops them.
      if (prev) carryHistory(prev, next, running);
      else { next.slotSeq = 0; next.counters = emptyCounters(); next.historySince = next.registeredAt; }
      return next;
    });
    if (!wake) return { ok: false, error: 'Could not write session metadata.' };
    log(`set ${id.slice(0, 8)} every ${everyHours}h, first ${iso(firstAt)}`);
    return { ok: true, wake };
  }

  function clear(id: string): boolean {
    const had = !!(index.get(id) ?? deps.getMeta(id)?.wake);
    deferBuf.delete(id);
    if (had) { write(id, () => undefined); log(`cleared ${id.slice(0, 8)}`); }
    return had;
  }

  function get(id: string): WakeState | undefined {
    return deps.getMeta(id)?.wake;
  }

  function list(): Array<{ sessionId: string; wake: WakeState }> {
    return [...index].map(([sessionId, wake]) => ({ sessionId, wake: { ...wake } }));
  }

  /** Record a running wake's outcome at the REAL end of its turn. */
  function settle(id: string, outcome: TurnOutcome, reason?: string): void {
    if (inFlight.has(id)) {
      if (!inFlight.get(id)) inFlight.set(id, { outcome, reason });
      return;
    }
    finish(id, outcome, reason);
  }

  /** A transient retry of a running wake's turn: counted once, at settle. */
  function noteRetry(id: string, attempt: number): void {
    if (index.get(id)?.lastResult !== 'running') return;
    write(id, cur => (cur && cur.lastResult === 'running' && cur.pendingRun ? withRetry(cur, attempt) : cur));
  }

  /** Settle a running wake; `rejected` is a fire whose POST failed (a failure, like `error`). */
  function finish(id: string, outcome: TurnOutcome | 'rejected', reason?: string): void {
    if (index.get(id)?.lastResult !== 'running') return;
    let paused: WakeState['pausedReason'];
    write(id, (cur, meta) => {
      if (!cur || cur.lastResult !== 'running') return cur;
      const next: WakeState = { ...cur };
      if (outcome === 'ok') {
        next.lastResult = 'ok';
        delete next.lastError;
        next.consecutiveFailures = 0;
      } else if (outcome === 'cancelled') {
        // The user stopped it: neither a success nor a failure.
        next.lastResult = 'cancelled';
        delete next.lastError;
      } else {
        next.lastResult = 'error';
        next.lastError = reason ?? 'error';
        next.consecutiveFailures = (cur.consecutiveFailures ?? 0) + 1;
        if (next.consecutiveFailures >= cfg.maxFailures) next.pausedReason = 'failures';
        else {
          // Most failures are transient (network not up yet after sleep), so
          // retry well before the next cadence slot rather than hours later.
          const retryAt = deps.now() + wakeRetryDelayMs(next.consecutiveFailures, cfg.retryBaseMs, cur.everyMinutes * 60_000, deps.random ?? Math.random);
          if (retryAt < Date.parse(cur.nextWakeAt)) next.nextWakeAt = iso(retryAt);
        }
      }
      if (next.finalWakeAt && !next.pausedReason) next.pausedReason = 'expired';
      paused = next.pausedReason;
      const runReason = outcome === 'ok' ? undefined : outcome === 'cancelled' ? reason : next.lastError;
      return finishRun(next, { nowMs: deps.now(), outcome, reason: runReason, offerAt: meta.responseOptionsAt });
    });
    if (paused) {
      log(`paused ${id.slice(0, 8)} (${paused})`);
      deps.markUnobserved(id);
    }
  }

  async function fire(id: string, wake: WakeState, final: boolean, now: number): Promise<boolean> {
    const prompt = buildWakePrompt({
      nowMs: now, wake, final,
      timeZone: cfg.window?.timeZone,
      expireDays: Math.round(cfg.expireMs / DAY_MS),
    });
    const prev = { ...wake };
    let slot = 0;
    write(id, (cur, meta) => {
      if (!cur) return cur;
      let next: WakeState = { ...cur, lastWakeAt: iso(now), lastResult: 'running', nextWakeAt: iso(now + cur.everyMinutes * 60 * 1000) };
      delete next.lastError;
      if (final) next.finalWakeAt = iso(now);
      next = startRun(next, {
        nowMs: now, dueAt: cur.nextWakeAt, final,
        offerBaseline: meta.responseOptionsAt ?? null, lastHumanAt: meta.lastUsedAt,
      });
      slot = next.pendingRun?.slot ?? 0;
      return next;
    });
    deferBuf.delete(id);
    let status = 0;
    let code: string | undefined;
    inFlight.set(id, null);
    try {
      const r = await deps.post(id, prompt);
      if (typeof r === 'number') status = r; else ({ status, code } = r);
    } catch { status = 0; }
    const held = inFlight.get(id);
    inFlight.delete(id);
    if (status >= 200 && status < 300) {
      log(`fired ${id.slice(0, 8)}${final ? ' (final)' : ''}`);
      if (held) finish(id, held.outcome, held.reason);
      return true;
    }
    const skipReason = status === 409 && code === 'SESSION_IN_USE' ? 'open in another app'
      : status === 429 && code === 'AUTO_TURN_BUDGET' ? 'automatic-turn budget reached'
      : status === 503 && code === 'COST_BREAKER' ? 'cost breaker tripped'
      : null;
    if (skipReason) {
      // Open in another app (spec-session-in-use) or refused by a runaway-safety
      // limit (spec-runaway-safety): skip this occurrence. The slot advances
      // (unlike a busy defer) and nothing counts as a failure. A skipped final
      // occurrence still expires the wake, as a fired one would.
      let expired = false;
      write(id, cur => {
        if (!cur || cur.lastResult !== 'running') return cur;
        const advanced = cur.nextWakeAt;
        const next = undoStart(cur, slot, prev);
        restoreScheduling(next, prev);
        next.nextWakeAt = advanced;
        next.lastResult = 'skipped';
        next.lastError = skipReason;
        if (final) {
          next.finalWakeAt = iso(now);
          if (!next.pausedReason) next.pausedReason = 'expired';
          expired = next.pausedReason === 'expired';
        }
        return next;
      });
      log(`skipped ${id.slice(0, 8)}: ${skipReason}`);
      if (expired) {
        log(`paused ${id.slice(0, 8)} (expired)`);
        deps.markUnobserved(id);
      }
      return false;
    }
    if (status === 409) {
      // Lost a race with a human send: the same as a busy defer. Restore the
      // pre-fire scheduling fields so nothing advanced, and undo the slot. No
      // run is recorded; history and counters added since are kept.
      write(id, cur => {
        if (!cur || cur.lastResult !== 'running') return cur;
        const next = undoStart(cur, slot, prev);
        restoreScheduling(next, prev);
        return next;
      });
      return false;
    }
    if (!status && deps.isBusy(id)) {
      // The POST gave up (the route waits for the session to resume, which can
      // outlast the HTTP timeout while the network comes up) but the dispatch is
      // still going. Leave it running: the turn's real end settles it, and the
      // turn timeout still catches a hang.
      log(`fire ${id.slice(0, 8)}: request timed out, turn still dispatching`);
      if (held) finish(id, held.outcome, held.reason);
      return true;
    }
    finish(id, 'rejected', status ? `HTTP ${status}` : 'network error');
    return false;
  }

  function takeBuffered(id: string, dueAt: string): number {
    const b = deferBuf.get(id);
    deferBuf.delete(id);
    return b && b.dueAt === dueAt ? b.count : 0;
  }

  /** A deferring tick for a due wake (`nextWakeAt` unchanged). One record per
   *  dueAt; repeats of the same kind persist at most once per DEFER_PERSIST_MS. */
  function noteDefer(id: string, w: WakeState, kind: WakeDeferKind, now: number): void {
    const dueAt = w.nextWakeAt;
    const rec = w.defers?.find(x => x.dueAt === dueAt);
    if (rec && rec.kind === kind && now - Date.parse(rec.last) < DEFER_PERSIST_MS) {
      const b = deferBuf.get(id);
      deferBuf.set(id, { dueAt, count: (b?.dueAt === dueAt ? b.count : 0) + 1 });
      return;
    }
    const count = takeBuffered(id, dueAt) + 1;
    write(id, cur => (cur && cur.nextWakeAt === dueAt ? recordDefer(cur, { dueAt, kind, nowMs: now, count }) : cur));
  }

  async function tick(): Promise<void> {
    if (executing) return;
    executing = true;
    try {
      if (deps.toolDisabled()) return;
      const now = deps.now();
      for (const [id, w] of [...index]) {
        if (w.lastResult === 'running' && w.lastWakeAt && now - Date.parse(w.lastWakeAt) > cfg.turnTimeoutMs) {
          settle(id, 'error', 'no idle within timeout');
        }
      }
      let running = runningCount();
      const due = [...index]
        .filter(([, w]) => !w.pausedReason && w.lastResult !== 'running' && Date.parse(w.nextWakeAt) <= now)
        .sort((a, b) => Date.parse(a[1].nextWakeAt) - Date.parse(b[1].nextWakeAt));
      for (const [id] of due) {
        const meta = deps.getMeta(id);
        if (!meta?.wake) { index.delete(id); continue; }
        // Staged for archive: suspended, not cleared, so a drag out of the folder
        // resumes it exactly as it was. nextWakeAt is left alone, so a rescued
        // overdue wake fires on the next tick (still subject to the defers).
        if (meta.folder === cfg.archiveFolder) { noteDefer(id, meta.wake, 'archived', now); continue; }
        const d = decideWake({
          wake: meta.wake, nowMs: now, lastHumanAt: meta.lastUsedAt, busy: deps.isBusy(id),
          runningCount: running, window: cfg.window, expireMs: cfg.expireMs,
          humanQuietMs: cfg.humanQuietMs, maxRunning: cfg.maxRunning,
        });
        if (d.kind === 'defer-window') {
          const count = takeBuffered(id, meta.wake.nextWakeAt) + 1;
          write(id, cur => cur && {
            ...recordDefer(cur, { dueAt: cur.nextWakeAt, kind: 'window', nowMs: now, count }),
            nextWakeAt: iso(d.nextAtMs),
          });
        } else if (d.kind === 'defer-busy') {
          noteDefer(id, meta.wake, 'busy', now);
        } else if (d.kind === 'defer-human') {
          noteDefer(id, meta.wake, 'human', now);
        } else if (d.kind === 'defer-concurrency') {
          noteDefer(id, meta.wake, 'concurrency', now);
        } else if (d.kind === 'fire') {
          running++;
          if (!(await fire(id, meta.wake, d.final, now))) running--;
        }
      }
    } finally {
      executing = false;
    }
  }

  /** Imported session (spec-session-wake, Import). A migration export keeps the
   *  wake armed; a plain copy arrives paused so two machines never wake one session.
   *  Imported history is validated first; a pending run becomes `interrupted`. */
  function applyImport(id: string, migrated: boolean): void {
    const w = deps.getMeta(id)?.wake;
    deferBuf.delete(id);
    if (!w) { index.delete(id); return; }
    write(id, (cur, meta) => {
      if (!cur) return cur;
      const next = interrupt(sanitizeWakeHistory(cur), meta, 'import', 'interrupted by transfer');
      if (!migrated && !next.pausedReason) next.pausedReason = 'imported';
      return next;
    });
  }

  return { set, clear, get, list, refresh, rebuild, tick, settle, noteRetry, applyImport, runningCount, window: () => cfg.window };
}

export type WakeManager = ReturnType<typeof createWakeManager>;
