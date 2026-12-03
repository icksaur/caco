/**
 * spec-session-in-use: SessionManager attach admission (A1, A2, A10) and the
 * first-sighting scan (A9, A12).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sdk = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeSdk());
const storage = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeStorage());
const runtime = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeRuntime());
const eventBus = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeEventBus());
const store = await vi.hoisted(async () => (await import('../helpers/session-manager-fakes.js')).fakeSdkSessionStore());
const repair = vi.hoisted(() => ({
  shouldAutoRepairSessionError: vi.fn(() => true),
  repairSessionEvents: vi.fn(() => 'repaired line 3'),
}));

vi.mock('@github/copilot-sdk', () => sdk);
vi.mock('../../src/storage.js', () => storage);
vi.mock('../../src/session-runtime.js', () => runtime);
vi.mock('../../src/event-bus.js', () => eventBus);
vi.mock('../../src/sdk-session-store.js', () => store);
vi.mock('../../src/session-auto-repair.js', () => repair);
vi.mock('../../src/prompts.js', () => ({
  buildSystemMessage: vi.fn(async () => ({ mode: 'append', content: '' })),
  resolveSystemMessage: vi.fn((m: unknown) => m),
  toSdkSystemMessage: vi.fn((m: unknown) => m),
}));
vi.mock('../../src/mcp-config-loader.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeMcpConfigLoader());
vi.mock('../../src/provider-registry.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeProviderRegistry());
vi.mock('../../src/quota-poller.js', async () => (await import('../helpers/session-manager-fakes.js')).fakeQuotaPoller());

const { SessionManager } = await import('../../src/session-manager.js');
const { SessionInUseError } = await import('../../src/session-in-use.js');
import type { ResumeConfig } from '../../src/types.js';

type Internals = {
  sessionCache: Map<string, { cwd: string | null; summary: string | null }>;
  activeSessions: Map<string, unknown>;
};

function fakeSession(alreadyInUse: boolean | 'throw' | 'absent') {
  const snapshot = vi.fn(async () => {
    if (alreadyInUse === 'throw') throw new Error('rpc failed');
    return alreadyInUse === 'absent' ? {} : { alreadyInUse };
  });
  return { sessionId: 'resumed', disconnect: vi.fn(async () => {}), rpc: { metadata: { snapshot } } };
}

function setup(id = 'sess-1') {
  const manager = new SessionManager();
  const internals = manager as unknown as Internals;
  internals.sessionCache.set(id, { cwd: process.cwd(), summary: null });
  return { manager, internals, id };
}

const cfg = (extra: Partial<ResumeConfig> = {}): ResumeConfig => ({ toolFactory: () => [], ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  storage.meta.clear();
  store.readSessionWorkspace.mockReturnValue(null);
  store.readSessionHeadResult.mockReturnValue({ ok: true, value: { start: null, hasMore: false } });
  store.listSessionIds.mockReturnValue([]);
  sdk.fakeClient.rpc.sessions.releaseLock.mockResolvedValue({});
});

describe('A1: refusal releases, never publishes, throws SessionInUseError', () => {
  for (const intent of ['view', 'automation', 'send'] as const) {
    it(`intent ${intent} without a token is refused`, async () => {
      const { manager, internals, id } = setup();
      storage.meta.set(id, { name: '', originClient: 'vscode-agent-host' });
      const session = fakeSession(true);
      sdk.fakeClient.resumeSession.mockResolvedValueOnce(session as never);

      const err = await manager.resume(id, cfg({ intent })).catch(e => e);

      expect(err).toBeInstanceOf(SessionInUseError);
      expect((err as InstanceType<typeof SessionInUseError>).client).toBe('vscode-agent-host');
      expect(sdk.fakeClient.rpc.sessions.releaseLock).toHaveBeenCalledWith({ sessionId: id });
      expect(session.disconnect).toHaveBeenCalled();
      expect(internals.activeSessions.has(id)).toBe(false);
      expect(manager.isHeldElsewhere(id)).toBe(false);
    });
  }

  it('a send with a valid token publishes the handle and consumes the token', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(true) as never);
    const takeover = vi.fn(() => true);

    await manager.resume(id, cfg({ intent: 'send', takeover }));

    expect(takeover).toHaveBeenCalledTimes(1);
    expect(internals.activeSessions.has(id)).toBe(true);
    expect(sdk.fakeClient.rpc.sessions.releaseLock).not.toHaveBeenCalled();
  });

  it('a send whose token is invalid is refused', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(true) as never);

    await expect(manager.resume(id, cfg({ intent: 'send', takeover: () => false }))).rejects.toBeInstanceOf(SessionInUseError);
    expect(internals.activeSessions.has(id)).toBe(false);
  });

  it('automation never consults a token', async () => {
    const { manager, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(true) as never);
    const takeover = vi.fn(() => true);

    await expect(manager.resume(id, cfg({ intent: 'automation', takeover }))).rejects.toBeInstanceOf(SessionInUseError);
    expect(takeover).not.toHaveBeenCalled();
  });

  it('a release failure marks heldElsewhere; later attaches are refused without resuming until a take-over', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.rpc.sessions.releaseLock.mockRejectedValueOnce(new Error('nope'));
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(true) as never);

    await expect(manager.resume(id, cfg({ intent: 'view' }))).rejects.toBeInstanceOf(SessionInUseError);
    expect(manager.isHeldElsewhere(id)).toBe(true);

    sdk.fakeClient.resumeSession.mockClear();
    await expect(manager.resume(id, cfg({ intent: 'automation' }))).rejects.toBeInstanceOf(SessionInUseError);
    expect(sdk.fakeClient.resumeSession).not.toHaveBeenCalled();

    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(true) as never);
    await manager.resume(id, cfg({ intent: 'send', takeover: () => true }));
    expect(internals.activeSessions.has(id)).toBe(true);
    expect(manager.isHeldElsewhere(id)).toBe(false);
  });

  it('a session Caco already holds is never checked (I5)', async () => {
    const { manager, internals, id } = setup();
    internals.activeSessions.set(id, { cwd: '/x', session: fakeSession(true), toolFactory: () => [], lastUsedAt: 0 });

    await manager.resume(id, cfg({ intent: 'automation' }));

    expect(sdk.fakeClient.resumeSession).not.toHaveBeenCalled();
  });
});

describe('A2/A10: concurrency and per-request admission', () => {
  it('concurrent resumes of a held session all get the refusal', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValue(fakeSession(true) as never);

    const results = await Promise.allSettled([
      manager.resume(id, cfg({ intent: 'view' })),
      manager.resume(id, cfg({ intent: 'automation' })),
      manager.resume(id, cfg({ intent: 'send' })),
    ]);

    for (const r of results) {
      expect(r.status).toBe('rejected');
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(SessionInUseError);
    }
    expect(sdk.fakeClient.resumeSession).toHaveBeenCalledTimes(1);
    expect(internals.activeSessions.has(id)).toBe(false);
  });

  it('a token send queued behind a refused view runs its own attach and consumes its token', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValue(fakeSession(true) as never);
    const takeover = vi.fn(() => true);

    const view = manager.resume(id, cfg({ intent: 'view' }));
    const send = manager.resume(id, cfg({ intent: 'send', takeover }));

    await expect(view).rejects.toBeInstanceOf(SessionInUseError);
    await send;
    expect(sdk.fakeClient.resumeSession).toHaveBeenCalledTimes(2);
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(internals.activeSessions.has(id)).toBe(true);
  });

  it('a view queued behind an admitted token send reuses the handle', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValue(fakeSession(true) as never);

    const send = manager.resume(id, cfg({ intent: 'send', takeover: () => true }));
    const view = manager.resume(id, cfg({ intent: 'view' }));

    await Promise.all([send, view]);
    expect(sdk.fakeClient.resumeSession).toHaveBeenCalledTimes(1);
    expect(internals.activeSessions.has(id)).toBe(true);
  });

  it('the snapshot verdict decides: false admits', async () => {
    const { manager, internals, id } = setup();
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(false) as never);
    await manager.resume(id, cfg({ intent: 'automation' }));
    expect(internals.activeSessions.has(id)).toBe(true);
  });

  it('a throwing snapshot leaves the session unattached with a retryable error (I8)', async () => {
    const { manager, internals, id } = setup();
    const session = fakeSession('throw');
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(session as never);

    const err = await manager.resume(id, cfg({ intent: 'send', takeover: () => true })).catch(e => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SessionInUseError);
    expect(String(err.message)).toMatch(/Try again/);
    expect(session.disconnect).toHaveBeenCalled();
    expect(internals.activeSessions.has(id)).toBe(false);
  });

  it('a snapshot without the field admits and logs once per session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { manager, internals, id } = setup();
      sdk.fakeClient.resumeSession.mockResolvedValue(fakeSession('absent') as never);
      await manager.resume(id, cfg());
      expect(internals.activeSessions.has(id)).toBe(true);
      internals.activeSessions.delete(id);
      await manager.resume(id, cfg());
      const logs = warn.mock.calls.filter(c => String(c[0]).includes('did not report alreadyInUse'));
      expect(logs).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('the missing-journal recreate never runs for a foreign session', async () => {
    const { manager, id } = setup();
    store.readSessionHeadResult.mockReturnValue({ ok: false, kind: 'missing' } as never);
    storage.meta.set(id, { name: '', originClient: 'vscode-agent-host' });

    await expect(manager.resume(id, cfg({ intent: 'view' }))).rejects.toThrow(/not created by Caco/);
    expect(sdk.fakeClient.createSession).not.toHaveBeenCalled();
  });

  it('the missing-journal recreate never runs for a session without Caco meta or with a foreign workspace', async () => {
    const { manager, id } = setup();
    store.readSessionHeadResult.mockReturnValue({ ok: false, kind: 'missing' } as never);
    await expect(manager.resume(id, cfg())).rejects.toThrow(/not created by Caco/);

    storage.meta.set(id, { name: '' });
    store.readSessionWorkspace.mockReturnValue({ clientName: 'github/cli' } as never);
    await expect(manager.resume(id, cfg())).rejects.toThrow(/not created by Caco/);
    expect(sdk.fakeClient.createSession).not.toHaveBeenCalled();
  });

  it('the missing-journal recreate still runs for a Caco-owned session', async () => {
    const { manager, id } = setup();
    store.readSessionHeadResult.mockReturnValue({ ok: false, kind: 'missing' } as never);
    storage.meta.set(id, { name: '' });
    store.readSessionWorkspace.mockReturnValue({ clientName: 'sdk' } as never);

    await manager.resume(id, cfg());
    expect(sdk.fakeClient.createSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id }));
  });

  it('journal repair does not run for a foreign session', async () => {
    const { manager, id } = setup();
    storage.meta.set(id, { name: '', originClient: 'github/cli' });
    sdk.fakeClient.resumeSession.mockRejectedValueOnce(new Error('bad event at line 3'));

    await expect(manager.resume(id, cfg())).rejects.toThrow(/line 3/);
    expect(repair.repairSessionEvents).not.toHaveBeenCalled();
  });

  it('journal repair still runs for a Caco-owned session', async () => {
    const { manager, internals, id } = setup();
    storage.meta.set(id, { name: '' });
    sdk.fakeClient.resumeSession.mockRejectedValueOnce(new Error('bad event at line 3'));
    sdk.fakeClient.resumeSession.mockResolvedValueOnce(fakeSession(false) as never);

    const result = await manager.resume(id, cfg());
    expect(repair.repairSessionEvents).toHaveBeenCalled();
    expect(result.repairMessage).toBe('repaired line 3');
    expect(internals.activeSessions.has(id)).toBe(true);
  });

  it('records originClient before attaching, but does not file into VS Code', async () => {
    const { manager, id } = setup();
    storage.meta.set(id, { name: '' });
    store.readSessionWorkspace.mockReturnValue({ clientName: 'vscode-agent-host' } as never);
    sdk.fakeClient.resumeSession.mockImplementationOnce(async () => {
      expect(storage.meta.get(id)?.originClient).toBe('vscode-agent-host');
      return fakeSession(false) as never;
    });

    await manager.resume(id, cfg());
    expect(storage.meta.get(id)?.folder).toBeUndefined();
  });
});

describe('A9/A12: first sighting in the discovery scan', () => {
  const start = { ok: true, value: { start: { type: 'session.start', data: { context: { cwd: '/w' } } }, hasMore: false } };

  function scan(ids: string[], clients: Record<string, string | undefined>) {
    store.listSessionIds.mockReturnValue(ids as never);
    store.readSessionHeadResult.mockReturnValue(start as never);
    store.readSessionWorkspace.mockImplementation(((id: string) => ({ clientName: clients[id] })) as never);
    const manager = new SessionManager();
    manager.refreshCache();
    return manager;
  }

  it('a root VS Code session gets originClient and the VS Code folder on first scan', () => {
    storage.meta.set('vs', { name: '' });
    scan(['vs'], { vs: 'vscode-agent-host' });
    expect(storage.meta.get('vs')).toMatchObject({ originClient: 'vscode-agent-host', folder: 'VS Code' });
  });

  it('after the user moves it back to the root, later scans leave it there and write nothing', () => {
    storage.meta.set('vs', { name: '' });
    scan(['vs'], { vs: 'vscode-agent-host' });
    delete storage.meta.get('vs')!.folder;
    storage.updateSessionMeta.mockClear();

    scan(['vs'], { vs: 'vscode-agent-host' });
    expect(storage.meta.get('vs')?.folder).toBeUndefined();
    expect(storage.updateSessionMeta).not.toHaveBeenCalled();
  });

  it('a foldered or pinned VS Code session gets originClient but keeps its folder', () => {
    storage.meta.set('a', { name: '', folder: 'work' });
    storage.meta.set('b', { name: '', folder: '📌' });
    scan(['a', 'b'], { a: 'vscode-agent-host', b: 'vscode-agent-host' });
    expect(storage.meta.get('a')).toMatchObject({ originClient: 'vscode-agent-host', folder: 'work' });
    expect(storage.meta.get('b')).toMatchObject({ originClient: 'vscode-agent-host', folder: '📌' });
  });

  it('a CLI session gets originClient and no folder', () => {
    storage.meta.set('c', { name: '' });
    scan(['c'], { c: 'github/cli' });
    expect(storage.meta.get('c')?.originClient).toBe('github/cli');
    expect(storage.meta.get('c')?.folder).toBeUndefined();
  });

  it('an sdk session is untouched', () => {
    storage.meta.set('s', { name: '' });
    scan(['s'], { s: 'sdk' });
    expect(storage.updateSessionMeta).not.toHaveBeenCalled();
    expect(storage.meta.get('s')?.originClient).toBeUndefined();
  });

  it('missing meta is created on first sighting', () => {
    const manager = scan(['m'], { m: 'vscode-agent-host' });
    expect(storage.meta.get('m')).toMatchObject({ originClient: 'vscode-agent-host', folder: 'VS Code' });
    expect(manager.getSessionCwd('m')).toBe('/w');
  });

  it('corrupt or unwritable meta does not abort the scan; the session is registered and retried next scan', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = storage.updateSessionMeta.getMockImplementation();
    try {
      storage.updateSessionMeta.mockImplementation(((id: string) => {
        if (id === 'corrupt') return false;
        throw new Error('EPERM');
      }) as never);
      const manager = scan(['corrupt', 'locked'], { corrupt: 'vscode-agent-host', locked: 'github/cli' });
      expect(manager.getSessionCwd('corrupt')).toBe('/w');
      expect(manager.getSessionCwd('locked')).toBe('/w');

      storage.updateSessionMeta.mockClear();
      manager.refreshCache();
      expect(storage.updateSessionMeta).toHaveBeenCalledWith('corrupt', expect.any(Function));
      expect(storage.updateSessionMeta).toHaveBeenCalledWith('locked', expect.any(Function));
    } finally {
      if (original) storage.updateSessionMeta.mockImplementation(original);
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('the list row carries originClient from meta only', () => {
    storage.meta.set('vs', { name: '' });
    storage.meta.set('own', { name: '' });
    const manager = scan(['vs', 'own'], { vs: 'vscode-agent-host', own: 'sdk' });
    store.readSessionWorkspace.mockReturnValue({ clientName: 'sdk' } as never);
    const rows = manager.list();
    expect(rows.find(r => r.sessionId === 'vs')?.originClient).toBe('vscode-agent-host');
    expect(rows.find(r => r.sessionId === 'own')?.originClient).toBeUndefined();
  });
});
