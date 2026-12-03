/**
 * Fresh fakes for SessionManager suites (architecture review 2026-12, rank 1).
 *
 * Each builder returns a NEW object with new spies, so suites never share
 * mutable mock state. Suites still register their own `vi.mock(...)` calls
 * (hoisting stays local and visible), and keep their own knobs: override a
 * spy after building, or pass an option. When a module SessionManager imports
 * changes shape, fix it here once instead of in every suite.
 *
 * Usage:
 *   const sdk = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeSdk());
 *   vi.mock('@github/copilot-sdk', () => sdk);
 *   vi.mock('../../src/sdk-session-store.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeSdkSessionStore());
 */
import { vi } from 'vitest';

export function fakeSdk(opts: { distinctClients?: boolean } = {}) {
  const fakeClient = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    ping: vi.fn(async () => ({ message: 'ok', timestamp: new Date(0).toISOString() })),
    getState: vi.fn(() => 'connected'),
    createSession: vi.fn(async () => ({ sessionId: 'created', disconnect: vi.fn(async () => {}) })),
    resumeSession: vi.fn(async () => ({
      sessionId: 'resumed',
      disconnect: vi.fn(async () => {}),
      rpc: { metadata: { snapshot: vi.fn(async () => ({ alreadyInUse: false })) } },
    })),
    deleteSession: vi.fn(async () => {}),
    listModels: vi.fn(async () => []),
    rpc: {
      account: { getQuota: vi.fn(async () => ({ quotaSnapshots: {} })) },
      models: { list: vi.fn(async () => ({ models: [] })) },
      tools: { list: vi.fn(async () => ({ tools: [] })) },
      sessions: { fork: vi.fn(async () => ({ sessionId: 'forked' })), releaseLock: vi.fn(async () => ({})) },
    },
  };
  return {
    fakeClient,
    // distinctClients: each start yields a DISTINCT instance sharing fakeClient's
    // spies via the prototype, for suites that test client-identity guards.
    CopilotClient: vi.fn(function CopilotClient() {
      return opts.distinctClients ? Object.create(fakeClient) : fakeClient;
    }),
    approveAll: vi.fn(),
  };
}

/** In-memory session meta with the real update contract (createIfMissing). */
export function fakeStorage() {
  const meta = new Map<string, Record<string, unknown>>();
  return {
    meta,
    ensureSessionMeta: vi.fn((sessionId: string) => { if (!meta.has(sessionId)) meta.set(sessionId, { name: '' }); }),
    getSessionMeta: vi.fn((sessionId: string) => meta.get(sessionId)),
    setSessionMeta: vi.fn((sessionId: string, value: Record<string, unknown>) => meta.set(sessionId, value)),
    updateSessionMeta: vi.fn((sessionId: string, mutate: (m: Record<string, unknown>) => void, opts?: { createIfMissing?: boolean }) => {
      const existing = meta.get(sessionId);
      if (!existing && opts?.createIfMissing === false) return false;
      const value = existing ?? { name: '' };
      mutate(value);
      meta.set(sessionId, value);
      return true;
    }),
    setSessionOrder: vi.fn(),
    hasValidText: (s: unknown) => typeof s === 'string' && s.trim().length > 0,
  };
}

export const fakeRuntime = () => ({ disposeSessionRuntime: vi.fn() });

export const fakeEventBus = () => ({ broadcastEvent: vi.fn(), broadcastGlobalEvent: vi.fn() });

export const fakeSdkSessionStore = () => ({
  readSessionWorkspace: vi.fn(() => null),
  readSessionEvents: vi.fn(() => []),
  readSessionHeadResult: vi.fn(() => ({ ok: true, value: { start: null, hasMore: false } })),
  parseSessionModel: vi.fn(() => null),
  listSessionIds: vi.fn(() => []),
  listSessionLockPids: vi.fn((): number[] | null => []),
  STATE_DIR: '/tmp/nonexistent-state',
});

export const fakeMcpConfigLoader = () => ({ loadMcpServers: vi.fn(async () => ({})) });

export const fakeProviderRegistry = () => ({
  hasProviders: vi.fn(() => false),
  listByokModels: vi.fn(() => []),
  resolveModel: vi.fn((model: string) => ({ sdkModel: model, cacoId: model })),
});

export const fakeQuotaPoller = () => ({ pollQuota: vi.fn() });
