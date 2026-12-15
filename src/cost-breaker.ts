/**
 * Instance cost breaker (spec-runaway-safety Layer 4).
 *
 * A ledger of credits spent, fed live from each turn's `assistant.usage`
 * (deduplicated by turn id) and summed over a rolling hour and a rolling day.
 * When either window reaches its limit the breaker latches: new automatic turns
 * are refused, and human turns too until the user allows them. "Allow my
 * messages" lets human turns through; "Resume automation" clears the latch only
 * once the hourly window is back under its limit. Spend history is kept either
 * way. Pure apart from the injected clock and persist callback.
 */

import { HOUR_MS } from './auto-turn-budget.js';
import { resolveUsageRates, type PricedModel, type UsageRates } from './usage-metrics.js';

export const DAY_MS = 24 * HOUR_MS;
const BUCKET_MS = 60 * 1000;
const SEEN_CAP = 20_000;

/** Used to price a turn when no model has known rates at all (per MTOK). */
export const FALLBACK_RATES: UsageRates = { input: 500, cache: 50, output: 2500 };
/** Counted for a dispatch that reached the SDK but reported no usage, when the
 *  session has no priced turn to copy. */
export const DEFAULT_DISPATCH_ESTIMATE = 5;

export interface BreakerLimits {
  /** Credits per rolling hour; 0 disables. */
  perHour: number;
  /** Credits per rolling day; 0 disables. */
  perDay: number;
}

export interface BreakerLatch {
  at: string;
  window: 'hour' | 'day';
  /** Increments per trip, so client actions are idempotent per trip. */
  trip: number;
  humanAllowed: boolean;
}

export interface BreakerSnapshot {
  version: 1;
  /** [bucketStartMs, credits] per minute, last 24 h. */
  buckets: Array<[number, number]>;
  latch: BreakerLatch | null;
  trips: number;
  /** The day window was over its limit when automation was resumed; it does
   *  not re-trip until it has fallen back under. */
  dayAcknowledged?: boolean;
  /** The most recent trip and reset, kept after the latch clears. */
  history?: BreakerHistory;
}

export interface BreakerHistory {
  lastTripAt?: string;
  lastTripWindow?: 'hour' | 'day';
  /** Credits in the tripping window at the moment of the trip. */
  lastTripCredits?: number;
  lastResetAt?: string;
  /** Who reset it: the client id from the page that pressed Resume automation. */
  lastResetBy?: string;
}

export interface BreakerState {
  latched: boolean;
  humanAllowed: boolean;
  trippedAt?: string;
  window?: 'hour' | 'day';
  trip?: number;
  hourCredits: number;
  dayCredits: number;
  limits: BreakerLimits;
  /** Trips since this instance started keeping the ledger. */
  trips: number;
  history: BreakerHistory;
}

export interface TurnTokens {
  model: string | null;
  freshInputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

/** Credits for one turn. An unknown or unpriced model is priced at the most
 *  expensive known rate for its token counts. */
export function priceTurn(t: TurnTokens, models: readonly PricedModel[]): number {
  const cost = (r: UsageRates) => (t.freshInputTokens * r.input + t.cachedTokens * r.cache + t.outputTokens * r.output) / 1_000_000;
  const own = t.model ? resolveUsageRates(models, t.model)?.rates : null;
  if (own) return cost(own);
  let max = -1;
  for (const m of models) {
    const r = resolveUsageRates(models, m.id)?.rates;
    if (r) max = Math.max(max, cost(r));
  }
  return max >= 0 ? max : cost(FALLBACK_RATES);
}

export class CostBreaker {
  private buckets = new Map<number, number>();
  private seen = new Set<string>();
  private latch: BreakerLatch | null = null;
  private trips = 0;
  private dayAcknowledged = false;
  private history: BreakerHistory = {};

  constructor(private readonly opts: {
    now: () => number;
    limits: () => BreakerLimits;
    persist?: (s: BreakerSnapshot) => void;
    onTrip?: (state: BreakerState) => void;
  }) {}

  load(s: BreakerSnapshot | null | undefined): void {
    this.buckets.clear();
    this.seen.clear();
    this.latch = null;
    this.trips = 0;
    this.dayAcknowledged = false;
    this.history = {};
    if (!s || s.version !== 1) return;
    for (const b of Array.isArray(s.buckets) ? s.buckets : []) {
      if (Array.isArray(b) && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[1] > 0) this.buckets.set(b[0], b[1]);
    }
    this.latch = s.latch && typeof s.latch.at === 'string' ? { ...s.latch, humanAllowed: s.latch.humanAllowed === true } : null;
    this.trips = Number.isSafeInteger(s.trips) ? s.trips : 0;
    this.dayAcknowledged = s.dayAcknowledged === true;
    this.history = s.history && typeof s.history === 'object' ? { ...s.history } : {};
    this.prune();
  }

