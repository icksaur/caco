/**
 * spec-session-in-use A2/A3: POST /messages refusal, take-over token, automation,
 * and dispatchMessage cold recovery.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { ResumeConfig } from '../../src/types.js';

const m = vi.hoisted(() => {
  const state = { active: false };
  const sessionManager = {
    getSessionCwd: vi.fn(() => '/tmp/caco-test-cwd'),
    isBusy: vi.fn(() => false),
    isActive: vi.fn(() => state.active),
    resume: vi.fn(async (_id: string, _cfg: unknown): Promise<unknown> => { state.active = true; return {}; }),
    resetAutoContinue: vi.fn(),
    recordAgentCall: vi.fn(),
    checkAgentCall: vi.fn(() => ({ allowed: true })),
    ensureClientHealthy: vi.fn(async () => {}),
    getSession: vi.fn(() => null),
    startDispatch: vi.fn(),
    endDispatch: vi.fn(),
    getDispatchLineage: vi.fn(() => ({ depth: 1, peerOrigin: false })),
    getModels: vi.fn((): unknown[] => []),
    clearPendingTools: vi.fn(),
    hasPendingAutoContinue: vi.fn(() => false),
    nextDeferredToolsReminder: vi.fn(() => ({ text: '', commit: vi.fn() })),
  };
  return { state, sessionManager, broadcastEvent: vi.fn(), broadcastGlobalEvent: vi.fn() };
});

vi.mock('../../src/session-manager.js', () => ({ sessionManager: m.sessionManager, setAutoContinuePrefProvider: vi.fn() }));
vi.mock('../../src/session-state.js', () => ({ sessionState: { preferences: {}, getSessionConfig: vi.fn(() => ({ toolFactory: () => [] })) } }));
vi.mock('../../src/routes/websocket.js', () => ({ broadcastEvent: m.broadcastEvent, broadcastGlobalEvent: m.broadcastGlobalEvent }));
vi.mock('../../src/storage.js', () => ({ getSessionMeta: vi.fn(() => null), updateSessionMeta: vi.fn(() => true) }));
vi.mock('../../src/unobserved-tracker.js', () => ({ unobservedTracker: { markIdle: vi.fn() } }));
vi.mock('../../src/config.js', () => ({ DISPATCH_TIMEOUT_MS: 1000, AGENT_MAX_DEPTH: 3 }));
vi.mock('../../src/dispatch-watchdog.js', () => ({ createWatchdog: vi.fn(() => ({ cancel: vi.fn(), reset: vi.fn(), notifyEvent: vi.fn() })) }));
vi.mock('../../src/dispatch-state.js', () => ({ dispatchState: { signalIdle: vi.fn(), notifyActivity: vi.fn() } }));
vi.mock('../../src/session-throughput.js', () => ({ resetRequest: vi.fn(), snapshot: vi.fn(() => ({})), markRequestComplete: vi.fn(() => null) }));
vi.mock('../../src/usage-metrics.js', () => ({ buildUsageRecord: vi.fn(() => ({})), emitUsageRecord: vi.fn(), resolveUsageRates: vi.fn(() => ({ rates: null })) }));
vi.mock('../../src/model-billing.js', () => ({ modelCostSummary: vi.fn(() => ({})) }));
vi.mock('../../src/herd-runtime.js', () => ({ onSessionIdle: vi.fn() }));
vi.mock('../../src/session-history.js', () => ({ getLastAssistantMessage: vi.fn(async () => '') }));

const { SessionInUseError, clearTakeoverTokens, consumeTakeoverToken } = await import('../../src/session-in-use.js');

let server: Server;
let base: string;
let dispatchMessage: typeof import('../../src/routes/session-messages.js').dispatchMessage;

beforeAll(async () => {
  const mod = await import('../../src/routes/session-messages.js');
  dispatchMessage = mod.dispatchMessage;
  const app = express();
  app.use(express.json());
  app.use('/api', mod.router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(() => { server?.close(); });

beforeEach(() => {
  vi.clearAllMocks();
  clearTakeoverTokens();
  m.state.active = false;
});

const post = (id: string, body: unknown) => fetch(`${base}/sessions/${id}/messages`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** Resume behaves like a held session: admitted only when a presented token is accepted. */
function heldResume() {
  m.sessionManager.resume.mockImplementation(async (_id: string, cfg: unknown) => {
    const c = cfg as ResumeConfig;
    if (c.intent === 'send' && consumeTakeoverToken(_id, c.takeover)) { m.state.active = true; return {}; }
    throw new SessionInUseError('vscode-agent-host');
  });
}

