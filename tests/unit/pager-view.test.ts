import { describe, it, expect } from 'vitest';
import {
  needsTriage,
  buildPagerView,
  offerAtOf,
  pagerWakeBadge,
  pagerTitle,
  PAGER_NO_SUMMARY,
  PAGER_TITLE_MAX_CHARS,
  PAGER_MAX_WAITING,
  PAGER_MAX_OFFER_AGE_MS,
  type PagerSessionInput,
} from '../../src/pager-view.js';

const NOW = Date.parse('2026-08-03T12:00:00.000Z');
const DAY = 86400000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function input(over: Partial<PagerSessionInput> = {}): PagerSessionInput {
  return {
    sessionId: 'sess-0001',
    name: 'a session',
    cwd: '/w',
    kind: 'interactive',
    isBusy: false,
    responseOptions: ['do the thing'],
    responseOptionsAt: ago(DAY),
    ...over,
  };
}

describe('pagerTitle (session list ladder)', () => {
  it('prefers a manual name and skips the summary read', () => {
    let read = false;
    expect(pagerTitle('Mine', () => { read = true; return 'sum'; }, 'auto')).toBe('Mine');
    expect(read).toBe(false);
  });
  it('falls back to the workspace summary, then autoName, then No summary', () => {
    expect(pagerTitle('', () => 'Summary', 'auto')).toBe('Summary');
    expect(pagerTitle('  ', () => '  ', 'fix routing bug')).toBe('fix routing bug');
    expect(pagerTitle(undefined, () => null, undefined)).toBe(PAGER_NO_SUMMARY);
  });
  it('clips long titles', () => {
    const t = pagerTitle('', () => 'x'.repeat(500), undefined);
    expect(t).toBe('x'.repeat(PAGER_TITLE_MAX_CHARS) + '…');
  });
});

describe('offerAtOf', () => {
  it('prefers the offer stamp', () => {
    expect(offerAtOf(input({ responseOptionsAt: ago(DAY), lastIdleAt: ago(5 * DAY) }))).toBe(NOW - DAY);
  });

  // Offers written before responseOptionsAt existed must not be invisible forever.
  // lastIdleAt is a sound stand-in: the turn that wrote the options is the turn
  // that then idled, so for a session still holding options they describe the
  // same moment.
  it('falls back to lastIdleAt when the offer stamp is absent', () => {
    expect(offerAtOf(input({ responseOptionsAt: undefined, lastIdleAt: ago(3 * DAY) }))).toBe(NOW - 3 * DAY);
  });

  it('reports unknown when neither timestamp exists', () => {
    expect(offerAtOf(input({ responseOptionsAt: undefined, lastIdleAt: undefined }))).toBeNull();
  });

  it('reports unknown for an unparseable timestamp rather than a NaN age', () => {
    expect(offerAtOf(input({ responseOptionsAt: 'not-a-date', lastIdleAt: undefined }))).toBeNull();
  });
});

