import { describe, it, expect, vi, beforeEach } from 'vitest';

const sdk = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeSdk());
const storage = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeStorage());
const runtime = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeRuntime());
const eventBus = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeEventBus());

vi.mock('@github/copilot-sdk', () => sdk);
vi.mock('../../src/storage.js', () => storage);
vi.mock('../../src/session-runtime.js', () => runtime);
vi.mock('../../src/event-bus.js', () => eventBus);
vi.mock('../../src/sdk-session-store.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeSdkSessionStore());
vi.mock('../../src/mcp-config-loader.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeMcpConfigLoader());
vi.mock('../../src/provider-registry.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeProviderRegistry());
vi.mock('../../src/quota-poller.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeQuotaPoller());

interface FakeActive {
  cwd: string;
  session: { disconnect: ReturnType<typeof vi.fn> };
  toolFactory: () => unknown[];
  lastUsedAt: number;
}

describe('SessionManager LRU eviction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.meta.clear();
  });

  it('evicts least-recently-used inactive sessions, sparing recently-touched older ones', async () => {
    const { SessionManager } = await import('../../src/session-manager.js');
    const manager = new SessionManager();
    const active = (manager as unknown as { activeSessions: Map<string, FakeActive> }).activeSessions;

    // Insert 7 sessions. Insertion order is oldest-first, but lastUsedAt is what
    // must drive eviction: s0 is the oldest-created yet most-recently-used.
    const ids = ['s0', 's1', 's2', 's3', 's4', 's5', 's6'];
    const usedAt: Record<string, number> = {
      s0: 1000, // oldest created, but touched most recently
      s1: 100,
      s2: 200,
      s3: 300,
      s4: 400,
      s5: 500,
      s6: 600,
    };
    for (const id of ids) {
      active.set(id, { cwd: '/x', session: { disconnect: vi.fn(async () => {}) }, toolFactory: () => [], lastUsedAt: usedAt[id] });
    }

    await (manager as unknown as { evictInactiveSessions: () => Promise<void> }).evictInactiveSessions();

    // MAX is 5, so 2 least-recently-used (s1=100, s2=200) must be evicted.
    expect(active.size).toBe(5);
    expect(active.has('s1')).toBe(false);
    expect(active.has('s2')).toBe(false);
    // s0 is the oldest by insertion but most-recently-used → survives.
    expect(active.has('s0')).toBe(true);
    expect(runtime.disposeSessionRuntime).toHaveBeenCalledWith('s1');
    expect(runtime.disposeSessionRuntime).toHaveBeenCalledWith('s2');
  });

  // The candidate list is a snapshot, but stopping is async. A session that
  // starts dispatching while an earlier eviction awaits must not be torn down:
  // stop() clears dispatch state unconditionally, so evicting a live turn both
  // kills it and makes the session report not-busy while it is still streaming.
  it('spares a session that becomes busy while an earlier eviction is awaiting', async () => {
    const { SessionManager } = await import('../../src/session-manager.js');
    const { dispatchState } = await import('../../src/dispatch-state.js');
    const manager = new SessionManager();
    const active = (manager as unknown as { activeSessions: Map<string, FakeActive> }).activeSessions;

    const usedAt: Record<string, number> = { s0: 1000, s1: 100, s2: 200, s3: 300, s4: 400, s5: 500, s6: 600 };
    for (const id of Object.keys(usedAt)) {
      const disconnect = id === 's1'
        // s1 is evicted first; its await is the window in which s2 goes busy.
        ? vi.fn(async () => { dispatchState.start('s2', 'corr-s2'); })
        : vi.fn(async () => {});
      active.set(id, { cwd: '/x', session: { disconnect }, toolFactory: () => [], lastUsedAt: usedAt[id] });
    }

    try {
      await (manager as unknown as { evictInactiveSessions: () => Promise<void> }).evictInactiveSessions();

      expect(active.has('s1')).toBe(false);
      expect(active.has('s2')).toBe(true);
      expect(dispatchState.isBusy('s2')).toBe(true);
      expect(runtime.disposeSessionRuntime).not.toHaveBeenCalledWith('s2');
    } finally {
      dispatchState.end('s2');
    }
  });
});
