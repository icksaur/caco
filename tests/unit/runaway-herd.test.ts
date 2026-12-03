/**
 * spec-runaway-safety A1 (Layer 1, herd stall guard) and A2 (Layer 2, herd wake
 * spacing), driven through the real parent-idle path (herd-runtime
 * onSessionIdle -> wakeParent -> dispatchWake POST) with in-memory meta.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const env = vi.hoisted(() => {
  const meta = new Map<string, Record<string, unknown>>();
  return {
    meta,
    failWritesFor: new Set<string>(),
    active: new Map<string, boolean>(),
    busy: new Set<string>(),
  };
});

vi.mock('../../src/storage.js', () => ({
  markSessionIdle: vi.fn(),
  getSessionMeta: vi.fn((id: string) => env.meta.get(id)),
  readSessionMeta: vi.fn((id: string) => (env.meta.has(id) ? { ok: true, value: env.meta.get(id) } : { ok: false, kind: 'missing' })),
  updateSessionMeta: vi.fn((id: string, mutate: (m: Record<string, unknown>) => void) => {
    if (env.failWritesFor.has(id)) return false;
    const m = env.meta.get(id);
    if (!m) return false;
    mutate(m);
    return true;
  }),
}));
vi.mock('../../src/session-manager.js', () => ({
  sessionManager: {
    hasPendingAutoContinue: () => false,
    isBusy: (id: string) => env.busy.has(id),
    isActive: (id: string) => env.active.get(id) ?? false,
  },
}));
vi.mock('../../src/config.js', () => ({ SERVER_URL: 'http://localhost:0' }));
vi.mock('../../src/sdk-session-store.js', () => ({ listSessionIds: vi.fn(() => [...env.meta.keys()]) }));

import { onSessionIdle, scanHerdsOnBoot, liftHerdPause, HERD_PAUSE_MESSAGE } from '../../src/herd-runtime.js';
import {
  registerHerdBond, rebuildHerdIndex, _resetHerdWakeChains, wakeParentIfNeeded, hasHerdWakeTimer,
  HERD_STALL_LIMIT, HERD_WAKE_UNCHANGED_MS, HERD_WAKE_MIN_MS, type HerdChild, type StallState, type WakeOutcome,
} from '../../src/herd.js';
import { setSafetyNoticeDeps } from '../../src/safety-notice.js';

const P = 'parent-00000001';
const C = 'child-000000001';
const HOUR = 60 * 60 * 1000;

let posts: Array<{ id: string; prompt: string }>;
let respond: () => Response;
let notices: Array<{ id: string; layer: number; message: string }>;
let announced: string[];

function okResponse(): Response { return new Response('{}', { status: 200 }); }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
  env.meta.clear();
  env.failWritesFor.clear();
  env.active.clear();
  env.busy.clear();
  env.meta.set(P, { name: 'parent' });
  env.meta.set(C, { name: 'child', orchestratedBy: P, lastIdleAt: '2026-12-02T21:05:00Z' });
  rebuildHerdIndex([]);
  registerHerdBond(C, P);
  _resetHerdWakeChains();
  posts = [];
  notices = [];
  announced = [];
  respond = okResponse;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const id = String(url).split('/sessions/')[1].split('/')[0];
    posts.push({ id, prompt: JSON.parse(String((init as RequestInit).body)).prompt });
    return respond();
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setSafetyNoticeDeps({
    getMeta: id => env.meta.get(id) as never,
    updateMeta: (id, mutate) => { const m = env.meta.get(id); if (!m) return false; mutate(m as never); return true; },
    broadcast: (id, e) => { if (e.type === 'caco.safety' && !e.data.cleared) notices.push({ id, layer: e.data.layer as number, message: e.data.message as string }); },
    announce: (_id, message) => { announced.push(message); },
    bump: () => {},
    now: () => Date.now(),
  });
});

afterEach(() => {
  setSafetyNoticeDeps(null);
  _resetHerdWakeChains();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One parent turn ends: an hour passes (so Layer 2 never defers) and the parent idles. */
async function parentIdles(n: number, step = HOUR): Promise<void> {
  for (let i = 0; i < n; i++) {
    vi.setSystemTime(Date.now() + step);
    await onSessionIdle(P);
  }
}