describe('needsTriage', () => {
  // Hand table over the four terms. Expected values computed by hand from the
  // rule: not busy AND has options AND offer newer than any dismissal AND offer
  // within the freshness window. Unobserved state is deliberately not a term.
  const cases: Array<{ label: string; over: Partial<PagerSessionInput>; expected: boolean }> = [
    { label: 'fresh, undismissed, idle, with options', over: {}, expected: true },
    { label: 'busy', over: { isBusy: true }, expected: false },
    { label: 'no options (absent)', over: { responseOptions: undefined }, expected: false },
    { label: 'no options (empty)', over: { responseOptions: [] }, expected: false },
    { label: 'dismissed after the offer', over: { pagerDismissedAt: ago(0) }, expected: false },
    { label: 'dismissed exactly at the offer', over: { pagerDismissedAt: ago(DAY) }, expected: false },
    { label: 'dismissed before the offer', over: { pagerDismissedAt: ago(2 * DAY) }, expected: true },
    { label: 'offer older than the window', over: { responseOptionsAt: ago(8 * DAY) }, expected: false },
    { label: 'offer at the window edge', over: { responseOptionsAt: new Date(NOW - PAGER_MAX_OFFER_AGE_MS).toISOString() }, expected: true },
    { label: 'offer one ms past the edge', over: { responseOptionsAt: new Date(NOW - PAGER_MAX_OFFER_AGE_MS - 1).toISOString() }, expected: false },
    { label: 'no timestamps at all', over: { responseOptionsAt: undefined, lastIdleAt: undefined }, expected: false },
    { label: 'stale offer AND dismissed', over: { responseOptionsAt: ago(30 * DAY), pagerDismissedAt: ago(29 * DAY) }, expected: false },
    // Herd children are drained by whoever drives them, so
    // their offers are not the user's to action. An agent-created session with
    // no herd bond is often a work track that asks the user directly.
    { label: 'agent-created session', over: { kind: 'agent' }, expected: true },
    { label: 'agent-created herd child', over: { kind: 'agent', orchestratedBy: 'parent-1' }, expected: false },
    { label: 'herd child by bond', over: { orchestratedBy: 'parent-1' }, expected: false },
    // A scheduled run that finished overnight with nobody watching is exactly
    // what a pager is for; the old coupling hid these too.
    { label: 'scheduled run', over: { kind: 'scheduled' }, expected: true },
  ];

  for (const c of cases) {
    it(`${c.label} => ${c.expected}`, () => {
      expect(needsTriage(input(c.over), NOW)).toBe(c.expected);
    });
  }

  // The whole point of the change: another client viewing the session must not
  // remove it from the board, so the predicate must not consult that state.
  it('is unaffected by whether the session has been observed elsewhere', () => {
    const withExtra = { ...input(), isUnobserved: false } as PagerSessionInput & { isUnobserved: boolean };
    expect(needsTriage(withExtra, NOW)).toBe(true);
  });

  it('a session whose offer is todo-only is on the board (spec-offer-todos A3)', () => {
    expect(needsTriage(input({ responseOptions: ['todo: Approve PR 5938'] }), NOW)).toBe(true);
    const view = buildPagerView([input({ responseOptions: ['todo: Approve PR 5938'] })], 0, 1, NOW);
    expect(view.waiting.map(w => w.options)).toEqual([['todo: Approve PR 5938']]);
  });

  it('does not throw when responseOptions is absent', () => {
    const bare = input({ responseOptions: undefined });
    delete (bare as { responseOptions?: string[] }).responseOptions;
    expect(() => needsTriage(bare, NOW)).not.toThrow();
    expect(needsTriage(bare, NOW)).toBe(false);
  });

  it('re-admits a session once a NEWER offer outranks the dismissal', () => {
    const dismissedAt = ago(2 * DAY);
    expect(needsTriage(input({ responseOptionsAt: ago(3 * DAY), pagerDismissedAt: dismissedAt }), NOW)).toBe(false);
    expect(needsTriage(input({ responseOptionsAt: ago(DAY), pagerDismissedAt: dismissedAt }), NOW)).toBe(true);
  });
});

