import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { UsageRecord } from '../../src/usage-metrics.js';

/** Daily usage and the 30-day summary (spec-usage-month U1-U3). Deterministic:
 *  fixed `now`, records written to a temp CACO_HOME. */

let tmp: string;
beforeEach(() => {
  vi.resetModules();
  tmp = mkdtempSync(join(tmpdir(), 'caco-usage-daily-'));
  process.env.CACO_HOME = tmp;
});
afterEach(() => {
  delete process.env.CACO_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const NOW = Date.parse('2026-11-30T18:00:00.000Z');

function rec(ts: string, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    ts, sessionId: 's', model: 'm', contextWindow: 1, inputTokens: 10, cachedTokens: 5, outputTokens: 2,
    inputTokenCost: 1, cachedTokenCost: 1, outputTokenCost: 1, requestCredits: 1, turns: 1, ...over,
  };
}

describe('aggregateDaily (U1)', () => {
  it('returns exactly N UTC-day buckets ending with today', async () => {
    const store = await import('../../src/usage-store.js');
    const b = store.aggregateDaily(30, NOW);
    expect(b).toHaveLength(30);
    expect(b[0].day).toBe('2026-11-01');
    expect(b[29].day).toBe('2026-11-30');
    expect(store.dailyWindow(30, NOW)).toEqual({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T18:00:00.000Z' });
  });

  it('equals the sum of the day\'s hourly buckets for every field', async () => {
    const store = await import('../../src/usage-store.js');
    store.appendUsageRecord(rec('2026-11-29T01:10:00.000Z', { requestCredits: 2, sdkNanoAiu: 100, perModelBreakdown: { a: { credits: 2 } as never } }));
    store.appendUsageRecord(rec('2026-11-29T13:00:00.000Z', { requestCredits: 3, creditsComplete: false, initiatorBreakdown: { root: {} as never, subAgent: { turns: 4 } as never }, perModelBreakdown: { a: { credits: 1 } as never, b: { credits: null } as never } }));
    store.appendUsageRecord(rec('2026-11-29T23:59:00.000Z', { requestCredits: null }));
    store.appendUsageRecord(rec('2026-11-28T23:59:59.000Z', { requestCredits: 50 }));
    const day = store.aggregateDaily(30, NOW).find(b => b.day === '2026-11-29')!;
    const hours = store.aggregateHourly('2026-11-29T00:00:00.000Z', '2026-11-29T23:59:59.999Z');
    expect(hours).toHaveLength(24);
    const sum = (k: 'pricedRequests' | 'unpricedRequests' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'sdkNanoAiu' | 'subAgentTurns' | 'partialRequests') =>
      hours.reduce((n, h) => n + ((h[k] as number | undefined) ?? 0), 0);
    for (const k of ['pricedRequests', 'unpricedRequests', 'inputTokens', 'cachedTokens', 'outputTokens', 'sdkNanoAiu', 'subAgentTurns', 'partialRequests'] as const) {
      expect(day[k] ?? 0).toBe(sum(k));
    }
    expect(day.credits).toBe(hours.reduce((n, h) => n + (h.credits ?? 0), 0));
    expect(day.perModelCredits).toEqual({ a: 3, b: null });
  });

  it('marks an all-unpriced day null and an empty day zero', async () => {
    const store = await import('../../src/usage-store.js');
    store.appendUsageRecord(rec('2026-11-20T05:00:00.000Z', { requestCredits: null }));
    const b = store.aggregateDaily(30, NOW);
    expect(b.find(x => x.day === '2026-11-20')!.credits).toBeNull();
    expect(b.find(x => x.day === '2026-11-21')!.credits).toBe(0);
  });
});

describe('summarizeUsage (U2)', () => {
  it('counts only the last 30 buckets and defines every field', async () => {
    const store = await import('../../src/usage-store.js');
    store.appendUsageRecord(rec('2026-10-27T12:00:00.000Z', { requestCredits: 1000 }));   // outside: day -34
    store.appendUsageRecord(rec('2026-10-31T23:59:00.000Z', { requestCredits: 1000 }));   // outside: day -30
    store.appendUsageRecord(rec('2026-11-01T00:00:00.000Z', { requestCredits: 4 }));      // first bucket
    store.appendUsageRecord(rec('2026-11-10T08:00:00.000Z', { requestCredits: 9 }));      // peak, tied
    store.appendUsageRecord(rec('2026-11-24T08:00:00.000Z', { requestCredits: 9 }));      // later tie wins; last 7 starts 11-24
    store.appendUsageRecord(rec('2026-11-23T08:00:00.000Z', { requestCredits: 2 }));      // just before the last 7
    store.appendUsageRecord(rec('2026-11-30T09:00:00.000Z', { requestCredits: 1.5, creditsComplete: false }));
    store.appendUsageRecord(rec('2026-11-30T10:00:00.000Z', { requestCredits: null }));
    expect(store.summarizeUsage(30, NOW)).toEqual({
      days: 30, credits: 25.5, requests: 6, unpricedRequests: 1, partialRequests: 1,
      last7Credits: 10.5, activeDays: 5, peak: { day: '2026-11-24', credits: 9 },
    });
  });

  it('has no peak when nothing priced', async () => {
    const store = await import('../../src/usage-store.js');
    store.appendUsageRecord(rec('2026-11-30T10:00:00.000Z', { requestCredits: null }));
    expect(store.summarizeUsage(30, NOW)).toMatchObject({ credits: 0, requests: 1, activeDays: 1, peak: null });
  });

  it('caches the summary for a minute', async () => {
    const store = await import('../../src/usage-store.js');
    store.appendUsageRecord(rec('2026-11-30T10:00:00.000Z', { requestCredits: 1 }));
    expect(store.cachedUsageSummary(30, NOW).credits).toBe(1);
    store.appendUsageRecord(rec('2026-11-30T11:00:00.000Z', { requestCredits: 1 }));
    expect(store.cachedUsageSummary(30, NOW + 59_000).credits).toBe(1);
    expect(store.cachedUsageSummary(30, NOW + 60_000).credits).toBe(2);
  });
});

describe('GET /api/usage/daily payload (U3)', () => {
  it('defaults to 30 days and clamps', async () => {
    const { getDailyPayload } = await import('../../src/routes/usage.js');
    expect(getDailyPayload({}, NOW)).toMatchObject({ days: 30, from: '2026-11-01T00:00:00.000Z' });
    expect(getDailyPayload({}, NOW).buckets).toHaveLength(30);
    expect(getDailyPayload({ days: '0' }, NOW).buckets).toHaveLength(1);
    expect(getDailyPayload({ days: '500' }, NOW).buckets).toHaveLength(90);
    expect(getDailyPayload({ days: 'x' }, NOW).days).toBe(30);
  });
});
