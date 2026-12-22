/**
 * Dispatch admission (spec-runaway-safety): the one gate every SDK send path
 * calls before its side effects. It applies Layer 3 (automatic-turn budget,
 * per session and per instance) and Layer 4 (cost breaker), reserving budget
 * atomically, and records a safety notice on every stop.
 *
 * State is in memory until `initRunawaySafety` points it at STORAGE_ROOT (server
 * boot, before any boot producer runs); from then on the budget timestamps and
 * the breaker ledger and latch are persisted and restored.
 */

import { safetyLog } from './safety-log.js';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { renameWithRetry } from './fs-retry.js';
import { join } from 'path';
import { AutoTurnBudget, type AutoTurnLimits, type AutoTurnSnapshot } from './auto-turn-budget.js';
import { CostBreaker, DEFAULT_DISPATCH_ESTIMATE, priceTurnDetailed, type BreakerLimits, type BreakerSnapshot, type BreakerState, type ChargeSource, type WindowAttribution } from './cost-breaker.js';
import { setSafetyNotice, clearSafetyNotice, setBreakerLatchedProvider } from './safety-notice.js';
import { extractProperty } from './sdk-normalizer.js';
import type { PricedModel } from './usage-metrics.js';
import { appendTurnSpend, type TurnSpend } from './turn-ledger.js';
import { takeTurnSignals } from './turn-signals.js';

export type DispatchKind = 'human' | 'auto';

export type Admission =
  | { ok: true }
  | { ok: false; status: 429; code: 'AUTO_TURN_BUDGET'; message: string; retryAfterSec: number }
  | { ok: false; status: 503; code: 'COST_BREAKER'; message: string };

export type Refusal = Exclude<Admission, { ok: true }>;

/** Defaults (spec-runaway-safety). */
export const DEFAULT_AUTO_TURNS_PER_HOUR = 20;
export const DEFAULT_AUTO_TURNS_INSTANCE_PER_HOUR = 120;
export const DEFAULT_COST_BREAKER_CREDITS_PER_HOUR = 5000;
export const DEFAULT_COST_BREAKER_CREDITS_PER_DAY = 30000;

export interface SafetyLimits extends AutoTurnLimits, BreakerLimits {}

function nonNegative(v: unknown): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Env var, then default. 0 disables a limit. */
export function resolveSafetyLimits(env: NodeJS.ProcessEnv = process.env): SafetyLimits {
  const pick = (envName: string, def: number) => nonNegative(env[envName]) ?? def;
  return {
    perSession: pick('CACO_AUTO_TURNS_PER_HOUR', DEFAULT_AUTO_TURNS_PER_HOUR),
    instance: pick('CACO_AUTO_TURNS_INSTANCE_PER_HOUR', DEFAULT_AUTO_TURNS_INSTANCE_PER_HOUR),
    perHour: pick('CACO_COST_BREAKER_CREDITS_PER_HOUR', DEFAULT_COST_BREAKER_CREDITS_PER_HOUR),
    perDay: pick('CACO_COST_BREAKER_CREDITS_PER_DAY', DEFAULT_COST_BREAKER_CREDITS_PER_DAY),
  };
}

let limitsProvider: () => SafetyLimits = () => resolveSafetyLimits();
let now: () => number = () => Date.now();
let breakerListener: ((s: BreakerState) => void) | null = null;
let storeDir: string | null = null;
let breakerTimer: ReturnType<typeof setTimeout> | null = null;
let lastBreakerLatchJson = 'null';

/** Where the limits come from (preferences + env). */
export function setSafetyLimitsProvider(p: () => SafetyLimits): void {
  limitsProvider = p;
}

/** Breaker state changes (trip, allow, reset), for the global client push. */
export function onBreakerChange(fn: ((s: BreakerState) => void) | null): void {
  breakerListener = fn;
}

