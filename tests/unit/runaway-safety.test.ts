/**
 * spec-runaway-safety: Layer 3 (automatic-turn budget, A4), Layer 4 (cost
 * breaker, A5), the safety notice and its pager card and overview fields (A6),
 * and the incident replay (A7).
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import { rmSync } from 'fs';
import { join } from 'path';
import * as adm from '../../src/dispatch-admission.js';
import { priceTurn, FALLBACK_RATES, DEFAULT_DISPATCH_ESTIMATE } from '../../src/cost-breaker.js';
import { setSafetyNoticeDeps } from '../../src/safety-notice.js';
import { buildPagerView, hasSafetyCard, type PagerSessionInput } from '../../src/pager-view.js';
import { buildSessionOverview, type OverviewSessionInput } from '../../src/session-overview.js';
import { retryWithFreshClient } from '../../src/dispatch-retry.js';
import { wakeParentIfNeeded, _resetHerdWakeChains, HERD_STALL_LIMIT, type HerdChild, type StallState } from '../../src/herd.js';
import type { SessionMeta } from '../../src/session-meta-store.js';
import { _setSafetyLogFileForTest as safetyLogOff } from '../../src/safety-log.js';

const H = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-03T00:00:00Z');
let clock = T0;
const now = () => clock;

const ROOT = join(process.cwd(), '.caco', `test-runaway-${process.pid}`);
let dirSeq = 0;
const freshDir = () => join(ROOT, String(++dirSeq));

const metas = new Map<string, SessionMeta>();
let broadcasts: Array<{ id: string; type: string; data: Record<string, unknown> }>;
let announced: Array<{ id: string; message: string }>;

beforeEach(() => {
  clock = T0;
  safetyLogOff(null);
  adm._resetRunawaySafety({ now });
  metas.clear();
  broadcasts = [];
  announced = [];
  setSafetyNoticeDeps({
    getMeta: id => metas.get(id),
    updateMeta: (id, mutate) => { const m = metas.get(id) ?? { name: '' }; mutate(m); metas.set(id, m); return true; },
    broadcast: (id, e) => { broadcasts.push({ id, ...e }); },
    announce: (id, message) => { announced.push({ id, message }); },
    bump: () => {},
    now,
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  setSafetyNoticeDeps(null);
  adm._resetRunawaySafety();
  vi.restoreAllMocks();
});

afterAll(() => { rmSync(ROOT, { recursive: true, force: true }); });

const admitN = (id: string, n: number) => {
  for (let i = 0; i < n; i++) expect(adm.admitDispatch(id, 'auto').ok).toBe(true);
};

describe('Layer 3: automatic-turn budget (A4)', () => {
  it('refuses the 21st automatic turn in an hour with AUTO_TURN_BUDGET and a retry time', () => {
    admitN('s1', 20);
    const r = adm.admitDispatch('s1', 'auto');
    expect(r).toMatchObject({ ok: false, status: 429, code: 'AUTO_TURN_BUDGET' });
    if (!r.ok && r.code === 'AUTO_TURN_BUDGET') expect(r.retryAfterSec).toBe(3600);
  });

  it('a stop sets one notice and notifies once, however often it is refused', () => {
    admitN('s1', 20);
    adm.admitDispatch('s1', 'auto');
    adm.admitDispatch('s1', 'auto');
    expect(metas.get('s1')!.safetyNotice).toMatchObject({ layer: 3 });
    expect(announced).toHaveLength(1);
    expect(broadcasts.filter(b => b.type === 'caco.safety')).toHaveLength(1);
  });

  it('a human turn resets the window and clears the notice; the window also rolls', () => {
    admitN('s1', 20);
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(false);
    expect(adm.admitDispatch('s1', 'human').ok).toBe(true);
    expect(metas.get('s1')!.safetyNotice).toBeUndefined();
    expect(broadcasts.at(-1)).toMatchObject({ type: 'caco.safety', data: { cleared: true } });
    admitN('s1', 20);
    clock += H + 1;
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(true);
  });

  it('a human turn is never refused by the budget', () => {
    admitN('s1', 20);
    for (let i = 0; i < 50; i++) expect(adm.admitDispatch('s1', 'human').ok).toBe(true);
  });

  it('the instance burst limit refuses the 121st automatic turn across sessions', () => {
    for (let s = 0; s < 6; s++) admitN(`s${s}`, 20);
    const r = adm.admitDispatch('fresh', 'auto');
    expect(r).toMatchObject({ ok: false, code: 'AUTO_TURN_BUDGET' });
    expect(r.ok ? '' : r.message).toMatch(/this Caco instance ran 120 automatic turns/);
    // A human turn on any session still goes through.
    expect(adm.admitDispatch('fresh', 'human').ok).toBe(true);
  });

  it('0 disables a limit', () => {
    adm.setSafetyLimitsProvider(() => ({ ...adm.resolveSafetyLimits(), perSession: 0 }));
    admitN('s1', 100);
    expect(adm.admitDispatch('s2', 'auto').ok).toBe(true);
    for (let i = 0; i < 19; i++) adm.admitDispatch(`x${i}`, 'auto');
    expect(adm.admitDispatch('s3', 'auto').ok).toBe(false);
  });

  it('the budget survives a restart', () => {
    const dir = freshDir();
    adm.initRunawaySafety(dir, { now });
    admitN('s1', 20);
    adm._resetRunawaySafety({ now });
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(true);
    adm._resetRunawaySafety({ now });
    adm.initRunawaySafety(dir, { now });
    expect(adm.autoTurns1h('s1')).toBe(20);
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(false);
    expect(adm.wouldAdmitAuto('s1')).toBe(false);
    expect(adm.wouldAdmitAuto('s2')).toBe(true);
  });

  it('limits come from env vars, then defaults', () => {
    expect(adm.resolveSafetyLimits({})).toEqual({ perSession: 20, instance: 120, perHour: 5000, perDay: 30000 });
    expect(adm.resolveSafetyLimits({ CACO_AUTO_TURNS_PER_HOUR: '10', CACO_COST_BREAKER_CREDITS_PER_DAY: '0', CACO_COST_BREAKER_CREDITS_PER_HOUR: '-1' }))
      .toMatchObject({ perSession: 10, perDay: 0, perHour: 5000 });
  });
});

describe('SDK resend admission (I5)', () => {
  it('a refused resend does not send', async () => {
    const send = vi.fn(async () => {});
    const r = await retryWithFreshClient({
      sessionId: 's1', messageOptions: { prompt: 'p' }, handleEvent: () => {},
      dropStaleSession: () => {}, ensureClientHealthy: async () => {}, resume: async () => {},
      getSession: () => ({ on: () => () => {}, send }),
      admit: () => false, resetWatchdog: () => {}, unsubscribe: () => {},
    });
    expect(r).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Layer 4: cost breaker (A5)', () => {
  const models = [
    { id: 'cheap', inputPerMtok: 10, outputPerMtok: 40, cachePerMtok: 1 },
    { id: 'pricey', inputPerMtok: 300, outputPerMtok: 1500, cachePerMtok: 30 },
  ];

  it('prices a turn at its model, an unknown model at the most expensive known rate, and with no rates at the fallback', () => {
    const t = { freshInputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 };
    expect(priceTurn({ ...t, model: 'cheap' }, models)).toBe(10);
    expect(priceTurn({ ...t, model: 'auto' }, models)).toBe(300);
    expect(priceTurn({ ...t, model: null }, models)).toBe(300);
    expect(priceTurn({ ...t, model: null }, [])).toBe(FALLBACK_RATES.input);
  });

  it('live usage feeds the ledger and dedupes by turn id; missing usage counts an estimate', () => {
    const ev = { id: 'u-1', data: { model: 'cheap', inputTokens: 2_000_000, cacheReadTokens: 1_000_000, outputTokens: 100_000 } };
    adm.recordUsageEvent('s1', ev, models);
    adm.recordUsageEvent('s1', ev, models);
    expect(adm.breakerState().hourCredits).toBe(10 + 1 + 4);
    adm.recordDispatchEstimate('s1');
    expect(adm.breakerState().hourCredits).toBe(30);
    adm.recordDispatchEstimate('never-priced');
    expect(adm.breakerState().hourCredits).toBe(30 + DEFAULT_DISPATCH_ESTIMATE);
  });

  it('trips on the hourly limit and refuses automatic and human turns with COST_BREAKER', () => {
    adm.recordTurnSpend('s1', 'a', 4999);
    expect(adm.breakerState().latched).toBe(false);
    adm.recordTurnSpend('s1', 'b', 2);
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'hour', humanAllowed: false });
    expect(metas.get('s1')!.safetyNotice).toMatchObject({ layer: 4 });
    expect(adm.admitDispatch('s2', 'auto')).toMatchObject({ ok: false, status: 503, code: 'COST_BREAKER' });
    expect(adm.admitDispatch('s2', 'human')).toMatchObject({ ok: false, status: 503, code: 'COST_BREAKER' });
    expect(adm.checkAdmission('s2', 'auto').ok).toBe(false);
  });

  it('keeps trip history across a reset and a restart, and writes safety lines to the log file', async () => {
    const { _setSafetyLogFileForTest } = await import('../../src/safety-log.js');
    const { readFileSync, mkdirSync } = await import('fs');
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const logFile = join(dir, 'safety.log');
    _setSafetyLogFileForTest(logFile);
    try {
      adm.initRunawaySafety(dir, { now });
      expect(adm.breakerState()).toMatchObject({ trips: 0, history: {} });
      adm.recordTurnSpend('s1', 'a', 5001);
      const tripAt = new Date(clock).toISOString();
      expect(adm.breakerState()).toMatchObject({ trips: 1, history: { lastTripAt: tripAt, lastTripWindow: 'hour', lastTripCredits: 5001 } });
      clock += 2 * H;
      expect(adm.resetBreaker('client-7').ok).toBe(true);
      const resetAt = new Date(clock).toISOString();
      const h = adm.breakerState().history;
      expect(h).toMatchObject({ lastTripAt: tripAt, lastResetAt: resetAt, lastResetBy: 'client-7' });
      adm.flushRunawaySafety();
      adm._resetRunawaySafety({ now });
      adm.initRunawaySafety(dir, { now });
      expect(adm.breakerState()).toMatchObject({ latched: false, trips: 1, history: h });
      const log = readFileSync(logFile, 'utf8');
      expect(log).toMatch(/\[SAFETY\] layer=4 cost breaker tripped \(hour window\)/);
      expect(log).toMatch(/\[SAFETY\] layer=4 cost breaker reset for automation by client=client-7/);
    } finally {
      _setSafetyLogFileForTest(null);
    }
  });

  it('an aged-out daily overage does not hide a fresh crossing (review 3)', () => {
    adm.setSafetyLimitsProvider(() => ({ ...adm.resolveSafetyLimits(), perHour: 0, perDay: 100 }));
    adm.recordTurnSpend('s1', 'a', 80);
    clock += 12 * H;
    adm.recordTurnSpend('s1', 'b', 20);
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'day' });
    expect(adm.resetBreaker('test').ok).toBe(true);
    // The 80 ages out: the day window is back to 20, under the limit.
    clock += 12 * H + 2 * 60_000;
    expect(adm.breakerState()).toMatchObject({ latched: false, dayCredits: 20 });
    adm.recordTurnSpend('s1', 'c', 85);
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'day', dayCredits: 105 });
  });

  it('usage with no token counts uses the SDK billing figure, else is not accounting (review 4)', () => {
    expect(adm.recordUsageEvent('s1', { id: 'z-1', data: { model: 'cheap', copilotUsage: { totalNanoAiu: 3 * adm.NANO_AIU_PER_CREDIT } } }, models)).toBe(true);
    expect(adm.breakerState().hourCredits).toBe(3);
    expect(adm.recordUsageEvent('s1', { id: 'z-2', data: { model: 'cheap' } }, models)).toBe(false);
    expect(adm.recordUsageEvent('s1', { id: 'z-3', data: { copilotUsage: { totalNanoAiu: -5 } } }, models)).toBe(false);
    expect(adm.recordUsageEvent('s1', { id: 'z-4', data: { copilotUsage: { totalNanoAiu: Number.NaN } } }, models)).toBe(false);
    expect(adm.breakerState().hourCredits).toBe(3);
    expect(adm.sdkBilledCredits(1e30)).toBeNull();
  });

  it('flushRunawaySafety writes batched ledger growth at once (review 5)', async () => {
    const dir = freshDir();
    adm.initRunawaySafety(dir, { now });
    adm.recordTurnSpend('s1', 'a', 10);
    // Ledger growth without a latch change is batched for 2 s.
    adm.recordTurnSpend('s1', 'b', 15);
    const { readFileSync } = await import('fs');
    const read = () => { try { return JSON.parse(readFileSync(join(dir, 'cost-breaker.json'), 'utf8')) as { buckets: Array<[number, number]> }; } catch { return { buckets: [] }; } };
    const sum = () => read().buckets.reduce((s, [, c]) => s + c, 0);
    expect(sum()).toBeLessThan(25);
    adm.flushRunawaySafety();
    expect(sum()).toBe(25);
  });

  it('checkAdmission changes nothing; admitDispatch commits; releaseAdmission returns an automatic reservation (review 2)', () => {
    admitN('s1', 5);
    expect(adm.checkAdmission('s1', 'auto').ok).toBe(true);
    expect(adm.checkAdmission('s1', 'human').ok).toBe(true);
    expect(adm.autoTurns1h('s1')).toBe(5);
    metas.set('s1', { name: '', safetyNotice: { layer: 3, message: 'm', at: 'T' } });
    expect(adm.checkAdmission('s1', 'human').ok).toBe(true);
    expect(metas.get('s1')!.safetyNotice).toBeDefined();
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(true);
    expect(adm.autoTurns1h('s1')).toBe(6);
    adm.releaseAdmission('s1', 'auto');
    expect(adm.autoTurns1h('s1')).toBe(5);
    expect(adm.admitDispatch('s1', 'human').ok).toBe(true);
    expect(adm.autoTurns1h('s1')).toBe(0);
    expect(metas.get('s1')!.safetyNotice).toBeUndefined();
  });

  it('trips on the daily limit for a slow sustained spend', () => {
    for (let h = 0; h < 8 && !adm.breakerState().latched; h++) {
      adm.recordTurnSpend('s1', `h${h}`, 4000);
      clock += H + 2 * 60_000;
    }
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'day' });
  });

  it('in-flight spend after the trip is still counted (overshoot is honest)', () => {
    adm.recordTurnSpend('s1', 'a', 5000);
    adm.recordTurnSpend('s1', 'b', 100);
    expect(adm.breakerState().hourCredits).toBe(5100);
  });

  it('allow-human admits human turns only, idempotently', () => {
    adm.recordTurnSpend('s1', 'a', 6000);
    expect(adm.allowHumanTurns().changed).toBe(true);
    expect(adm.allowHumanTurns().changed).toBe(false);
    expect(adm.admitDispatch('s2', 'human').ok).toBe(true);
    expect(adm.admitDispatch('s2', 'auto').ok).toBe(false);
  });

  it('reset is refused while over the hourly limit and keeps history; later it clears the latch', () => {
    adm.recordTurnSpend('s1', 'a', 6000);
    expect(adm.resetBreaker('test')).toMatchObject({ ok: false, hourCredits: 6000, limit: 5000 });
    clock += H + 60_000;
    expect(adm.resetBreaker('test')).toMatchObject({ ok: true, changed: true });
    expect(adm.resetBreaker('test')).toMatchObject({ ok: true, changed: false });
    expect(adm.breakerState()).toMatchObject({ latched: false, dayCredits: 6000 });
    expect(adm.admitDispatch('s2', 'auto').ok).toBe(true);
  });

  it('a reset over the daily limit does not re-trip at once; a new hourly crossing still trips', () => {
    for (let h = 0; h < 8; h++) { adm.recordTurnSpend('s1', `h${h}`, 4000); clock += H + 2 * 60_000; }
    expect(adm.breakerState().window).toBe('day');
    expect(adm.resetBreaker('test').ok).toBe(true);
    adm.recordTurnSpend('s1', 'more', 10);
    expect(adm.breakerState().latched).toBe(false);
    adm.recordTurnSpend('s1', 'burst', 5000);
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'hour' });
  });

  it('the ledger, latch and allowance survive a restart', () => {
    const dir = freshDir();
    adm.initRunawaySafety(dir, { now });
    adm.recordTurnSpend('s1', 'a', 6000);
    adm.allowHumanTurns();
    adm._resetRunawaySafety({ now });
    expect(adm.breakerState().latched).toBe(false);
    adm.initRunawaySafety(dir, { now });
    expect(adm.breakerState()).toMatchObject({ latched: true, humanAllowed: true, hourCredits: 6000 });
    expect(adm.admitDispatch('s1', 'auto').ok).toBe(false);
  });

  it('0 disables a window', () => {
    adm.setSafetyLimitsProvider(() => ({ ...adm.resolveSafetyLimits(), perHour: 0, perDay: 0 }));
    adm.recordTurnSpend('s1', 'a', 1_000_000);
    expect(adm.breakerState().latched).toBe(false);
  });
});

describe('cost breaker routes (A5)', () => {
  async function withServer<T>(fn: (base: string, port: number) => Promise<T>): Promise<T> {
    const { router } = await import('../../src/routes/cost-breaker.js');
    const app = express();
    app.use(express.json());
    app.use('/api', router);
    const server = await new Promise<import('http').Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = (server.address() as AddressInfo).port;
    try { return await fn(`http://127.0.0.1:${port}/api`, port); } finally { server.close(); }
  }

  it('GET returns the state; actions need a same-origin Origin and the human UI token; reset over the limit is 409', async () => {
    adm.recordTurnSpend('s1', 'a', 6000);
    const { _humanTokenForTests } = await import('../../src/human-token.js');
    await withServer(async (base, port) => {
      const sameOrigin = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
      const origin = { ...sameOrigin, 'X-Caco-Human': _humanTokenForTests() };
      expect(await (await fetch(`${base}/cost-breaker`)).json()).toMatchObject({ latched: true, hourCredits: 6000 });
      expect((await fetch(`${base}/cost-breaker/allow-human`, { method: 'POST' })).status).toBe(403);
      expect((await fetch(`${base}/cost-breaker/reset`, { method: 'POST' })).status).toBe(403);
      // Same origin without the token (an applet script, or a local tool forging Origin): refused.
      expect((await fetch(`${base}/cost-breaker/allow-human`, { method: 'POST', headers: sameOrigin })).status).toBe(403);
      expect((await fetch(`${base}/cost-breaker/reset`, { method: 'POST', headers: sameOrigin })).status).toBe(403);
      expect((await fetch(`${base}/cost-breaker/allow-human`, { method: 'POST', headers: { ...sameOrigin, 'X-Caco-Human': 'forged' } })).status).toBe(403);
      // The token without a same-origin Origin: refused.
      expect((await fetch(`${base}/cost-breaker/reset`, { method: 'POST', headers: { 'X-Caco-Human': _humanTokenForTests() } })).status).toBe(403);
      expect(adm.breakerState().humanAllowed).toBe(false);
      const allow = await fetch(`${base}/cost-breaker/allow-human`, { method: 'POST', headers: origin });
      expect(await allow.json()).toMatchObject({ ok: true, changed: true, state: { humanAllowed: true } });
      const reset = await fetch(`${base}/cost-breaker/reset`, { method: 'POST', headers: origin });
      expect(reset.status).toBe(409);
      expect(await reset.json()).toMatchObject({ code: 'COST_BREAKER_OVER_LIMIT' });
      clock += 2 * H;
      expect(await (await fetch(`${base}/cost-breaker/reset`, { method: 'POST', headers: origin })).json()).toMatchObject({ ok: true, changed: true, state: { latched: false } });
    });
  });
});

describe('safety notice on the pager and in the overview (A6)', () => {
  const base: PagerSessionInput = { sessionId: 's1', name: 'one', cwd: '/w', kind: 'interactive', isBusy: false };
  const notice = { layer: 3 as const, message: 'Automatic turns paused', at: new Date(T0).toISOString() };

  it('a notice is its own card, separate from offers, until dismissed or busy', () => {
    const view = buildPagerView([{ ...base, safetyNotice: notice }], 0, 1, T0);
    expect(view.waiting).toEqual([expect.objectContaining({ sessionId: 's1', options: [], safetyNotice: notice, idleAt: notice.at })]);
    expect(hasSafetyCard({ ...base, safetyNotice: notice, isBusy: true })).toBe(false);
    expect(hasSafetyCard({ ...base, safetyNotice: notice, pagerDismissedAt: new Date(T0 + 1).toISOString() })).toBe(false);
    // A herd child's stop still shows: its parent cannot lift the limit.
    expect(hasSafetyCard({ ...base, safetyNotice: notice, orchestratedBy: 'p' })).toBe(true);
    const both = buildPagerView([{ ...base, safetyNotice: notice, responseOptions: ['A'], responseOptionsAt: notice.at }], 0, 1, T0);
    expect(both.waiting[0]).toMatchObject({ options: ['A'], safetyNotice: notice });
  });

  it('the overview reports autoTurns1h, safetyNotice and herdWakePaused, and lists a stopped session as waiting', () => {
    const s: OverviewSessionInput = {
      sessionId: 's1', cwd: '/w', busySince: null, autoTurns1h: 7,
      meta: { name: 'one', safetyNotice: notice, herdWakePaused: { at: notice.at, signature: 'sig' } },
    };
    const ov = buildSessionOverview({ instance: { id: 'i', name: 'n' }, sessions: [s], archiveFolder: 'auto-archive', wakeLoopEnabled: true, contextRead: false }, T0, { show: 'waiting' });
    expect(ov.entries).toHaveLength(1);
    expect(ov.entries[0]).toMatchObject({ autoTurns1h: 7, safetyNotice: notice, herdWakePaused: { at: notice.at } });
  });

  it('a cost breaker notice stands only while the breaker is tripped', async () => {
    const { activeSafetyNotice } = await import('../../src/safety-notice.js');
    const breakerNotice = { layer: 4 as const, message: 'Cost breaker tripped', at: new Date(T0).toISOString() };
    adm.recordTurnSpend('s1', 'a', 5001);
    expect(activeSafetyNotice(breakerNotice)).toEqual(breakerNotice);
    clock += 2 * H;
    expect(adm.resetBreaker('test').ok).toBe(true);
    expect(activeSafetyNotice(breakerNotice)).toBeUndefined();
    // Other layers wait for a human turn.
    expect(activeSafetyNotice(notice)).toEqual(notice);
    const s: OverviewSessionInput = { sessionId: 's1', cwd: '/w', busySince: null, meta: { name: 'one', safetyNotice: breakerNotice } };
    const ov = buildSessionOverview({ instance: { id: 'i', name: 'n' }, sessions: [s], archiveFolder: 'auto-archive', wakeLoopEnabled: true, contextRead: false }, T0, {});
    expect(ov.entries[0].safetyNotice).toBeUndefined();
  });
});

describe('incident replay (A7): 1 turn every 2 s at 4.45 credits', () => {
  const TURN = 4.45;
  const kid: HerdChild = { sessionId: 'c1', name: 'c1', status: 'inactive', lastIdleAt: '2026-12-02T21:05:00Z' };

  afterEach(() => { _resetHerdWakeChains(); });

  it('Layer 1 stops it within 10 delivered wakes', async () => {
    let state: StallState = { count: 0, signature: null };
    let delivered = 0;
    const deps = {
      getChildren: () => [kid], isParentBusy: () => false, now,
      dispatchWake: async () => { delivered++; adm.recordTurnSpend('p', `w${delivered}`, TURN); return 'admitted' as const; },
      getStall: () => state, setStall: (_p: string, s: StallState) => { state = s; return true; },
      scheduleRetry: () => {},
    };
    for (let i = 0; i < 24 * 1800; i++) {
      await wakeParentIfNeeded('replay-1', deps);
      clock += 2000;
    }
    expect(delivered).toBe(HERD_STALL_LIMIT);
    expect(state.paused).toBeDefined();
  });

  it('with Layer 1 off, Layer 3 stops it at 20', async () => {
    let delivered = 0;
    const deps = {
      getChildren: () => [kid], isParentBusy: () => false,
      dispatchWake: async () => {
        if (!adm.admitDispatch('p', 'auto').ok) return 'refused' as const;
        delivered++;
        return 'admitted' as const;
      },
    };
    for (let i = 0; i < 1800; i++) {
      await wakeParentIfNeeded('replay-2', deps);
      clock += 2000;
    }
    expect(delivered).toBe(20);
  });

  it('with Layers 1-3 off, the hourly breaker stops it under 5,000 credits plus in-flight overshoot', () => {
    adm.setSafetyLimitsProvider(() => ({ ...adm.resolveSafetyLimits(), perSession: 0, instance: 0 }));
    let turns = 0;
    let refusal: adm.Admission = { ok: true };
    while (turns < 100_000) {
      refusal = adm.admitDispatch('p', 'auto');
      if (!refusal.ok) break;
      adm.recordTurnSpend('p', `t${turns}`, TURN);
      turns++;
      clock += 2000;
    }
    expect(refusal).toMatchObject({ ok: false, code: 'COST_BREAKER' });
    expect(clock - T0).toBeLessThan(H);
    expect(adm.breakerState().hourCredits).toBeLessThanOrEqual(5000 + TURN);
  });

  it('a sustained 4,000 credits an hour trips the daily window', () => {
    adm.setSafetyLimitsProvider(() => ({ ...adm.resolveSafetyLimits(), perSession: 0, instance: 0 }));
    const every = Math.round(H * TURN / 4000);
    let turns = 0;
    let maxHour = 0;
    while (adm.admitDispatch('p', 'auto').ok && turns < 100_000) {
      adm.recordTurnSpend('p', `t${turns}`, TURN);
      maxHour = Math.max(maxHour, adm.breakerState().hourCredits);
      turns++;
      clock += every;
    }
    expect(adm.breakerState()).toMatchObject({ latched: true, window: 'day' });
    expect(maxHour).toBeLessThan(5000);
    expect(clock - T0).toBeLessThan(8 * H);
  });
});

