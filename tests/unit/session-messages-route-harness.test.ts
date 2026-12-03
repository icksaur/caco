import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type Mock } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const routeMocks = vi.hoisted(() => {
  const sessionManager = {
    getSessionCwd: vi.fn((_sessionId: string): string | null => '/tmp/caco-test-cwd'),
    isBusy: vi.fn(() => false),
    cancelSession: vi.fn(async () => ({ forced: false })),
    resetAutoContinue: vi.fn(),
    sendStream: vi.fn(async () => {}),
    checkAgentCall: vi.fn((_correlationId: string, _sessionId: string): { allowed: boolean; reason?: string } => ({ allowed: true })),
    isActive: vi.fn(() => true),
    resume: vi.fn(async () => {}),
    recordAgentCall: vi.fn(),
    getPendingTools: vi.fn((): string[] => []),
    getAutoContinueAttempts: vi.fn(() => 0),
    enableTools: vi.fn(async () => {}),
    clearPendingTools: vi.fn(),
    markContinuationInFlight: vi.fn(),
    clearContinuationInFlight: vi.fn(),
    bumpAutoContinueAttempts: vi.fn(),
    hasPendingAutoContinue: vi.fn(() => false),
    pollQuota: vi.fn(async () => {}),
    getModels: vi.fn((): unknown[] => []),
    ensureClientHealthy: vi.fn(async () => {}),
    markClientAuthFailed: vi.fn(),
    getSession: vi.fn(() => null),
    startDispatch: vi.fn(),
    endDispatch: vi.fn(),
    getDispatchDepth: vi.fn((_sessionId: string): number | undefined => 1),
    getRevealLineage: vi.fn((_sessionId: string) => undefined),
    getDispatchLineage: vi.fn((id: string) => {
      const depth = sessionManager.getDispatchDepth(id);
      return depth === undefined ? undefined : { depth, peerOrigin: false, turnId: 'turn' };
    }),
    nextDeferredToolsReminder: vi.fn(() => ({ text: '', commit: vi.fn() })),
  };
  return {
    sessionManager,
    setAutoContinuePrefProvider: vi.fn(),
    broadcastEvent: vi.fn(),
    broadcastGlobalEvent: vi.fn(),
    getLastAssistantMessage: vi.fn(async (_sessionId: string) => 'last response'),
    handleSessionIdle: vi.fn((_sessionId: string, _options: unknown, _deps: unknown): void => undefined),
    idleFeedAppend: vi.fn(),
    getSessionMeta: vi.fn((_sessionId: string): Record<string, unknown> | null => null),
    maybeAutoContinue: vi.fn(async (_sessionId: string, _deps: unknown): Promise<boolean> => false),
    updateSessionMeta: vi.fn((_sessionId: string, updater: (meta: { responseOptions?: object }) => void): boolean => {
      updater({ responseOptions: {} });
      return true;
    }),
  };
});

vi.mock('../../src/session-manager.js', () => ({ sessionManager: routeMocks.sessionManager, setAutoContinuePrefProvider: routeMocks.setAutoContinuePrefProvider }));
vi.mock('../../src/session-state.js', () => ({ sessionState: { preferences: {}, getSessionConfig: vi.fn(() => ({})) } }));
vi.mock('../../src/applet-state.js', () => ({ setAppletUserState: vi.fn(), setAppletNavigation: vi.fn() }));
vi.mock('../../src/image-utils.js', () => ({ parseImageDataUrl: vi.fn(() => null) }));
vi.mock('../../src/routes/websocket.js', () => ({ broadcastEvent: routeMocks.broadcastEvent, broadcastGlobalEvent: routeMocks.broadcastGlobalEvent }));
vi.mock('../../src/storage.js', () => ({ getSessionMeta: routeMocks.getSessionMeta, updateSessionMeta: routeMocks.updateSessionMeta }));
vi.mock('../../src/unobserved-tracker.js', () => ({ unobservedTracker: { markIdle: vi.fn() } }));
vi.mock('../../src/config.js', () => ({ DISPATCH_TIMEOUT_MS: 1000, AGENT_MAX_DEPTH: 3 }));
vi.mock('../../src/message-source.js', () => ({ prefixMessageSource: vi.fn((source: string, id: string, text: string) => `[${source}:${id}] ${text}`) }));
vi.mock('../../src/dispatch-watchdog.js', () => ({ createWatchdog: vi.fn(() => ({ cancel: vi.fn(), reset: vi.fn(), notifyEvent: vi.fn() })) }));
vi.mock('../../src/dispatch-state.js', () => ({ dispatchState: { signalIdle: vi.fn(), notifyActivity: vi.fn(), waitForIdle: vi.fn(async () => 'timeout'), getCorrelationId: vi.fn() } }));
vi.mock('../../src/dispatch-retry.js', () => ({ retryWithFreshClient: vi.fn() }));
vi.mock('../../src/dispatch-events.js', () => ({ applyDispatchEventEffects: vi.fn() }));
vi.mock('../../src/session-throughput.js', () => ({ resetRequest: vi.fn(), snapshot: vi.fn(() => ({})), markRequestComplete: vi.fn(() => null) }));
vi.mock('../../src/request-metrics-log.js', () => ({ appendRequestMetrics: vi.fn() }));
vi.mock('../../src/usage-metrics.js', () => ({ buildUsageRecord: vi.fn(() => ({})), emitUsageRecord: vi.fn(), resolveUsageRates: vi.fn(() => null) }));
vi.mock('../../src/model-billing.js', () => ({ modelCostSummary: vi.fn(() => ({})) }));
vi.mock('../../src/auto-continue-runtime.js', () => ({ maybeAutoContinue: routeMocks.maybeAutoContinue, AUTOCONTINUE_IDENTIFIER: 'auto', AUTO_CONTINUE_CAP: 3 }));
vi.mock('../../src/preferences.js', () => ({ isAutoContinueEnabled: vi.fn(() => false) }));
vi.mock('../../src/herd-runtime.js', () => ({ onSessionIdle: vi.fn() }));
vi.mock('../../src/idle-authority.js', () => ({ handleSessionIdle: routeMocks.handleSessionIdle }));
vi.mock('../../src/session-history.js', () => ({ getLastAssistantMessage: routeMocks.getLastAssistantMessage }));
vi.mock('../../src/idle-feed.js', () => ({ idleFeed: { append: routeMocks.idleFeedAppend } }));