describe('buildPagerView', () => {
  it('matches an independently constructed snapshot', () => {
    const inputs: PagerSessionInput[] = [
      input({ sessionId: 'busy-01', name: 'worker', isBusy: true, responseOptions: undefined }),
      input({ sessionId: 'wait-01', name: 'older', responseOptionsAt: ago(3 * DAY), responseOptions: ['resume A'] }),
      input({ sessionId: 'stale-1', name: 'stale', responseOptionsAt: ago(20 * DAY), responseOptions: ['too old'] }),
      input({ sessionId: 'wait-02', name: 'newer', responseOptionsAt: ago(DAY), responseOptions: ['resume B', 'resume C'] }),
      input({ sessionId: 'none-01', name: 'quiet', responseOptions: undefined }),
      input({ sessionId: 'dism-01', name: 'dismissed', responseOptionsAt: ago(2 * DAY), pagerDismissedAt: ago(DAY) }),
    ];

    // Expected written out by hand, NOT derived from the production function.
    const expected = {
      version: 7,
      busyCount: 3,
      busy: [{ sessionId: 'busy-01', name: 'worker' }],
      waiting: [
        { sessionId: 'wait-02', name: 'newer', cwd: '/w', kind: 'interactive', idleAt: ago(DAY), options: ['resume B', 'resume C'] },
        { sessionId: 'wait-01', name: 'older', cwd: '/w', kind: 'interactive', idleAt: ago(3 * DAY), options: ['resume A'] },
      ],
      waitingTruncated: false,
      wakes: [],
    };

    expect(buildPagerView(inputs, 3, 7, NOW)).toEqual(expected);
  });

  it('passes option text through byte-exactly', () => {
    const tricky = ['Push “smart quotes” & <script>alert(1)</script>', 'Ünïcödé — em‑dash, 100%'];
    const view = buildPagerView([input({ responseOptions: tricky })], 0, 1, NOW);
    expect(view.waiting[0].options).toEqual(tricky);
  });

  it('caps waiting at PAGER_MAX_WAITING and flags the truncation', () => {
    const many = Array.from({ length: PAGER_MAX_WAITING + 5 }, (_, i) =>
      input({ sessionId: `s-${String(i).padStart(3, '0')}`, responseOptionsAt: ago(i * 1000) }));
    const view = buildPagerView(many, 0, 1, NOW);
    expect(view.waiting.length).toBe(PAGER_MAX_WAITING);
    expect(view.waitingTruncated).toBe(true);
  });

  it('does not flag truncation at exactly the cap', () => {
    const exact = Array.from({ length: PAGER_MAX_WAITING }, (_, i) => input({ sessionId: `s-${i}` }));
    const view = buildPagerView(exact, 0, 1, NOW);
    expect(view.waiting.length).toBe(PAGER_MAX_WAITING);
    expect(view.waitingTruncated).toBe(false);
  });

  it('reports an empty board without inventing entries', () => {
    expect(buildPagerView([], 0, 3, NOW)).toEqual({
      version: 3, busyCount: 0, busy: [], waiting: [], waitingTruncated: false, wakes: [],
    });
  });

  it('lists every wake, soonest first, paused last, flagged waiting or running', () => {
    const wake = (nextWakeAt: string, over: Record<string, unknown> = {}) =>
      ({ everyMinutes: 120, note: '', registeredAt: ago(DAY), nextWakeAt, consecutiveFailures: 0, ...over }) as unknown as PagerSessionInput['wake'];
    const view = buildPagerView([
      input({ sessionId: 'late', name: 'L', responseOptions: undefined, wake: wake('2026-08-03T18:00:00.000Z') }),
      input({ sessionId: 'paused', name: 'P', responseOptions: undefined, wake: wake('2026-08-03T13:00:00.000Z', { pausedReason: 'failures', lastResult: 'error', lastWakeAt: ago(3600000) }) }),
      input({ sessionId: 'soon', name: 'S', wake: wake('2026-08-03T13:00:00.000Z', { note: 'waiting on PR' }) }),
      input({ sessionId: 'run', name: 'R', isBusy: true, responseOptions: undefined, wake: wake('2026-08-03T15:00:00.000Z') }),
      input({ sessionId: 'nowake', name: 'N' }),
      input({ sessionId: 'arch', name: 'A', archived: true, wake: wake('2026-08-03T12:30:00.000Z') }),
      input({ sessionId: 'arch-busy', name: 'AB', isBusy: true, archived: true }),
    ], 1, 1, NOW, i => 'T-' + i.name);
    expect(view.waiting.map(w => w.sessionId).sort()).toEqual(['nowake', 'soon']);
    expect(view.busy.map(b => b.sessionId)).toEqual(['run']);
    expect(view.wakes).toEqual([
      { sessionId: 'soon', name: 'T-S', everyHours: 2, nextWakeAt: '2026-08-03T13:00:00.000Z', note: 'waiting on PR', waiting: true },
      { sessionId: 'run', name: 'T-R', everyHours: 2, nextWakeAt: '2026-08-03T15:00:00.000Z', busy: true },
      { sessionId: 'late', name: 'T-L', everyHours: 2, nextWakeAt: '2026-08-03T18:00:00.000Z' },
      { sessionId: 'paused', name: 'T-P', everyHours: 2, nextWakeAt: '2026-08-03T13:00:00.000Z', lastWakeAt: ago(3600000), lastResult: 'error', pausedReason: 'failures' },
    ]);
  });

  it('surfaces a legacy offer dated only by lastIdleAt', () => {
    const view = buildPagerView(
      [input({ sessionId: 'legacy', responseOptionsAt: undefined, lastIdleAt: ago(2 * DAY) })], 0, 1, NOW);
    expect(view.waiting.map(w => w.sessionId)).toEqual(['legacy']);
    expect(view.waiting[0].idleAt).toBe(ago(2 * DAY));
  });
});