  snapshot(): BreakerSnapshot {
    this.prune();
    return {
      version: 1,
      buckets: [...this.buckets.entries()],
      latch: this.latch ? { ...this.latch } : null,
      trips: this.trips,
      ...(this.dayAcknowledged && { dayAcknowledged: true }),
      ...(Object.keys(this.history).length > 0 && { history: { ...this.history } }),
    };
  }

  /** Add spend. A repeated `turnId` is ignored. Returns true when this tripped the breaker. */
  record(turnId: string | null, credits: number): boolean {
    if (!(credits > 0)) return false;
    if (turnId) {
      if (this.seen.has(turnId)) return false;
      this.seen.add(turnId);
      if (this.seen.size > SEEN_CAP) this.seen.delete(this.seen.values().next().value as string);
    }
    // Rearm the day window against the total BEFORE this charge: an overage
    // acknowledged earlier that has aged out must not hide a fresh crossing.
    this.rearmDay();
    const bucket = Math.floor(this.opts.now() / BUCKET_MS) * BUCKET_MS;
    this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + credits);
    const tripped = this.evaluate();
    this.persist();
    return tripped;
  }

  totals(): { hour: number; day: number } {
    this.prune();
    const now = this.opts.now();
    let hour = 0;
    let day = 0;
    for (const [at, c] of this.buckets) {
      day += c;
      if (at + BUCKET_MS > now - HOUR_MS) hour += c;
    }
    return { hour, day };
  }

  state(): BreakerState {
    const { hour, day } = this.totals();
    return {
      latched: !!this.latch,
      humanAllowed: this.latch?.humanAllowed ?? false,
      ...(this.latch && { trippedAt: this.latch.at, window: this.latch.window, trip: this.latch.trip }),
      hourCredits: round2(hour),
      dayCredits: round2(day),
      limits: this.opts.limits(),
      trips: this.trips,
      history: { ...this.history },
    };
  }

  /** Whether a new turn of this kind is refused by the breaker. */
  refuses(kind: 'human' | 'auto'): boolean {
    if (!this.latch) return false;
    return kind === 'auto' || !this.latch.humanAllowed;
  }

  /** Let human turns through for the current trip. Idempotent. */
  allowHuman(): { ok: boolean; changed: boolean } {
    if (!this.latch) return { ok: true, changed: false };
    if (this.latch.humanAllowed) return { ok: true, changed: false };
    this.latch.humanAllowed = true;
    this.persist();
    return { ok: true, changed: true };
  }

  /** Clear the latch for automation. Refused while the hourly window is over its limit. */
  reset(by = 'unknown'): { ok: true; changed: boolean } | { ok: false; hourCredits: number; limit: number } {
    if (!this.latch) return { ok: true, changed: false };
    const { hour, day } = this.totals();
    const limits = this.opts.limits();
    if (limits.perHour > 0 && hour >= limits.perHour) return { ok: false, hourCredits: round2(hour), limit: limits.perHour };
    this.latch = null;
    this.dayAcknowledged = limits.perDay > 0 && day >= limits.perDay;
    this.history.lastResetAt = new Date(this.opts.now()).toISOString();
    this.history.lastResetBy = by.slice(0, 64);
    this.persist();
    return { ok: true, changed: true };
  }

  /** Trip when a window is at or over its limit (an acknowledged day window waits
   *  until it has fallen back under). Returns true on a new trip. */
  evaluate(): boolean {
    this.rearmDay();
    const { hour, day } = this.totals();
    const limits = this.opts.limits();
    if (this.latch) return false;
    const window = limits.perHour > 0 && hour >= limits.perHour ? 'hour'
      : limits.perDay > 0 && day >= limits.perDay && !this.dayAcknowledged ? 'day' : null;
    if (!window) return false;
    this.trips += 1;
    this.latch = { at: new Date(this.opts.now()).toISOString(), window, trip: this.trips, humanAllowed: false };
    this.history.lastTripAt = this.latch.at;
    this.history.lastTripWindow = window;
    this.history.lastTripCredits = round2(window === 'hour' ? hour : day);
    this.persist();
    this.opts.onTrip?.(this.state());
    return true;
  }

  /** Drop an acknowledgement once the day window has fallen back under its limit. */
  private rearmDay(): void {
    if (!this.dayAcknowledged) return;
    const limits = this.opts.limits();
    if (!(limits.perDay > 0 && this.totals().day >= limits.perDay)) this.dayAcknowledged = false;
  }

  private prune(): void {
    const cutoff = this.opts.now() - DAY_MS;
    for (const at of this.buckets.keys()) if (at + BUCKET_MS <= cutoff) this.buckets.delete(at);
  }

  private persist(): void {
    if (!this.opts.persist) return;
    try { this.opts.persist(this.snapshot()); } catch { /* the in-memory latch still applies */ }
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
