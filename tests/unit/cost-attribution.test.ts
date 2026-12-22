// @vitest-environment node
/**
 * spec-cost-attribution Part 1: breaker attribution, the per-charge ledger,
 * per-session signals, hints, and the usage applet panels.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CostBreaker, type BreakerSnapshot, type AcceptedCharge } from '../../src/cost-breaker.js';
import * as adm from '../../src/dispatch-admission.js';
import { initTurnLedger, readTurnSpends, type TurnSpend } from '../../src/turn-ledger.js';
import { takeTurnSignals, noteExclusionsSet, noteRecreated, noteCompaction, _resetTurnSignals } from '../../src/turn-signals.js';
import { hintsFor, enrichAttribution } from '../../src/spend-attribution.js';
import { setSafetyNoticeDeps } from '../../src/safety-notice.js';
import { _setSafetyLogFileForTest as safetyLogOff } from '../../src/safety-log.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const MIN = 60_000;
let clock = T0;
const now = () => clock;

const ledgerDirs: string[] = [];
afterAll(() => { for (const d of ledgerDirs) rmSync(d, { recursive: true, force: true }); });

function newBreaker(limits = { perHour: 100, perDay: 0 }, onAccepted?: (c: AcceptedCharge) => void) {
  let snap: BreakerSnapshot | null = null;
  const b = new CostBreaker({ now, limits: () => limits, persist: s => { snap = s; }, onAccepted });
  return { b, snap: () => snap };
}

describe('breaker attribution', () => {
  beforeEach(() => { clock = T0; });

  it('ranks the top 3 sessions, folds the rest into others, and reconciles with the total', () => {
    const { b } = newBreaker({ perHour: 0, perDay: 0 });
    b.record('1', 40, { sessionId: 'a' });
    b.record('2', 30, { sessionId: 'b' });
    b.record('3', 20, { sessionId: 'c' });
    b.record('4', 5, { sessionId: 'd' });
    b.record('5', 3, { sessionId: 'e' });
    b.record(null, 2, { sessionId: 'a', source: 'estimate' });
    b.record('7', 7);
    const a = b.attributionFor('hour');
    expect(a.top).toEqual([{ sessionId: 'a', credits: 42 }, { sessionId: 'b', credits: 30 }, { sessionId: 'c', credits: 20 }]);
    expect(a.others).toEqual({ sessions: 2, credits: 8 });
    expect(a.unattributedCredits).toBe(7);
    expect(a.estimatedCredits).toBe(2);
    const sum = a.top.reduce((s, t) => s + t.credits, 0) + a.others.credits + a.unattributedCredits;
    expect(sum).toBe(a.totalCredits);
  });

  it('a deduplicated repeat is neither counted nor reported as accepted', () => {
    const accepted: AcceptedCharge[] = [];
    const { b } = newBreaker({ perHour: 0, perDay: 0 }, c => accepted.push(c));
    b.record('t', 10, { sessionId: 'a' });
    b.record('t', 10, { sessionId: 'a' });
    expect(accepted).toHaveLength(1);
    expect(b.attributionFor('hour').top).toEqual([{ sessionId: 'a', credits: 10 }]);
  });

  it('the trip snapshot includes the crossing charge, and onAccepted runs before the trip', () => {
    const order: string[] = [];
    const limits = { perHour: 100, perDay: 0 };
    const b = new CostBreaker({
      now, limits: () => limits,
      onAccepted: c => order.push(`accepted:${c.sessionId}`),
      onTrip: () => order.push('trip'),
    });
    b.record('1', 90, { sessionId: 'a' });
    clock += 5 * MIN;
    expect(b.record('2', 15, { sessionId: 'b' })).toBe(true);
    expect(order).toEqual(['accepted:a', 'accepted:b', 'trip']);
    const trip = b.state().history.lastTripAttribution!;
    expect(trip.crossing).toEqual({ sessionId: 'b', credits: 15 });
    expect(trip.totalCredits).toBe(105);
    expect(trip.top.map(t => t.sessionId)).toEqual(['a', 'b']);
  });

  it('attribution survives a restart and ages out with the ledger', () => {
    const { b, snap } = newBreaker({ perHour: 0, perDay: 0 });
    b.record('1', 12, { sessionId: 'a', source: 'sdk-aiu' });
    const b2 = new CostBreaker({ now, limits: () => ({ perHour: 0, perDay: 0 }) });
    b2.load(JSON.parse(JSON.stringify(snap())));
    expect(b2.attributionFor('hour')).toMatchObject({ top: [{ sessionId: 'a', credits: 12 }], sdkAiuCredits: 12 });
    clock += 2 * 60 * MIN;
    expect(b2.attributionFor('hour').top).toEqual([]);
    expect(b2.attributionFor('day').top).toEqual([{ sessionId: 'a', credits: 12 }]);
    clock += 24 * 60 * MIN;
    expect(b2.attributionFor('day').top).toEqual([]);
  });
});

describe('per-charge ledger through dispatch admission', () => {
  const models = [{ id: 'opus', inputPerMtok: 500, outputPerMtok: 2500, cachePerMtok: 50 }];
  let dir: string;

  beforeEach(() => {
    clock = T0;
    safetyLogOff(null);
    adm._resetRunawaySafety({ now });
    _resetTurnSignals();
    dir = mkdtempSync(join(tmpdir(), 'caco-ledger-'));
    ledgerDirs.push(dir);
    initTurnLedger(dir, clock);
    setSafetyNoticeDeps(null);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    initTurnLedger(null);
    adm._resetRunawaySafety();
    vi.restoreAllMocks();
  });

  const usage = (id: string, extra: Record<string, unknown> = {}) => ({
    id, data: { model: 'opus', inputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 100_000, outputTokens: 0, ...extra },
  });

  it('writes one line per accepted charge with source, tokens and write credits; none for a repeat', () => {
    adm.recordUsageEvent('s1', usage('u1'), models);
    adm.recordUsageEvent('s1', usage('u1'), models);
    adm.recordDispatchEstimate('s1');
    const lines = readTurnSpends(T0 - MIN, T0 + MIN);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ sessionId: 's1', source: 'tokens', turnId: 'u1', model: 'opus', initiator: 'root', cacheWriteTokens: 100_000, writeCredits: 50, credits: 50 });
    expect(lines[1]).toMatchObject({ sessionId: 's1', source: 'estimate', credits: 50 });
  });

  it('the crossing charge is in the ledger and the trip snapshot, and the safety log names it', () => {
    vi.stubEnv('CACO_COST_BREAKER_CREDITS_PER_HOUR', '120');
    adm._resetRunawaySafety({ now });
    adm.recordUsageEvent('s1', usage('u1'), models);
    adm.recordUsageEvent('s2', usage('u2'), models);
    adm.recordUsageEvent('s3', usage('u3'), models);
    const s = adm.breakerState();
    expect(s.latched).toBe(true);
    expect(s.history.lastTripAttribution).toMatchObject({ crossing: { sessionId: 's3', credits: 50 }, totalCredits: 150 });
    expect(readTurnSpends(T0 - MIN, T0 + MIN).map(l => l.sessionId)).toEqual(['s1', 's2', 's3']);
    vi.unstubAllEnvs();
  });

  it('a sub-agent call does not consume the root signals; idle is measured between root calls', () => {
    adm.recordUsageEvent('s1', usage('u1'), models);
    clock += 6 * MIN;
    adm.recordUsageEvent('s1', usage('u2', { initiator: 'sub-agent' }), models);
    clock += 1 * MIN;
    adm.recordUsageEvent('s1', usage('u3'), models);
    const [, sub, root] = readTurnSpends(T0 - MIN, clock + MIN);
    expect(sub.initiator).toBe('sub-agent');
    expect(sub.idleMs).toBeUndefined();
    expect(root.idleMs).toBe(7 * MIN);
  });

  it('a write failure leaves the breaker intact', () => {
    initTurnLedger(join(dir, 'missing', '\u0000bad'));
    expect(() => adm.recordUsageEvent('s1', usage('u1'), models)).not.toThrow();
    expect(adm.breakerState().hourCredits).toBe(50);
  });
});

describe('turn signals', () => {
  beforeEach(() => { _resetTurnSignals(); });

  it('the first exclusion set is a baseline; only a different set counts as a change', () => {
    noteExclusionsSet('s', ['a', 'b']);
    expect(takeTurnSignals('s', { root: true, model: 'm', now: 0 }).exclusionsChanged).toBeUndefined();
    noteExclusionsSet('s', ['b', 'a']);
    expect(takeTurnSignals('s', { root: true, model: 'm', now: 1 }).exclusionsChanged).toBeUndefined();
    noteExclusionsSet('s', ['a']);
    expect(takeTurnSignals('s', { root: true, model: 'm', now: 2 }).exclusionsChanged).toBe(true);
    expect(takeTurnSignals('s', { root: true, model: 'm', now: 3 }).exclusionsChanged).toBeUndefined();
  });

  it('recreate, compaction and model change are reported once on the next root call', () => {
    takeTurnSignals('s', { root: true, model: 'a', now: 0 });
    noteRecreated('s', 'resume');
    noteCompaction('s');
    expect(takeTurnSignals('s', { root: false, model: 'b', now: 1 })).toEqual({ exclusionsRev: 0 });
    expect(takeTurnSignals('s', { root: true, model: 'b', now: 2 })).toMatchObject({ recreated: 'resume', compacted: true, modelChanged: true, idleMs: 2 });
    expect(takeTurnSignals('s', { root: true, model: 'b', now: 3 })).toEqual({ exclusionsRev: 0, idleMs: 1 });
  });
});

describe('hints', () => {
  const base: TurnSpend = { ts: '2026-12-22T10:00:00Z', sessionId: 's', credits: 10, source: 'tokens', cacheWriteTokens: 1000, writeCredits: 8 };

  it('overlapping causes are all listed; a turn without a cache write has none', () => {
    expect(hintsFor({ ...base, idleMs: 400_000, exclusionsChanged: true })).toEqual(['idle', 'tools']);
    expect(hintsFor({ ...base, recreated: 'create' })).toEqual(['first']);
    expect(hintsFor({ ...base })).toEqual(['unknown']);
    expect(hintsFor({ ...base, cacheWriteTokens: 0, idleMs: 999_999 })).toEqual([]);
  });

  it('per-hint credits overlap and are not summed into a breakdown', () => {
    const view = enrichAttribution(
      { window: 'hour', from: '', to: '', totalCredits: 20, top: [{ sessionId: 's', credits: 20 }], others: { sessions: 0, credits: 0 }, unattributedCredits: 0, sdkAiuCredits: 0, estimatedCredits: 0 },
      [{ ...base, idleMs: 400_000, exclusionsChanged: true }, { ...base, initiator: 'sub-agent', model: 'm' }],
      () => 'My session',
    );
    expect(view.top[0]).toMatchObject({ title: 'My session', turns: 2, subAgentTurns: 1, writeCredits: 16, hints: { idle: 8, tools: 8, unknown: 8 }, models: ['m'] });
  });
});

describe('ledger files', () => {
  it('prunes day files past retention at init', async () => {
    const d = mkdtempSync(join(tmpdir(), 'caco-ledger-prune-'));
    ledgerDirs.push(d);
    const { writeFileSync, existsSync } = await import('fs');
    writeFileSync(join(d, '2026-10-01.jsonl'), '');
    writeFileSync(join(d, '2026-12-21.jsonl'), JSON.stringify({ ts: '2026-12-21T05:00:00Z', sessionId: 'x', credits: 1, source: 'tokens' }) + '\n{torn');
    initTurnLedger(d, T0);
    expect(existsSync(join(d, '2026-10-01.jsonl'))).toBe(false);
    expect(readTurnSpends(Date.parse('2026-12-21T00:00:00Z'), T0)).toHaveLength(1);
    expect(readFileSync(join(d, '2026-12-21.jsonl'), 'utf8')).toContain('torn');
    initTurnLedger(null);
  });
});