describe('Layer 1: herd stall guard (A1)', () => {
  it('100 parent idles over a stuck child deliver exactly 10 wakes, then pause with one notice', async () => {
    await parentIdles(100);
    expect(posts).toHaveLength(HERD_STALL_LIMIT);
    expect(env.meta.get(P)!.herdWakePaused).toMatchObject({ signature: expect.any(String) });
    expect(notices).toEqual([{ id: P, layer: 1, message: HERD_PAUSE_MESSAGE }]);
    expect(announced).toHaveLength(1);
  });

  it('refused and busy wakes do not count', async () => {
    const codes = [429, 503, 409, 409, 429];
    let i = 0;
    respond = () => {
      const status = codes[i++];
      if (status === undefined) return okResponse();
      const code = status === 429 ? 'AUTO_TURN_BUDGET' : status === 503 ? 'COST_BREAKER' : 'SESSION_BUSY';
      return new Response(JSON.stringify({ code }), { status });
    };
    await parentIdles(100);
    expect(posts).toHaveLength(codes.length + HERD_STALL_LIMIT);
  });

  it('a wake the SDK rejected (502 SEND_REJECTED) is not counted, and asks the route to await acceptance (review 6)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    (globalThis.fetch as unknown as { mockImplementation: (f: (u: unknown, i: RequestInit) => Promise<Response>) => void }).mockImplementation(async (url, init) => {
      const id = String(url).split('/sessions/')[1].split('/')[0];
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      posts.push({ id, prompt: body.prompt as string });
      return respond();
    });
    let rejected = 3;
    respond = () => (rejected-- > 0 ? new Response(JSON.stringify({ code: 'SEND_REJECTED' }), { status: 502 }) : okResponse());
    await parentIdles(100);
    expect(posts).toHaveLength(3 + HERD_STALL_LIMIT);
    expect(bodies.every(b => b.awaitAcceptance === true && b.source === 'system')).toBe(true);
  });

  it('idle/inactive flips of the child are not progress', async () => {
    for (let i = 0; i < 100; i++) {
      env.active.set(C, i % 2 === 0);
      await parentIdles(1);
    }
    expect(posts).toHaveLength(HERD_STALL_LIMIT);
  });

  it('the pause survives a restart (no boot reset)', async () => {
    await parentIdles(20);
    expect(posts).toHaveLength(HERD_STALL_LIMIT);
    _resetHerdWakeChains();
    rebuildHerdIndex([]);
    vi.setSystemTime(Date.now() + HOUR);
    await scanHerdsOnBoot();
    await parentIdles(5);
    expect(posts).toHaveLength(HERD_STALL_LIMIT);
    expect(env.meta.get(P)!.herdWakePaused).toBeDefined();
  });

  it('a child change lifts the pause', async () => {
    await parentIdles(20);
    env.meta.get(C)!.lastIdleAt = '2026-12-03T05:00:00Z';
    await parentIdles(1);
    expect(posts).toHaveLength(HERD_STALL_LIMIT + 1);
    expect(env.meta.get(P)!.herdWakePaused).toBeUndefined();
  });

  it('a successful resume (liftHerdPause) lifts it; the guard counts again from zero', async () => {
    await parentIdles(20);
    liftHerdPause(P);
    await parentIdles(30);
    expect(posts).toHaveLength(2 * HERD_STALL_LIMIT);
  });

  it('a failed meta write pauses in memory (fail closed)', async () => {
    env.failWritesFor.add(P);
    await parentIdles(20);
    expect(posts).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('paused in memory'));
  });
});

describe('Layer 2: herd wake spacing (A2)', () => {
  function harness(children: () => HerdChild[]) {
    let state: StallState = { count: 0, signature: null };
    const delivered: string[] = [];
    const deps = {
      getChildren: children,
      isParentBusy: () => false,
      dispatchWake: async (_p: string, _n: number, summary: string): Promise<WakeOutcome> => { delivered.push(summary); return 'admitted'; },
      getStall: () => state,
      setStall: (_p: string, s: StallState) => { state = s; return true; },
    };
    return { deps, delivered };
  }
  const kid = (id: string, lastIdleAt = 't'): HerdChild => ({ sessionId: id, name: id, status: 'idle', lastIdleAt });

  it('wakes at most once per hour over an unchanged signature', async () => {
    const h = harness(() => [kid('c1')]);
    for (let i = 0; i < 50; i++) {
      await wakeParentIfNeeded('sp-1', h.deps);
      vi.setSystemTime(Date.now() + 60 * 1000);
    }
    // 50 minutes of triggers: one wake, and one pending trailing timer.
    expect(h.delivered).toHaveLength(1);
    expect(hasHerdWakeTimer('sp-1')).toBe(true);
    await vi.advanceTimersByTimeAsync(HERD_WAKE_UNCHANGED_MS);
    expect(h.delivered).toHaveLength(2);
  });

  it('changed signatures wake at most once per 60 s, delivering the latest state once', async () => {
    let kids = [kid('c1')];
    const h = harness(() => kids);
    await wakeParentIfNeeded('sp-2', h.deps);
    expect(h.delivered).toHaveLength(1);
    for (let i = 2; i <= 6; i++) {
      vi.setSystemTime(Date.now() + 5 * 1000);
      kids = [...kids, kid(`c${i}`)];
      await wakeParentIfNeeded('sp-2', h.deps);
    }
    expect(h.delivered).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(HERD_WAKE_MIN_MS);
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[1]).toContain('c6');
    await vi.advanceTimersByTimeAsync(10 * HERD_WAKE_MIN_MS);
    expect(h.delivered).toHaveLength(2);
  });

  it('keeps one timer per parent and repeated triggers do not postpone it', async () => {
    const h = harness(() => [kid('c1')]);
    await wakeParentIfNeeded('sp-3', h.deps);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await wakeParentIfNeeded('sp-3', h.deps);
    }
    expect(vi.getTimerCount()).toBe(1);
    // Deadline is last wake + 1 h; 10 s already passed.
    await vi.advanceTimersByTimeAsync(HERD_WAKE_UNCHANGED_MS - 10 * 1000);
    expect(h.delivered).toHaveLength(2);
  });
});