describe('buildPagerView ordering', () => {
  it('is deterministic under input shuffling', () => {
    // Equal timestamps force the sessionId tie-break to decide, so a stable sort
    // over input order would NOT be enough to make this pass.
    const same = ago(DAY);
    const ids = ['s-c', 's-a', 's-e', 's-b', 's-d'];
    const forward = buildPagerView(ids.map(id => input({ sessionId: id, responseOptionsAt: same })), 0, 1, NOW);
    const reversed = buildPagerView([...ids].reverse().map(id => input({ sessionId: id, responseOptionsAt: same })), 0, 1, NOW);

    expect(forward.waiting.map(w => w.sessionId)).toEqual(['s-a', 's-b', 's-c', 's-d', 's-e']);
    expect(reversed.waiting.map(w => w.sessionId)).toEqual(forward.waiting.map(w => w.sessionId));
  });

  it('orders running rows deterministically by displayed name then id', () => {
    // The busy array follows session-cache insertion order, so without a sort the
    // rows reshuffle across a restart. Sorting on `name || sessionId` matches what
    // the page actually shows, so a nameless session does not sort under ''.
    const mk = (sessionId: string, name: string) => input({ sessionId, name, isBusy: true, responseOptions: undefined });
    const forward = buildPagerView([mk('s-3', 'zeta'), mk('s-1', 'alpha'), mk('s-2', '')], 3, 1, NOW);
    const reversed = buildPagerView([mk('s-2', ''), mk('s-1', 'alpha'), mk('s-3', 'zeta')], 3, 1, NOW);

    expect(forward.busy.map(b => b.sessionId)).toEqual(['s-1', 's-2', 's-3']);
    expect(reversed.busy.map(b => b.sessionId)).toEqual(forward.busy.map(b => b.sessionId));
  });

  it('uses the title resolver for both running rows and cards, and sorts on it', () => {
    const titles: Record<string, string> = { a: 'zeta', b: 'alpha', c: 'card title' };
    const view = buildPagerView([
      input({ sessionId: 'a', name: '', isBusy: true, responseOptions: undefined }),
      input({ sessionId: 'b', name: '', isBusy: true, responseOptions: undefined }),
      input({ sessionId: 'c', name: '' }),
    ], 2, 1, NOW, i => titles[i.sessionId]);
    expect(view.busy).toEqual([{ sessionId: 'b', name: 'alpha' }, { sessionId: 'a', name: 'zeta' }]);
    expect(view.waiting[0].name).toBe('card title');
  });

  it('tie-breaks running rows with identical names on session id', () => {
    const mk = (sessionId: string) => input({ sessionId, name: 'same', isBusy: true, responseOptions: undefined });
    const view = buildPagerView([mk('s-c'), mk('s-a'), mk('s-b')], 3, 1, NOW);
    expect(view.busy.map(b => b.sessionId)).toEqual(['s-a', 's-b', 's-c']);
  });

  it('orders newest offer first', () => {
    const view = buildPagerView([
      input({ sessionId: 'mid', responseOptionsAt: ago(2 * DAY) }),
      input({ sessionId: 'new', responseOptionsAt: ago(1000) }),
      input({ sessionId: 'old', responseOptionsAt: ago(5 * DAY) }),
    ], 0, 1, NOW);
    expect(view.waiting.map(w => w.sessionId)).toEqual(['new', 'mid', 'old']);
  });
});