import { _resetRunawaySafety } from '../../src/dispatch-admission.js';

let server: Server;
let base: string;
let handleIdle: (sessionId: string, ctx: { needsObservation: boolean; offerBaseline?: { at: string | null } }, correlationId?: string) => void;

beforeAll(async () => {
  const mod = await import('../../src/routes/session-messages.js');
  handleIdle = mod.handleIdle;
  const app = express();
  app.use(express.json());
  app.use('/api', mod.router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(() => { server?.close(); });

beforeEach(() => {
  vi.clearAllMocks();
  // Each test starts with a fresh automatic-turn budget (spec-runaway-safety).
  _resetRunawaySafety();
  routeMocks.sessionManager.getSessionCwd.mockReturnValue('/tmp/caco-test-cwd');
  routeMocks.sessionManager.isBusy.mockReturnValue(false);
  routeMocks.sessionManager.cancelSession.mockResolvedValue({ forced: false });
  routeMocks.updateSessionMeta.mockImplementation((_sessionId: string, updater: (meta: { responseOptions?: object }) => void) => { updater({ responseOptions: {} }); return true; });
  routeMocks.handleSessionIdle.mockImplementation((_sessionId: string, _options: unknown, _deps: unknown) => undefined);
  routeMocks.maybeAutoContinue.mockResolvedValue(false);
  routeMocks.sessionManager.getDispatchDepth.mockReturnValue(1);
});

const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

describe('session messages route harness', () => {
  it('400s messages with a missing prompt before touching the session manager', async () => {
    const res = await postJson('/sessions/s1/messages', {});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'prompt is required' });
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
    expect(routeMocks.sessionManager.getSessionCwd).not.toHaveBeenCalled();
  });

  it('400s agent-initiated messages that omit correlationId', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'agent', fromSession: 'agent-source' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'correlationId required for agent-initiated calls' });
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it('400s a fromSession without source:agent (biconditional contract)', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', fromSession: 'agent-source', correlationId: 'c1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "source:'agent' requires fromSession, and fromSession requires source:'agent'" });
  });

  it('400s source:agent without a fromSession (biconditional contract)', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'agent', correlationId: 'c1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "source:'agent' requires fromSession, and fromSession requires source:'agent'" });
  });

  it('404s when the session cwd lookup misses', async () => {
    routeMocks.sessionManager.getSessionCwd.mockReturnValue(null);
    const res = await postJson('/sessions/missing/messages', { prompt: 'hi' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session not found: missing' });
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it('keeps a pending reveal when a message is refused because the session is busy', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi' });
    expect(res.status).toBe(409);
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it('re-arms auto-continue when a message starts a new dispatch', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi' });
    expect(res.status).toBe(200);
    expect(routeMocks.sessionManager.resetAutoContinue).toHaveBeenCalledWith('s1');
  });

  it('keeps a pending reveal when the user steers the revealing turn', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    const res = await postJson('/sessions/s1/messages', { prompt: 'steer', mode: 'immediate' });
    expect(res.status).toBe(200);
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it.each([
    ['an agent self-post', { prompt: 'loop', source: 'agent', fromSession: 's1', correlationId: 'c1' }, 400],
    ['an agent call past the depth limit', { prompt: 'w', source: 'agent', fromSession: 'deep', correlationId: 'c1' }, 400],
    ['an expired scheduler message', { prompt: 'w', source: 'scheduler', scheduleSlug: 'restart', notAfter: new Date(Date.now() - 1000).toISOString() }, 410],
  ])('keeps a pending reveal when the route rejects %s', async (_label, body, status) => {
    routeMocks.sessionManager.getDispatchDepth.mockReturnValue(3);
    const res = await postJson('/sessions/s1/messages', body);
    expect(res.status).toBe(status);
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it('keeps a pending reveal when resuming the session fails', async () => {
    routeMocks.sessionManager.isActive.mockReturnValueOnce(false);
    routeMocks.sessionManager.resume.mockRejectedValueOnce(new Error('resume broke'));
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi' });
    expect(res.status).toBe(500);
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
  });

  it('403s immediate steering from agent sources', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'steer', source: 'agent', mode: 'immediate' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Steering is only available for user input' });
    expect(routeMocks.sessionManager.getSessionCwd).toHaveBeenCalledWith('s1');
    expect(routeMocks.sessionManager.isBusy).not.toHaveBeenCalled();
  });

  it('400s immediate steering when the session is not busy', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'steer', mode: 'immediate' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Cannot steer: session is not busy' });
    expect(routeMocks.sessionManager.isBusy).toHaveBeenCalledWith('s1');
    expect(routeMocks.sessionManager.sendStream).not.toHaveBeenCalled();
  });

  it('accepts immediate steering when the user steers a busy session', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    const res = await postJson('/sessions/s1/messages', { prompt: 'steer now', mode: 'immediate' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: 's1', steered: true });
    expect(routeMocks.sessionManager.sendStream).toHaveBeenCalledWith('s1', 'steer now', { mode: 'immediate' });
    expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', { type: 'user.message', data: { content: 'steer now' } });
  });

  it('500s immediate steering when sendStream rejects', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    routeMocks.sessionManager.sendStream.mockRejectedValueOnce(new Error('stream refused'));
    const res = await postJson('/sessions/s1/messages', { prompt: 'steer now', mode: 'immediate' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Steer failed: stream refused' });
  });

  it('409s non-immediate messages while the session is busy', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Session is busy processing another message', code: 'SESSION_BUSY' });
  });

  it('400s an agent self-post before dispatch', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'loop', source: 'agent', fromSession: 's1', correlationId: 'corr-1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Cannot post to own session' });
  });

  it('400s when the agent-call runaway guard rejects the correlation', async () => {
    routeMocks.sessionManager.checkAgentCall.mockReturnValueOnce({ allowed: false, reason: 'too many calls' });
    const res = await postJson('/sessions/s2/messages', { prompt: 'relay', source: 'agent', fromSession: 's1', correlationId: 'corr-1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Agent call rejected: too many calls' });
    expect(routeMocks.sessionManager.checkAgentCall).toHaveBeenCalledWith('corr-1', 's2');
  });

  describe('peer messages (spec-peer-session-tools)', () => {
    const peerBody = (extra: Record<string, unknown> = {}) => ({
      prompt: 'from afar', source: 'peer',
      fromPeer: { instanceId: 'inst-1234567890', instanceName: 'Lap<top>', sessionId: 'abcdef1234567890' },
      ...extra,
    });
    const hop = { 'X-Caco-Peer-Hop': '1' };

    it('dispatches a root at depth 1 with peer origin, prefixes the sender, and returns the turn id', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(3);
      const res = await postJson('/sessions/s1/messages', peerBody(), hop);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.correlationId).toEqual(expect.any(String));
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('s1', body.correlationId, { depth: 1, peerOrigin: true });
      const { prefixMessageSource } = await import('../../src/message-source.js');
      expect(prefixMessageSource).toHaveBeenCalledWith('peer', 'Lap_top_/abcdef12', 'from afar');
    });

    it.each<[string, Record<string, unknown>, Record<string, string>]>([
      ['no hop header', {}, {}],
      ['a hop of 2', {}, { 'X-Caco-Peer-Hop': '2' }],
      ['a bad instance id', { fromPeer: { instanceId: 'a b', sessionId: 's' } }, hop],
      ['no fromPeer', { fromPeer: undefined }, hop],
      ['fromSession', { fromSession: 'x' }, hop],
      ['a correlationId', { correlationId: 'c' }, hop],
    ])('400s %s', async (_label, extra, headers) => {
      const res = await postJson('/sessions/s1/messages', peerBody(extra), headers);
      expect(res.status).toBe(400);
      expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
    });

    it('403s a peer message that tries to steer', async () => {
      routeMocks.sessionManager.isBusy.mockReturnValue(true);
      const res = await postJson('/sessions/s1/messages', peerBody({ mode: 'immediate' }), hop);
      expect(res.status).toBe(403);
      expect(routeMocks.sessionManager.sendStream).not.toHaveBeenCalled();
    });

    it('409s a herd child', async () => {
      routeMocks.getSessionMeta.mockImplementation(() => ({ orchestratedBy: 'parent-1' }));
      const res = await postJson('/sessions/s1/messages', peerBody(), hop);
      routeMocks.getSessionMeta.mockImplementation(() => null);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toContain('herd child');
    });

    it('an agent call from a peer-rooted caller inherits peer origin', async () => {
      routeMocks.sessionManager.getDispatchLineage.mockImplementationOnce(() => ({ depth: 1, peerOrigin: true, turnId: 't' }));
      const res = await postJson('/sessions/child-a/messages', { prompt: 'work', source: 'agent', fromSession: 'parent', correlationId: 'corr-1' });
      expect(res.status).toBe(200);
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('child-a', expect.any(String), { depth: 2, peerOrigin: true });
    });
  });

  describe('hop-count depth (spec-herd-depth-breadth)', () => {
    it('fan-out: an agent call from a depth-1 caller dispatches the child at depth 2', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(1);
      const res = await postJson('/sessions/child-a/messages', { prompt: 'work', source: 'agent', fromSession: 'parent', correlationId: 'corr-1' });
      expect(res.status).toBe(200);
      expect(routeMocks.sessionManager.getDispatchDepth).toHaveBeenCalledWith('parent');
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('child-a', expect.any(String), { depth: 2, peerOrigin: false });
    });

    it('fan-out is flat: a second child from the same depth-1 caller is also depth 2', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(1);
      await postJson('/sessions/child-a/messages', { prompt: 'work', source: 'agent', fromSession: 'parent', correlationId: 'corr-1' });
      await postJson('/sessions/child-b/messages', { prompt: 'work', source: 'agent', fromSession: 'parent', correlationId: 'corr-1' });
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('child-b', expect.any(String), { depth: 2, peerOrigin: false });
    });

    it('nesting: a depth-2 caller pushes its child to depth 3 (allowed at max 3)', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(2);
      const res = await postJson('/sessions/grandchild/messages', { prompt: 'work', source: 'agent', fromSession: 'child', correlationId: 'corr-1' });
      expect(res.status).toBe(200);
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('grandchild', expect.any(String), { depth: 3, peerOrigin: false });
    });

    it('nesting: a depth-3 caller pushes past the limit and is rejected', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(3);
      const res = await postJson('/sessions/too-deep/messages', { prompt: 'work', source: 'agent', fromSession: 'deep-caller', correlationId: 'corr-1' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Agent call rejected: Effective call depth 4 exceeds limit (max 3)' });
      expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
    });

    it('absent/idle caller: an agent call whose caller has no live dispatch is rejected', async () => {
      routeMocks.sessionManager.getDispatchDepth.mockReturnValue(undefined);
      const res = await postJson('/sessions/s2/messages', { prompt: 'work', source: 'agent', fromSession: 'idle-parent', correlationId: 'corr-1' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Agent call rejected: caller has no active dispatch' });
      expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
    });

    it('wake-pop: a source:system wake is a root at depth 1 regardless of any child depth', async () => {
      const res = await postJson('/sessions/parent/messages', { prompt: 'your herd needs attention', source: 'system' });
      expect(res.status).toBe(200);
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('parent', expect.any(String), { depth: 1, peerOrigin: false });
    });

    it('root: a plain user message dispatches at depth 1', async () => {
      const res = await postJson('/sessions/s1/messages', { prompt: 'hello' });
      expect(res.status).toBe(200);
      expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('s1', expect.any(String), { depth: 1, peerOrigin: false });
    });
  });

  it('reaches only the no-session dispatch teardown path for a normal message', async () => {
    routeMocks.sessionManager.getSession.mockReturnValueOnce(null);
    const res = await postJson('/sessions/s1/messages', { prompt: 'dispatch then stop' }, { 'x-request-id': 'req-1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: 's1', correlationId: expect.any(String) });
    expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalledWith('s1', expect.any(String), { depth: 1, peerOrigin: false });
    expect(routeMocks.sessionManager.endDispatch).toHaveBeenCalledWith('s1', false);
    expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', { type: 'session.error', data: { message: 'No active session' } });
    expect(routeMocks.broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.busy', data: { sessionId: 's1', isBusy: false } });
  });

  it('wires idle authority dependencies without starting a message dispatch', async () => {
    routeMocks.handleSessionIdle.mockImplementation((_sessionId: string, _options: unknown, rawDeps: unknown) => {
      const deps = rawDeps as { hasPendingAutoContinue: (id: string) => boolean; pendingToolCount: (id: string) => number; runAutoContinue: (id: string, ctx: { needsObservation: boolean }) => Promise<boolean>; markIdle: (id: string) => void; herdOnSessionIdle: (id: string) => void; pollQuota: () => void; signalDispatchIdle: (id: string) => void; notifyExternalIdle: (id: string) => void };
      expect(deps.hasPendingAutoContinue('s1')).toBe(false);
      expect(deps.pendingToolCount('s1')).toBe(0);
      deps.markIdle('s1'); deps.herdOnSessionIdle('s1'); deps.pollQuota(); deps.signalDispatchIdle('s1'); deps.notifyExternalIdle('s1');
      void deps.runAutoContinue('s1', { needsObservation: true });
    });
    routeMocks.maybeAutoContinue.mockImplementationOnce(async (_sessionId: string, rawDeps: unknown) => {
      const deps = rawDeps as { getPendingTools: (id: string) => string[]; getAttempts: (id: string) => number; isBusy: (id: string) => boolean; reassert: (id: string, tools: string[]) => Promise<void>; clearPendingTools: (id: string) => void; markContinuing: (id: string) => void; clearContinuing: (id: string) => void; bumpAttempts: (id: string) => void; emitSystem: (id: string, text: string) => void; enabled: () => boolean };
      expect(deps.getPendingTools('s1')).toEqual([]);
      expect(deps.getAttempts('s1')).toBe(0);
      expect(deps.isBusy('s1')).toBe(false);
      await deps.reassert('s1', ['tool-a']);
      deps.clearPendingTools('s1'); deps.markContinuing('s1'); deps.clearContinuing('s1'); deps.bumpAttempts('s1'); deps.emitSystem('s1', 'continuing');
      expect(deps.enabled()).toBe(false);
      return false;
    });
    handleIdle('s1', { needsObservation: true }, 'corr-1');
    await vi.waitFor(() => { expect(routeMocks.idleFeedAppend).toHaveBeenCalledWith('s1', 'last response', 'interactive', 'corr-1', false); });
    expect(routeMocks.maybeAutoContinue).toHaveBeenCalled();
    expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', { type: 'session.info', data: { message: 'continuing' } });
  });

  it('returns cancel success without a forced busy broadcast when cancelSession is not forced', async () => {
    const res = await postJson('/sessions/s1/cancel', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, forced: false });
    expect(routeMocks.updateSessionMeta).toHaveBeenCalledWith('s1', expect.any(Function), { createIfMissing: false });
    expect(routeMocks.sessionManager.cancelSession).toHaveBeenCalledWith('s1');
    expect(routeMocks.broadcastGlobalEvent).not.toHaveBeenCalled();
  });

  it('broadcasts idle state when cancelSession force-clears a dispatch', async () => {
    routeMocks.sessionManager.cancelSession.mockResolvedValue({ forced: true });
    const res = await postJson('/sessions/s1/cancel', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, forced: true });
    expect(routeMocks.broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.busy', data: { sessionId: 's1', isBusy: false } });
  });

  it('a Stop on a busy session emits a cancelled outcome before aborting; an idle session emits none', async () => {
    const { onTurnOutcome } = await import('../../src/turn-outcome.js');
    const seen: Array<[string, string, string | undefined]> = [];
    const off = onTurnOutcome((id, outcome, reason) => {
      seen.push([id, outcome, reason]);
      expect(routeMocks.sessionManager.cancelSession).not.toHaveBeenCalled();
    });
    try {
      routeMocks.sessionManager.isBusy.mockReturnValue(false);
      await postJson('/sessions/s1/cancel', {});
      expect(seen).toEqual([]);
      routeMocks.sessionManager.cancelSession.mockClear();
      routeMocks.sessionManager.isBusy.mockReturnValue(true);
      await postJson('/sessions/s1/cancel', {});
      expect(seen).toEqual([['s1', 'cancelled', 'stopped by user']]);
    } finally {
      off();
      routeMocks.sessionManager.isBusy.mockReturnValue(false);
    }
  });

  describe('observation policy through real dispatches (spec-observation-verdict-completeness)', () => {
    type Ctx = { needsObservation: boolean; offerBaseline?: { at: string | null }; humanRooted?: boolean };
    type IdleDeps = { runAutoContinue: (id: string, ctx: Ctx) => Promise<boolean>; currentOfferAt: (id: string) => string | undefined };
    type Meta = { responseOptions?: string[]; responseOptionsAt?: string };
    let meta: Meta;
    let emitters: Array<(e: unknown) => void>;
    const getSession = routeMocks.sessionManager.getSession as unknown as Mock;
    const fireIdle = (i: number) => emitters[i]({ type: 'session.idle', data: {} });
    const idleCtx = (n: number) => routeMocks.handleSessionIdle.mock.calls[n][1] as Ctx;

    beforeEach(() => {
      meta = { responseOptions: ['Approve', 'Reject'], responseOptionsAt: 'T0' };
      emitters = [];
      routeMocks.getSessionMeta.mockImplementation(() => meta);
      routeMocks.updateSessionMeta.mockImplementation((_id: string, updater: (m: Meta) => void) => { updater(meta); return true; });
      getSession.mockImplementation(() => ({ on: (cb: (e: unknown) => void) => { emitters.push(cb); return () => {}; } }));
    });
    afterEach(() => {
      routeMocks.getSessionMeta.mockImplementation(() => null);
      getSession.mockImplementation(() => null);
    });

    it('a scheduler message keeps the pending offer; its idle carries the offer baseline', async () => {
      const res = await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'scheduler', scheduleSlug: 'track' });
      expect(res.status).toBe(200);
      expect(meta.responseOptions).toEqual(['Approve', 'Reject']);
      fireIdle(0);
      await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
      expect(idleCtx(0)).toEqual({ needsObservation: true, offerBaseline: { at: 'T0' }, humanRooted: false });
      // currentOfferAt reads the live stamp, so a new offer during the turn is visible.
      meta.responseOptionsAt = 'T1';
      const deps = routeMocks.handleSessionIdle.mock.calls[0][2] as IdleDeps;
      expect(deps.currentOfferAt('s1')).toBe('T1');
    });

    it('a user message still clears the pending offer and observes unconditionally', async () => {
      const res = await postJson('/sessions/s1/messages', { prompt: 'hello' });
      expect(res.status).toBe(200);
      expect(meta.responseOptions).toBeUndefined();
      fireIdle(0);
      await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
      expect(idleCtx(0)).toEqual({ needsObservation: true, humanRooted: true });
    });

    it('an applet message keeps today\'s behavior: clears the offer, not observed', async () => {
      await postJson('/sessions/s1/messages', { prompt: 'state', source: 'applet', appletSlug: 'x' });
      expect(meta.responseOptions).toBeUndefined();
      fireIdle(0);
      await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
      expect(idleCtx(0)).toEqual({ needsObservation: false, humanRooted: false });
    });

    it.each([
      ['user', {}, { needsObservation: true, humanRooted: true }],
      ['scheduler', { source: 'scheduler', scheduleSlug: 'track' }, { needsObservation: true, offerBaseline: { at: 'T0' }, humanRooted: false }],
    ])('chained auto-continuations inherit the %s dispatch\'s policy', async (_label, body, expected) => {
      routeMocks.handleSessionIdle.mockImplementation((id: string, ctx: unknown, rawDeps: unknown) => {
        if (routeMocks.handleSessionIdle.mock.calls.length < 3) void (rawDeps as IdleDeps).runAutoContinue(id, ctx as Ctx);
      });
      routeMocks.maybeAutoContinue.mockImplementation(async (id: string, rawDeps: unknown) => {
        await (rawDeps as { dispatch: (id: string, text: string) => Promise<void> }).dispatch(id, 'continue');
        return true;
      });
      await postJson('/sessions/s1/messages', { prompt: 'go', ...body });
      fireIdle(0);
      await vi.waitFor(() => { expect(emitters).toHaveLength(2); });
      fireIdle(1);
      await vi.waitFor(() => { expect(emitters).toHaveLength(3); });
      fireIdle(2);
      await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(3); });
      expect([idleCtx(0), idleCtx(1), idleCtx(2)]).toEqual([expected, expected, expected]);
    });

    describe('comms guard turn root (spec-comms-guard)', () => {
      it.each([
        ['a user message', {}, true],
        ['a wake', { source: 'scheduler', scheduleSlug: 'wake' }, false],
        ['a slug schedule', { source: 'scheduler', scheduleSlug: 'daily' }, false],
        ['an agent message', { source: 'agent', fromSession: 'parent', correlationId: 'corr-1' }, false],
        ['a system message', { source: 'system' }, false],
        ['an applet message', { source: 'applet', appletSlug: 'x' }, false],
      ])('%s sets the turn root to human=%s for the whole dispatch, cleared at teardown', async (_label, body, human) => {
        const { isTurnHumanRooted } = await import('../../src/comms-guard.js');
        const res = await postJson('/sessions/s1/messages', { prompt: 'go', ...body });
        expect(res.status).toBe(200);
        expect(isTurnHumanRooted('s1')).toBe(human);
        fireIdle(0);
        await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
        expect(isTurnHumanRooted('s1')).toBe(false);
      });

      it.each([
        ['user', {}, true],
        ['wake', { source: 'scheduler', scheduleSlug: 'wake' }, false],
      ])('a continuation of a %s turn keeps its root', async (_label, body, human) => {
        const { isTurnHumanRooted } = await import('../../src/comms-guard.js');
        routeMocks.handleSessionIdle.mockImplementation((id: string, ctx: unknown, rawDeps: unknown) => {
          if (routeMocks.handleSessionIdle.mock.calls.length < 2) void (rawDeps as IdleDeps).runAutoContinue(id, ctx as Ctx);
        });
        routeMocks.maybeAutoContinue.mockImplementation(async (id: string, rawDeps: unknown) => {
          await (rawDeps as { dispatch: (id: string, text: string) => Promise<void> }).dispatch(id, 'continue');
          return true;
        });
        await postJson('/sessions/s1/messages', { prompt: 'go', ...body });
        fireIdle(0);
        await vi.waitFor(() => { expect(emitters).toHaveLength(2); });
        expect(isTurnHumanRooted('s1')).toBe(human);
        fireIdle(1);
        await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(2); });
        expect(isTurnHumanRooted('s1')).toBe(false);
      });
    });

    it('a session.error ends the turn with an error outcome; an idle does not (spec-session-wake)', async () => {
      const { onTurnOutcome } = await import('../../src/turn-outcome.js');
      const seen: Array<[string, string]> = [];
      const off = onTurnOutcome((id, outcome) => { seen.push([id, outcome]); });
      try {
        await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'scheduler', scheduleSlug: 'wake' });
        fireIdle(0);
        await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
        expect(seen).toEqual([]);
        await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'scheduler', scheduleSlug: 'wake' });
        emitters[1]({ type: 'session.error', data: { message: 'boom' } });
        await vi.waitFor(() => { expect(seen).toEqual([['s1', 'error']]); });
      } finally { off(); }
    });

    it('a network failure before the model ran retries with a continuation, not an error outcome (spec-transient-retry)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { onTurnOutcome } = await import('../../src/turn-outcome.js');
      const seen: string[] = [];
      const off = onTurnOutcome((_id, outcome) => { seen.push(outcome); });
      try {
        await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'scheduler', scheduleSlug: 'wake' });
        emitters[0]({ type: 'assistant.turn_start', data: {} });
        emitters[0]({ type: 'session.error', data: { message: 'Execution failed: Unable to discover model capabilities. {"kind":"network","message":"Model catalog request timed out"}' } });
        await vi.waitFor(() => {
          expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', expect.objectContaining({
            type: 'session.info', data: { message: expect.stringMatching(/^Network not ready\. Retrying in \d+s \(attempt 1 of 6\)/) },
          }));
        });
        expect(seen).toEqual([]);
        await vi.advanceTimersByTimeAsync(20_000);
        await vi.waitFor(() => { expect(emitters).toHaveLength(2); });
        const sent = (routeMocks.sessionManager.sendStream.mock.calls.at(-1) as unknown[])[1] as string;
        expect(sent).toMatch(/^\[system:retry\] The previous turn failed/);
        // Output arrived, then a failure: not retried, the turn fails.
        emitters[1]({ type: 'assistant.message', data: { content: 'partial' } });
        emitters[1]({ type: 'session.error', data: { message: 'network down' } });
        await vi.waitFor(() => { expect(seen).toEqual(['error']); });
      } finally { off(); vi.useRealTimers(); }
    });

    it('a non-network error is not retried', async () => {
      const { onTurnOutcome } = await import('../../src/turn-outcome.js');
      const seen: string[] = [];
      const off = onTurnOutcome((_id, outcome) => { seen.push(outcome); });
      try {
        await postJson('/sessions/s1/messages', { prompt: 'go' });
        emitters[0]({ type: 'session.error', data: { message: 'Model refused the request' } });
        await vi.waitFor(() => { expect(seen).toEqual(['error']); });
      } finally { off(); }
    });

    it('an auth error before output restores the prompt and flags the client for restart', async () => {
      await postJson('/sessions/s1/messages', { prompt: 'go' });
      emitters[0]({ type: 'session.error', data: { message: 'Execution failed: InvalidArg, No GitHub OAuth token or Copilot HMAC key provided' } });
      await vi.waitFor(() => {
        expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', expect.objectContaining({
          type: 'session.error', data: expect.objectContaining({ restorePrompt: true }),
        }));
      });
      expect(routeMocks.sessionManager.markClientAuthFailed).toHaveBeenCalled();
    });
  });

  describe('wake support (spec-session-wake)', () => {
    it('a steer stamps lastUsedAt, so wakes treat it as human activity', async () => {
      routeMocks.sessionManager.isBusy.mockReturnValue(true);
      const meta: { lastUsedAt?: string; responseOptions?: object } = {};
      routeMocks.updateSessionMeta.mockImplementation((_id: string, updater: (m: typeof meta) => void) => { updater(meta); return true; });
      const res = await postJson('/sessions/s1/messages', { prompt: 'steer now', mode: 'immediate' });
      expect(res.status).toBe(200);
      expect(typeof meta.lastUsedAt).toBe('string');
    });

    it('the idle authority deps emit an ok outcome on real idle', async () => {
      const { onTurnOutcome } = await import('../../src/turn-outcome.js');
      const seen: string[] = [];
      const off = onTurnOutcome((id, outcome) => { seen.push(`${id}:${outcome}`); });
      try {
        routeMocks.handleSessionIdle.mockImplementation((id: string, _ctx: unknown, rawDeps: unknown) => {
          (rawDeps as { onRealIdle: (id: string) => void }).onRealIdle(id);
        });
        handleIdle('s1', { needsObservation: true });
        expect(seen).toEqual(['s1:ok']);
      } finally { off(); }
    });

    it('a pre-session teardown ends the turn with an error outcome', async () => {
      const { onTurnOutcome } = await import('../../src/turn-outcome.js');
      const seen: string[] = [];
      const off = onTurnOutcome((id, outcome, reason) => { seen.push(`${id}:${outcome}:${reason}`); });
      try {
        routeMocks.sessionManager.getSession.mockReturnValueOnce(null);
        await postJson('/sessions/s1/messages', { prompt: 'x' });
        expect(seen).toEqual(['s1:error:no-session']);
      } finally { off(); }
    });
  });
});