function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  try { renameWithRetry(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

const budgetFile = () => join(storeDir!, 'auto-turns.json');
const breakerFile = () => join(storeDir!, 'cost-breaker.json');

function persistBudget(s: AutoTurnSnapshot): void {
  if (!storeDir) return;
  try { writeAtomic(budgetFile(), s); } catch (e) {
    safetyLog(`could not persist the automatic-turn budget: ${(e as Error)?.name ?? 'error'}`);
  }
}

function writeBreaker(): void {
  if (!storeDir) return;
  try { writeAtomic(breakerFile(), breaker.snapshot()); } catch (e) {
    safetyLog(`could not persist the cost breaker: ${(e as Error)?.name ?? 'error'}`);
  }
}

/** Latch changes are written at once; ledger growth is batched (at most every 2 s). */
function persistBreaker(s: BreakerSnapshot): void {
  if (!storeDir) return;
  const latchJson = JSON.stringify(s.latch) + String(s.dayAcknowledged ?? false);
  if (latchJson !== lastBreakerLatchJson) {
    lastBreakerLatchJson = latchJson;
    if (breakerTimer) { clearTimeout(breakerTimer); breakerTimer = null; }
    writeBreaker();
    return;
  }
  if (breakerTimer) return;
  breakerTimer = setTimeout(() => { breakerTimer = null; writeBreaker(); }, 2000);
  (breakerTimer as { unref?: () => void }).unref?.();
}

export const autoTurnBudget = new AutoTurnBudget({ now: () => now(), persist: persistBudget });
export const breaker = new CostBreaker({
  now: () => now(),
  limits: () => { const l = limitsProvider(); return { perHour: l.perHour, perDay: l.perDay }; },
  persist: persistBreaker,
  onAccepted: c => {
    if (!c.sessionId) return;
    const detail = pendingDetail?.() ?? {};
    appendTurnSpend({
      ts: new Date(now()).toISOString(),
      sessionId: c.sessionId,
      credits: Math.round(c.credits * 10_000) / 10_000,
      source: c.source ?? 'tokens',
      ...(c.turnId && { turnId: c.turnId }),
      ...detail,
    });
  },
  onTrip: s => {
    safetyLog(`layer=4 cost breaker tripped (${s.window} window): hour=${s.hourCredits} day=${s.dayCredits} credits, limits ${s.limits.perHour}/h ${s.limits.perDay}/day`);
    const a = s.history.lastTripAttribution;
    if (a) safetyLog(`layer=4 trip attribution: ${formatAttribution(a)}`);
    breakerListener?.(s);
  },
});
setBreakerLatchedProvider(() => breaker.state().latched);

/** Ledger fields for the charge being recorded, computed only if the breaker
 *  accepts it (a deduplicated repeat must not consume the session's signals). */
let pendingDetail: (() => Partial<TurnSpend>) | null = null;

function formatAttribution(a: WindowAttribution): string {
  const top = a.top.map(t => `${t.sessionId.slice(0, 8)}=${t.credits}`).join(' ');
  const crossing = a.crossing ? ` crossing=${a.crossing.sessionId.slice(0, 8) || '?'}:${a.crossing.credits}` : '';
  return `total=${a.totalCredits} top: ${top || 'none'} others=${a.others.credits} (${a.others.sessions}) unattributed=${a.unattributedCredits} estimated=${a.estimatedCredits}${crossing}`;
}

/** Who spent the breaker's rolling hour or day (usage applet). */
export function breakerAttribution(window: 'hour' | 'day' = 'hour'): WindowAttribution {
  return breaker.attributionFor(window);
}

/**
 * Restore persisted state from `dir` and persist there from now on. Call at
 * boot before restart-resume, the herd boot scan and wakes.
 */
export function initRunawaySafety(dir: string, opts: { now?: () => number } = {}): void {
  if (opts.now) now = opts.now;
  mkdirSync(dir, { recursive: true });
  storeDir = null;
  autoTurnBudget.load(readJson<AutoTurnSnapshot>(join(dir, 'auto-turns.json')));
  breaker.load(readJson<BreakerSnapshot>(join(dir, 'cost-breaker.json')));
  storeDir = dir;
  const snap = breaker.snapshot();
  lastBreakerLatchJson = JSON.stringify(snap.latch) + String(snap.dayAcknowledged ?? false);
  // A limit lowered while the server was down still trips on the restored ledger.
  breaker.evaluate();
  const s = breaker.state();
  if (s.latched) safetyLog(`cost breaker is latched since ${s.trippedAt} (${s.window} window)`);
}

/** Write any batched ledger growth now, synchronously. Call before a managed
 *  restart spawns the replacement and before exit. */
export function flushRunawaySafety(): void {
  if (breakerTimer) { clearTimeout(breakerTimer); breakerTimer = null; }
  writeBreaker();
}

/** Test seam: forget persisted location and state. */
export function _resetRunawaySafety(opts: { now?: () => number } = {}): void {
  if (breakerTimer) { clearTimeout(breakerTimer); breakerTimer = null; }
  storeDir = null;
  now = opts.now ?? (() => Date.now());
  limitsProvider = () => resolveSafetyLimits();
  lastBreakerLatchJson = 'null';
  autoTurnBudget.load(null);
  breaker.load(null);
  lastPriced.clear();
}

export function breakerState(): BreakerState {
  return breaker.state();
}

function budgetMessage(scope: 'session' | 'instance', limit: number, retryAfterSec: number): string {
  const mins = Math.max(1, Math.ceil(retryAfterSec / 60));
  return scope === 'session'
    ? `Automatic turns paused: this session ran ${limit} turns in the last hour that no one asked for. Send a message to continue; automation resumes in about ${mins} min.`
    : `Automatic turns paused: this Caco instance ran ${limit} automatic turns in the last hour. Send a message to continue this session; automation resumes in about ${mins} min.`;
}

const BREAKER_MESSAGE_AUTO = 'Cost breaker tripped: Caco spent more than its limit, so automatic turns are stopped. Use "Allow my messages" to keep working or "Resume automation" once spending is back under the hourly limit.';
const BREAKER_MESSAGE_HUMAN = 'Cost breaker tripped: Caco spent more than its limit. Choose "Allow my messages" to send anyway.';

function breakerRefusal(sessionId: string, kind: DispatchKind): Refusal {
  const s = breaker.state();
  const message = kind === 'human' ? BREAKER_MESSAGE_HUMAN : BREAKER_MESSAGE_AUTO;
  if (setSafetyNotice(sessionId, 4, BREAKER_MESSAGE_AUTO)) {
    safetyLog(`session=${sessionId.slice(0, 8)} layer=4 ${kind} turn refused: breaker latched (${s.window}) hour=${s.hourCredits} day=${s.dayCredits}`);
  }
  return { ok: false, status: 503, code: 'COST_BREAKER', message };
}

/**
 * Eligibility only: would this dispatch be admitted now? Changes no budget,
 * window or notice (a refusal records its safety notice). Call it before a send
 * path's side effects so a refusal leaves them untouched, then commit with
 * `admitDispatch` at the SDK handoff.
 */
export function checkAdmission(sessionId: string, kind: DispatchKind): Admission {
  if (breaker.refuses(kind)) return breakerRefusal(sessionId, kind);
  if (kind === 'human') return { ok: true };
  const check = autoTurnBudget.check(sessionId, limitsProvider());
  if (!check.ok) {
    const message = budgetMessage(check.scope, check.limit, check.retryAfterSec);
    if (setSafetyNotice(sessionId, 3, message.replace(/ in about \d+ min\./, ' within the hour.'))) {
      safetyLog(`session=${sessionId.slice(0, 8)} layer=3 automatic turn refused: ${check.scope} count=${check.count} limit=${check.limit}`);
    }
    return { ok: false, status: 429, code: 'AUTO_TURN_BUDGET', message, retryAfterSec: check.retryAfterSec };
  }
  return { ok: true };
}

/**
 * Admit and commit one dispatch: the final check, run synchronously right
 * before the SDK send (after all fallible preparation). An admitted automatic
 * turn reserves budget; a human turn resets the session's budget window and
 * clears its safety notice. A send that then fails before reaching the SDK
 * returns an automatic reservation with `releaseAdmission`.
 */
export function admitDispatch(sessionId: string, kind: DispatchKind): Admission {
  const a = checkAdmission(sessionId, kind);
  if (!a.ok) return a;
  if (kind === 'human') {
    autoTurnBudget.resetSession(sessionId);
    clearSafetyNotice(sessionId);
  } else {
    autoTurnBudget.reserve(sessionId);
  }
  return { ok: true };
}

/** Return an automatic reservation for a send that never reached the SDK. */
export function releaseAdmission(sessionId: string, kind: DispatchKind): void {
  if (kind === 'auto') autoTurnBudget.release(sessionId);
}

/** Whether an automatic turn would be admitted now, without reserving (restart-resume). */
export function wouldAdmitAuto(sessionId: string): boolean {
  return !breaker.refuses('auto') && autoTurnBudget.check(sessionId, limitsProvider()).ok;
}

/** Automatic turns admitted for the session in the last hour (overview). */
export function autoTurns1h(sessionId: string): number {
  return autoTurnBudget.count(sessionId);
}

const lastPriced = new Map<string, number>();

/** Feed one priced turn into the breaker (live `assistant.usage`). */
export function recordTurnSpend(
  sessionId: string,
  turnId: string | null,
  credits: number,
  source: ChargeSource = 'tokens',
  detail?: () => Partial<TurnSpend>,
): void {
  if (credits > 0) lastPriced.set(sessionId, credits);
  pendingDetail = detail ?? null;
  let tripped: boolean;
  try { tripped = breaker.record(turnId, credits, { sessionId, source }); } finally { pendingDetail = null; }
  if (tripped) setSafetyNotice(sessionId, 4, BREAKER_MESSAGE_AUTO);
}

function tokens(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** nano-AIU per credit when the SDK reports only its own billing figure
 *  (`copilotUsage.totalNanoAiu`, the per-call value usage-metrics sums as
 *  `sdkNanoAiu`): 1 AIU is counted as 1 credit. */
export const NANO_AIU_PER_CREDIT = 1e9;
/** Larger SDK figures are treated as corrupt, not as spend. */
const MAX_SDK_CREDITS_PER_TURN = 1e6;

/** Credits from the SDK's billing figure, or null when absent or not plausible. */
export function sdkBilledCredits(nanoAiu: unknown): number | null {
  if (typeof nanoAiu !== 'number' || !Number.isFinite(nanoAiu) || nanoAiu <= 0) return null;
  const credits = nanoAiu / NANO_AIU_PER_CREDIT;
  return credits <= MAX_SDK_CREDITS_PER_TURN ? credits : null;
}

/** Price one live `assistant.usage` event and feed it to the breaker, deduplicated
 *  by the event id. A turn with no model id or no rates is priced at the most
 *  expensive known rate. An event with no token counts falls back to the SDK's
 *  billing figure. Returns whether usable accounting was recorded; when it is
 *  false the dispatch is charged an estimate at its end. */
export function recordUsageEvent(sessionId: string, event: { id?: unknown; data?: unknown }, models: readonly PricedModel[]): boolean {
  const prop = <T>(key: string): T | undefined => extractProperty<T>(event as Parameters<typeof extractProperty>[0], key);
  const input = tokens(prop('inputTokens'));
  const cached = tokens(prop('cacheReadTokens'));
  const output = tokens(prop('outputTokens'));
  const id = typeof event.id === 'string' && event.id ? event.id : null;
  const rawModel = prop<string>('model');
  const model = typeof rawModel === 'string' && rawModel ? rawModel : null;
  const rawInitiator = prop<unknown>('initiator');
  const initiator = rawInitiator === 'sub-agent' || rawInitiator === 'mcp-sampling' ? rawInitiator : 'root';
  const cacheWrite = prop<unknown>('cacheWriteTokens');
  const writeTokens = typeof cacheWrite === 'number' && Number.isFinite(cacheWrite) && cacheWrite >= 0 ? Math.floor(cacheWrite) : undefined;
  const signals = () => takeTurnSignals(sessionId, { root: initiator === 'root', model, now: now() });
  if (input === 0 && cached === 0 && output === 0) {
    const billed = sdkBilledCredits(prop<{ totalNanoAiu?: unknown }>('copilotUsage')?.totalNanoAiu);
    if (billed === null) return false;
    recordTurnSpend(sessionId, id, billed, 'sdk-aiu', () => ({
      ...(model && { model }), initiator, ...signals(),
    }));
    return true;
  }
  const { credits, rates } = priceTurnDetailed({
    model,
    freshInputTokens: Math.max(0, input - cached),
    cachedTokens: cached,
    outputTokens: output,
  }, models);
  recordTurnSpend(sessionId, id, credits, 'tokens', () => ({
    ...(model && { model }),
    initiator,
    inputTokens: input,
    cacheReadTokens: cached,
    outputTokens: output,
    ...(writeTokens !== undefined && {
      cacheWriteTokens: writeTokens,
      writeCredits: Math.round(writeTokens * rates.input / 1_000_000 * 10_000) / 10_000,
    }),
    ...signals(),
  }));
  return true;
}

/** A dispatch reached the SDK but reported no usage: count an estimate. */
export function recordDispatchEstimate(sessionId: string): void {
  recordTurnSpend(sessionId, null, lastPriced.get(sessionId) ?? DEFAULT_DISPATCH_ESTIMATE, 'estimate');
}

export function allowHumanTurns(): { changed: boolean; state: BreakerState } {
  const r = breaker.allowHuman();
  const state = breaker.state();
  if (r.changed) breakerListener?.(state);
  return { changed: r.changed, state };
}

export function resetBreaker(client: string): { ok: true; changed: boolean; state: BreakerState } | { ok: false; hourCredits: number; limit: number } {
  const r = breaker.reset(client);
  if (!r.ok) return r;
  const state = breaker.state();
  if (r.changed) {
    safetyLog(`layer=4 cost breaker reset for automation by client=${client} at ${new Date(now()).toISOString()} hour=${state.hourCredits} day=${state.dayCredits}`);
    breakerListener?.(state);
  }
  return { ok: true, changed: r.changed, state };
}