describe('wake badge', () => {
  const wake = (over: Record<string, unknown> = {}) => ({
    everyMinutes: 60, registeredAt: ago(DAY), nextWakeAt: ago(-3600000), consecutiveFailures: 0, ...over,
  }) as NonNullable<PagerSessionInput['wake']>;
  const NEXT = ago(-3600000);

  it('summarizes cadence, paused and failed', () => {
    expect(pagerWakeBadge(undefined)).toBeUndefined();
    expect(pagerWakeBadge(wake())).toEqual({ everyHours: 1, nextWakeAt: NEXT });
    expect(pagerWakeBadge(wake({ everyMinutes: 180, lastResult: 'error' }))).toEqual({ everyHours: 3, nextWakeAt: NEXT, failed: true });
    expect(pagerWakeBadge(wake({ pausedReason: 'expired' }))).toEqual({ everyHours: 1, nextWakeAt: NEXT, pausedReason: 'expired' });
  });

  it('rides on busy and waiting entries only when the session has a wake', () => {
    const view = buildPagerView([
      input({ sessionId: 'a', wake: wake() }),
      input({ sessionId: 'b' }),
      input({ sessionId: 'c', isBusy: true, wake: wake({ pausedReason: 'failures' }) }),
    ], 1, 1, NOW);
    expect(view.waiting.find(w => w.sessionId === 'a')!.wake).toEqual({ everyHours: 1, nextWakeAt: NEXT });
    expect(view.waiting.find(w => w.sessionId === 'b')).not.toHaveProperty('wake');
    expect(view.busy).toEqual([{ sessionId: 'c', name: 'a session', wake: { everyHours: 1, nextWakeAt: NEXT, pausedReason: 'failures' } }]);
  });
});

describe('pin glyph (pager parity)', () => {
  const wake = { everyHours: 2, nextWakeAt: new Date(NOW + 3600000).toISOString(), armedAt: ago(1000) } as unknown as PagerSessionInput['wake'];

  it('carries a single-emoji folder as the glyph on waiting and wake entries', () => {
    const v = buildPagerView([input({ folder: '🔥', wake })], 0, 1, NOW);
    expect(v.waiting[0].glyph).toBe('🔥');
    expect(v.wakes[0].glyph).toBe('🔥');
  });

  it('omits the glyph for a named folder or no folder, and carries it on busy rows', () => {
    const v = buildPagerView([
      input({ sessionId: 'a', folder: 'Work', wake }),
      input({ sessionId: 'b' }),
      input({ sessionId: 'c', folder: '🔥', isBusy: true }),
    ], 1, 1, NOW);
    for (const w of v.waiting) expect(w).not.toHaveProperty('glyph');
    expect(v.wakes[0]).not.toHaveProperty('glyph');
    expect(v.busy).toEqual([expect.objectContaining({ sessionId: 'c', glyph: '🔥' })]);
  });
});

describe('pinned first (pager parity)', () => {
  it('sorts pinned waiting and wake entries first and keeps a pin past the cap', () => {
    const wake = { everyHours: 2, nextWakeAt: new Date(NOW + 3600000).toISOString(), armedAt: ago(1000) } as unknown as PagerSessionInput['wake'];
    const many = Array.from({ length: PAGER_MAX_WAITING + 2 }, (_, n) =>
      input({ sessionId: 'sess-' + String(n).padStart(4, '0'), responseOptionsAt: ago(DAY - n * 1000), wake }));
    many[many.length - 1] = { ...many[many.length - 1], responseOptionsAt: ago(DAY + 5000), folder: '⭐' };
    const v = buildPagerView(many, 0, 1, NOW);
    expect(v.waiting[0].glyph).toBe('⭐');
    expect(v.wakes[0].glyph).toBe('⭐');
  });
});