describe('notAfter admission deadline (spec-restart-resume)', () => {
  it('400s notAfter on a non-scheduler message or with a bad time', async () => {
    expect((await postJson('/sessions/s1/messages', { prompt: 'hi', notAfter: new Date(Date.now() + 60_000).toISOString() })).status).toBe(400);
    expect((await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'scheduler', scheduleSlug: 'restart', notAfter: 'soon' })).status).toBe(400);
    expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
  });

  it('410s an already-expired message without touching the session', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'scheduler', scheduleSlug: 'restart', notAfter: new Date(Date.now() - 1000).toISOString() });
    expect(res.status).toBe(410);
    expect(routeMocks.sessionManager.resume).not.toHaveBeenCalled();
    expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
  });

  it('dispatches a scheduler message admitted in time', async () => {
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'scheduler', scheduleSlug: 'restart', notAfter: new Date(Date.now() + 60_000).toISOString() });
    expect(res.status).toBe(200);
    expect(routeMocks.sessionManager.startDispatch).toHaveBeenCalled();
  });

  it('does not dispatch when the deadline passes while the session resumes', async () => {
    routeMocks.sessionManager.isActive.mockReturnValueOnce(false);
    routeMocks.sessionManager.resume.mockImplementationOnce(() => new Promise<void>(r => setTimeout(r, 150)));
    const res = await postJson('/sessions/s1/messages', { prompt: 'hi', source: 'scheduler', scheduleSlug: 'restart', notAfter: new Date(Date.now() + 50).toISOString() });
    expect(res.status).toBe(410);
    expect(routeMocks.sessionManager.resume).toHaveBeenCalledOnce();
    expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
  });
});