describe('POST /messages on a session open in another app', () => {
  it('a human send gets 409 SESSION_IN_USE with a take-over token and sends nothing', async () => {
    heldResume();
    const res = await post('s1', { prompt: 'hello' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'SESSION_IN_USE', client: 'vscode-agent-host' });
    expect(body.error).toBe('This session is open in another app (VS Code). Caco did not send your message. Close it there, or send again to take it over in Caco.');
    expect(typeof body.takeoverToken).toBe('string');
    expect(m.sessionManager.resume).toHaveBeenCalledWith('s1', expect.objectContaining({ intent: 'send' }));
    expect(m.sessionManager.startDispatch).not.toHaveBeenCalled();
  });

  it('a send with that token proceeds and consumes it; reusing it is checked normally', async () => {
    heldResume();
    const { takeoverToken } = await (await post('s1', { prompt: 'hello' })).json();

    const ok = await post('s1', { prompt: 'hello', takeover: takeoverToken });
    expect(ok.status).toBe(200);
    expect(m.sessionManager.startDispatch).toHaveBeenCalled();

    m.state.active = false;
    const reused = await post('s1', { prompt: 'again', takeover: takeoverToken });
    expect(reused.status).toBe(409);
  });

  it("another session's token is checked normally", async () => {
    heldResume();
    const { takeoverToken } = await (await post('s1', { prompt: 'hello' })).json();
    const res = await post('s2', { prompt: 'hello', takeover: takeoverToken });
    expect(res.status).toBe(409);
  });

  it('automation gets 409 with no token and never presents one', async () => {
    heldResume();
    for (const body of [
      { prompt: 'wake', source: 'scheduler', scheduleSlug: 'wake' },
      { prompt: 'herd', source: 'system', takeover: 'forged' },
      { prompt: 'x', source: 'applet', appletSlug: 'a' },
    ]) {
      const res = await post('s1', body);
      expect(res.status).toBe(409);
      const json = await res.json();
      expect(json.code).toBe('SESSION_IN_USE');
      expect(json).not.toHaveProperty('takeoverToken');
    }
    for (const call of m.sessionManager.resume.mock.calls) {
      expect(call[1]).toMatchObject({ intent: 'automation' });
      expect((call[1] as ResumeConfig).takeover).toBeUndefined();
    }
  });

  it('an already-active session is never checked', async () => {
    m.state.active = true;
    const res = await post('s1', { prompt: 'hello' });
    expect(res.status).toBe(200);
    expect(m.sessionManager.resume).not.toHaveBeenCalled();
  });
});

describe('dispatchMessage cold recovery', () => {
  it('re-checks as automation and reports SESSION_IN_USE with restorePrompt', async () => {
    heldResume();
    const onEvent = vi.fn();

    await expect(dispatchMessage('s1', 'hi', { humanRooted: true }, { onEvent })).rejects.toBeInstanceOf(SessionInUseError);

    expect(m.sessionManager.resume).toHaveBeenCalledWith('s1', expect.objectContaining({ intent: 'automation' }));
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      data: expect.objectContaining({ restorePrompt: true, code: 'SESSION_IN_USE' }),
    }));
  });

  it('a route send whose dispatch hits the refusal still answers 409', async () => {
    let calls = 0;
    m.sessionManager.resume.mockImplementation(async () => {
      calls++;
      if (calls === 1) return {};
      throw new SessionInUseError();
    });
    const res = await post('s1', { prompt: 'hello' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('SESSION_IN_USE');
    expect(body.error).toMatch(/open in another app\. Caco did not send/);
  });
});
