/**
 * Pager attention projection (spec-portal-notifications A1, A2).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/storage.js', () => ({ updateSessionMeta: vi.fn(), getSessionMeta: vi.fn(() => undefined) }));
vi.mock('../../src/event-bus.js', () => ({ broadcastGlobalEvent: vi.fn() }));

import { buildPagerView, PAGER_ATTENTION_EVENTS, PAGER_NO_SUMMARY, type PagerSessionInput } from '../../src/pager-view.js';
import { idleFeed } from '../../src/idle-feed.js';
import { activityVersion } from '../../src/activity-version.js';
import { UnobservedTracker } from '../../src/unobserved-tracker.js';

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const input = (over: Partial<PagerSessionInput> = {}): PagerSessionInput => ({
  sessionId: 's1', name: 'alpha', cwd: '/w', kind: 'interactive', isBusy: false, ...over,
});
const instance = { id: '11111111-2222-3333-4444-555555555555', name: 'laptop' };

beforeEach(() => {
  idleFeed._resetForTest();
  activityVersion._resetForTest();
});

describe('buildPagerView attention (A1)', () => {
  it('carries instance, now and the feed projection', () => {
    const v = buildPagerView([input(), input({ sessionId: 's2', name: 'beta', folder: '📌' })], 0, 7, NOW, i => i.name.toUpperCase(), {
      instance, epoch: 'ep-1', head: 2,
      events: [
        { seq: 1, sessionId: 's1', idleAt: '2026-12-02T11:59:00.000Z' },
        { seq: 2, sessionId: 's2', idleAt: '2026-12-02T11:59:30.000Z', offered: true },
      ],
    });
    expect(v.instance).toEqual(instance);
    expect(v.now).toBe(new Date(NOW).toISOString());
    expect(v.attention).toEqual({
      epoch: 'ep-1', head: 2,
      events: [
        { seq: 1, sessionId: 's1', name: 'ALPHA', at: '2026-12-02T11:59:00.000Z', offered: false },
        { seq: 2, sessionId: 's2', name: 'BETA', at: '2026-12-02T11:59:30.000Z', offered: true, glyph: '📌' },
      ],
    });
  });

  it('keeps only the last 20 events, never response text, and names a gone session generically', () => {
    for (let i = 0; i < 25; i++) idleFeed.append(i === 24 ? 'gone' : 's1', 'secret reply ' + i, 'interactive');
    const v = buildPagerView([input()], 0, 1, NOW, undefined, {
      instance, epoch: idleFeed.epoch, head: idleFeed.headSeq, events: idleFeed.recent(PAGER_ATTENTION_EVENTS),
    });
    const a = v.attention!;
    expect(a.head).toBe(25);
    expect(a.events).toHaveLength(20);
    expect(a.events[0].seq).toBe(6);
    expect(a.events[19]).toMatchObject({ seq: 25, sessionId: 'gone', name: PAGER_NO_SUMMARY });
    expect(JSON.stringify(v)).not.toContain('secret reply');
  });

  it('records offered from the append, and the epoch is stable per process', () => {
    const e1 = idleFeed.append('s1', 'r', 'interactive', undefined, true);
    const e2 = idleFeed.append('s1', 'r', 'interactive');
    expect(e1.offered).toBe(true);
    expect(e2).not.toHaveProperty('offered');
    const epoch = idleFeed.epoch;
    idleFeed._resetForTest();
    expect(idleFeed.epoch).toBe(epoch);
    expect(epoch).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('omits instance and attention when built without a feed', () => {
    const v = buildPagerView([input()], 0, 1, NOW);
    expect(v).not.toHaveProperty('instance');
    expect(v).not.toHaveProperty('attention');
    expect(v).not.toHaveProperty('now');
  });
});

describe('activity version (A2)', () => {
  it('idleFeed.append bumps activityVersion', () => {
    const before = activityVersion.version;
    idleFeed.append('s1', 'r', 'interactive');
    expect(activityVersion.version).toBe(before + 1);
  });

  it('markIdle alone does not change it', () => {
    const tracker = new UnobservedTracker(() => {});
    const before = activityVersion.version;
    tracker.markIdle('s1');
    tracker.markIdle('s1');
    tracker.markObserved('s1');
    expect(activityVersion.version).toBe(before);
  });
});