// spec-runaway-safety A4/A5 at the route: one admission before side effects.
describe('runaway safety admission (spec-runaway-safety)', () => {
  type Meta = { responseOptions?: string[]; responseOptionsAt?: string };
  let meta: Meta;
  let emitters: Array<(e: unknown) => void>;
  const getSession = routeMocks.sessionManager.getSession as unknown as Mock;
  let safety: typeof import('../../src/dispatch-admission.js');

  beforeAll(async () => { safety = await import('../../src/dispatch-admission.js'); });
  beforeEach(() => {
    meta = { responseOptions: ['Approve'], responseOptionsAt: 'T0' };
    emitters = [];
    routeMocks.getSessionMeta.mockImplementation(() => meta);
    routeMocks.updateSessionMeta.mockImplementation((_id: string, updater: (m: Meta) => void) => { updater(meta); return true; });
    getSession.mockImplementation(() => ({ on: (cb: (e: unknown) => void) => { emitters.push(cb); return () => {}; } }));
  });
  afterEach(() => {
    routeMocks.getSessionMeta.mockImplementation(() => null);
    getSession.mockImplementation(() => null);
  });
  const exhaust = (id = 's1') => { for (let i = 0; i < 20; i++) expect(safety.admitDispatch(id, 'auto').ok).toBe(true); };
  let token = '';
  beforeAll(async () => { token = (await import('../../src/human-token.js'))._humanTokenForTests(); });
  /** A send from the Caco chat form: the origin marker plus the page's human UI token. */
  const postHuman = (path: string, body: Record<string, unknown>) => postJson(path, { ...body, origin: 'user' }, { 'X-Caco-Human': token });

  it('refuses an automatic turn over budget with 429 before any side effect (A4)', async () => {
    exhaust();
    const res = await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'system' });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'AUTO_TURN_BUDGET', retryAfterSec: expect.any(Number) });
    expect(res.headers.get('retry-after')).toBe(String(body.retryAfterSec));
    expect(meta.responseOptions).toEqual(['Approve']);
    expect(routeMocks.updateSessionMeta).not.toHaveBeenCalled();
    expect(routeMocks.sessionManager.resetAutoContinue).not.toHaveBeenCalled();
    expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
  });

  it('a missing source alone is automatic; origin user with no source and the UI token is a human turn that resets the window (A4)', async () => {
    expect((await postJson('/sessions/s1/messages', { prompt: 'x' })).status).toBe(200);
    expect(safety.autoTurns1h('s1')).toBe(1);
    exhaust('s2');
    const human = await postHuman('/sessions/s2/messages', { prompt: 'go on' });
    expect(human.status).toBe(200);
    expect(safety.autoTurns1h('s2')).toBe(0);
    // origin is ignored on an automation source
    exhaust('s3');
    expect((await postJson('/sessions/s3/messages', { prompt: 'x', source: 'applet', appletSlug: 'a', origin: 'user' }, { 'X-Caco-Human': token })).status).toBe(429);
  });

  it('a forged origin:user without the UI token is automatic, never refused for the missing token (review 1)', async () => {
    // Under budget: admitted, but counted as automatic.
    expect((await postJson('/sessions/s4/messages', { prompt: 'x', origin: 'user' })).status).toBe(200);
    expect(safety.autoTurns1h('s4')).toBe(1);
    // Over budget: a forged claim does not reset the window.
    exhaust('s5');
    expect((await postJson('/sessions/s5/messages', { prompt: 'x', origin: 'user' })).status).toBe(429);
    expect((await postJson('/sessions/s5/messages', { prompt: 'x', origin: 'user' }, { 'X-Caco-Human': 'forged' })).status).toBe(429);
    expect(safety.autoTurns1h('s5')).toBe(20);
    // Steering too.
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    expect((await postJson('/sessions/s5/messages', { prompt: 'steer', mode: 'immediate', origin: 'user' })).status).toBe(429);
    // The token alone, without the origin marker, is not a human turn either.
    routeMocks.sessionManager.isBusy.mockReturnValue(false);
    expect((await postJson('/sessions/s5/messages', { prompt: 'x' }, { 'X-Caco-Human': token })).status).toBe(429);
    // The page token is accepted.
    expect((await postHuman('/sessions/s5/messages', { prompt: 'x' })).status).toBe(200);
    expect(safety.autoTurns1h('s5')).toBe(0);
  });

  it('a human steer is admitted over budget; an automatic steer is refused (A4)', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    exhaust();
    expect((await postJson('/sessions/s1/messages', { prompt: 'steer', mode: 'immediate' })).status).toBe(429);
    expect(routeMocks.sessionManager.sendStream).not.toHaveBeenCalled();
    expect((await postHuman('/sessions/s1/messages', { prompt: 'steer', mode: 'immediate' })).status).toBe(200);
  });

  it('a failed automatic steer returns its reservation (review 2)', async () => {
    routeMocks.sessionManager.isBusy.mockReturnValue(true);
    routeMocks.sessionManager.sendStream.mockRejectedValueOnce(new Error('stream refused'));
    expect((await postJson('/sessions/s1/messages', { prompt: 'steer', mode: 'immediate' })).status).toBe(500);
    expect(safety.autoTurns1h('s1')).toBe(0);
  });

  it('a wake refused SESSION_IN_USE spends no budget (review 2)', async () => {
    const { SessionInUseError } = await import('../../src/session-in-use.js');
    routeMocks.sessionManager.isActive.mockReturnValue(false);
    routeMocks.sessionManager.resume.mockRejectedValueOnce(new SessionInUseError('other-app'));
    const res = await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'scheduler', scheduleSlug: 'w' });
    expect(res.status).toBe(409);
    expect(safety.autoTurns1h('s1')).toBe(0);
    routeMocks.sessionManager.isActive.mockReturnValue(true);
  });

  it('a human send that fails to resume keeps the budget window, notice and offer (review 2)', async () => {
    exhaust();
    const notices: Array<string | undefined> = [];
    const { setSafetyNoticeDeps } = await import('../../src/safety-notice.js');
    const metaWithNotice: Meta & { safetyNotice?: { layer: 3; message: string; at: string } } = meta;
    metaWithNotice.safetyNotice = { layer: 3, message: 'paused', at: 'T' };
    setSafetyNoticeDeps({
      getMeta: () => metaWithNotice as never,
      updateMeta: (_id, mutate) => { mutate(metaWithNotice as never); notices.push(metaWithNotice.safetyNotice?.message); return true; },
      broadcast: () => {}, announce: () => {}, bump: () => {}, now: () => Date.now(),
    });
    try {
      routeMocks.sessionManager.isActive.mockReturnValue(false);
      routeMocks.sessionManager.resume.mockRejectedValueOnce(new Error('resume broke'));
      const res = await postHuman('/sessions/s1/messages', { prompt: 'go on' });
      expect(res.status).toBe(500);
      expect(safety.autoTurns1h('s1')).toBe(20);
      expect(metaWithNotice.safetyNotice).toMatchObject({ message: 'paused' });
      expect(meta.responseOptions).toEqual(['Approve']);
    } finally {
      setSafetyNoticeDeps(null);
      routeMocks.sessionManager.isActive.mockReturnValue(true);
    }
  });

  it('continuations of a human message count as automatic turns (A4)', async () => {
    routeMocks.handleSessionIdle.mockImplementation((id: string, ctx: unknown, rawDeps: unknown) => {
      if (routeMocks.handleSessionIdle.mock.calls.length < 2) void (rawDeps as { runAutoContinue: (id: string, ctx: unknown) => Promise<boolean> }).runAutoContinue(id, ctx);
    });
    routeMocks.maybeAutoContinue.mockImplementation(async (id: string, rawDeps: unknown) => {
      await (rawDeps as { dispatch: (id: string, text: string) => Promise<void> }).dispatch(id, 'continue');
      return true;
    });
    await postHuman('/sessions/s1/messages', { prompt: 'go' });
    expect(safety.autoTurns1h('s1')).toBe(0);
    emitters[0]({ type: 'session.idle', data: {} });
    await vi.waitFor(() => { expect(emitters).toHaveLength(2); });
    expect(safety.autoTurns1h('s1')).toBe(1);
  });

  it('an in-process retry of a human-rooted turn is admitted as automatic and refused over budget (A4)', async () => {
    const { dispatchMessage, DispatchHttpError } = await import('../../src/routes/session-messages.js');
    exhaust();
    const err = await dispatchMessage('s1', 'retry', { humanRooted: true, transientAttempt: 1 }).catch(e => e);
    expect(err).toBeInstanceOf(DispatchHttpError);
    expect(err).toMatchObject({ status: 429, code: 'AUTO_TURN_BUDGET' });
    expect(routeMocks.sessionManager.startDispatch).not.toHaveBeenCalled();
  });

  it('a latched breaker refuses automatic and human turns with 503 until the user allows human turns (A5)', async () => {
    safety.recordTurnSpend('s9', 'big', 6000);
    expect((await postJson('/sessions/s1/messages', { prompt: 'x', source: 'system' })).status).toBe(503);
    const human = await postHuman('/sessions/s1/messages', { prompt: 'x' });
    expect(human.status).toBe(503);
    expect(await human.json()).toMatchObject({ code: 'COST_BREAKER' });
    expect(meta.responseOptions).toEqual(['Approve']);
    safety.allowHumanTurns();
    // A forged human claim is still automatic, so still refused.
    expect((await postJson('/sessions/s1/messages', { prompt: 'x', origin: 'user' })).status).toBe(503);
    expect((await postHuman('/sessions/s1/messages', { prompt: 'x' })).status).toBe(200);
    expect((await postJson('/sessions/s2/messages', { prompt: 'x', source: 'system' })).status).toBe(503);
  });

  it('a breaker trip during the route resume refuses the send before any side effect (A5, review 2)', async () => {
    routeMocks.sessionManager.isActive.mockReturnValue(false);
    routeMocks.sessionManager.resume.mockImplementation(async () => {
      safety.recordTurnSpend('s9', 'trip', 6000);
      routeMocks.sessionManager.isActive.mockReturnValue(true);
    });
    const res = await postJson('/sessions/s1/messages', { prompt: 'x', source: 'system' });
    expect(res.status).toBe(503);
    expect(routeMocks.sessionManager.sendStream).not.toHaveBeenCalled();
    // A late refusal clears no offer and spends no budget (review 2).
    expect(meta.responseOptions).toEqual(['Approve']);
    expect(safety.autoTurns1h('s1')).toBe(0);
    routeMocks.sessionManager.resume.mockImplementation(async () => {});
    routeMocks.sessionManager.isActive.mockReturnValue(true);
  });

  it('the final check at the SDK handoff refuses a send, with the code on the event, and commits nothing (A5, review 2)', async () => {
    routeMocks.sessionManager.ensureClientHealthy.mockImplementationOnce(async () => {
      safety.recordTurnSpend('s9', 'trip', 6000);
    });
    const res = await postJson('/sessions/s1/messages', { prompt: 'x', source: 'system' });
    expect(res.status).toBe(503);
    expect(routeMocks.sessionManager.sendStream).not.toHaveBeenCalled();
    expect(meta.responseOptions).toEqual(['Approve']);
    expect(safety.autoTurns1h('s1')).toBe(0);
    expect(routeMocks.broadcastEvent).toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'session.error', data: expect.objectContaining({ code: 'COST_BREAKER' }) }));
  });

  it('an admitted send clears the offer at the handoff (review 2)', async () => {
    expect((await postJson('/sessions/s1/messages', { prompt: 'x', source: 'system' })).status).toBe(200);
    expect(meta.responseOptions).toBeUndefined();
    expect(routeMocks.updateSessionMeta.mock.invocationCallOrder[0]).toBeLessThan(routeMocks.sessionManager.sendStream.mock.invocationCallOrder[0]);
  });

  it('live usage feeds the breaker once per turn id; in-flight turns finish after a trip (A5)', async () => {
    expect((await postHuman('/sessions/s1/messages', { prompt: 'x' })).status).toBe(200);
    const usage = { type: 'assistant.usage', id: 'turn-1', data: { model: 'nope', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 } };
    emitters[0](usage);
    emitters[0](usage);
    // Unknown model and no priced models: priced at the fallback rate (500/MTOK input).
    expect(safety.breakerState().hourCredits).toBe(500);
    emitters[0]({ type: 'assistant.usage', id: 'turn-2', data: { inputTokens: 20_000_000 } });
    expect(safety.breakerState().latched).toBe(true);
    emitters[0]({ type: 'assistant.message', data: { content: 'still working' } });
    emitters[0]({ type: 'session.idle', data: {} });
    await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
    expect(routeMocks.sessionManager.cancelSession).not.toHaveBeenCalled();
  });

  it('a dispatch that reaches the SDK but reports no usage counts an estimate (A5)', async () => {
    await postHuman('/sessions/s1/messages', { prompt: 'x' });
    emitters[0]({ type: 'session.idle', data: {} });
    await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
    const { DEFAULT_DISPATCH_ESTIMATE } = await import('../../src/cost-breaker.js');
    expect(safety.breakerState().hourCredits).toBe(DEFAULT_DISPATCH_ESTIMATE);
  });

  it('usage with no token counts and no billing figure is not free: the estimate is charged (review 4)', async () => {
    await postHuman('/sessions/s1/messages', { prompt: 'x' });
    emitters[0]({ type: 'assistant.usage', id: 'empty-1', data: { model: 'nope' } });
    emitters[0]({ type: 'session.idle', data: {} });
    await vi.waitFor(() => { expect(routeMocks.handleSessionIdle).toHaveBeenCalledTimes(1); });
    const { DEFAULT_DISPATCH_ESTIMATE } = await import('../../src/cost-breaker.js');
    expect(safety.breakerState().hourCredits).toBe(DEFAULT_DISPATCH_ESTIMATE);
  });

  it('awaitAcceptance answers 200 only when the SDK accepts, and 502 when the send is rejected (review 6)', async () => {
    expect((await postJson('/sessions/s1/messages', { prompt: 'wake', source: 'system', awaitAcceptance: true })).status).toBe(200);
    routeMocks.sessionManager.sendStream.mockImplementationOnce(() => Promise.reject(new Error('model refused')));
    const rejected = await postJson('/sessions/s2/messages', { prompt: 'wake', source: 'system', awaitAcceptance: true });
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toMatchObject({ code: 'SEND_REJECTED' });
    // Without the flag the route keeps answering at handoff (fire-and-forget send).
    routeMocks.sessionManager.sendStream.mockImplementationOnce(() => Promise.reject(new Error('model refused')));
    expect((await postJson('/sessions/s3/messages', { prompt: 'wake', source: 'system' })).status).toBe(200);
  });
});
