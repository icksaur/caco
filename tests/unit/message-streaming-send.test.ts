/**
 * Tests for streamResponse() send transactions (P3-3b) in message-streaming.ts.
 *
 * Verifies the dispatch binds to a target session captured at send time, so a
 * mid-flight navigation cannot misroute the view switch or the failure
 * recovery.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ activeId: null as string | null }));

const chatView = vi.hoisted(() => ({
  savePrompt: vi.fn(),
  setFormEnabled: vi.fn(),
  onNewSessionCreated: vi.fn(),
  restoreFailedPrompt: vi.fn(),
  restoreNewChatPrompt: vi.fn(),
  restoreInUsePrompt: vi.fn(),
}));
const renderEvent = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
const sessionTracker = vi.hoisted(() => ({ setBusy: vi.fn(), onChange: vi.fn(() => () => {}), isBusy: vi.fn(() => false) }));
const fetchWithTimeout = vi.hoisted(() => vi.fn());

vi.mock('../../public/ts/debug.js', () => ({ debug: vi.fn() }));
vi.mock('../../public/ts/chat-scroll.js', () => ({ followLatest: vi.fn(), pinToLatest: vi.fn() }));
vi.mock('../../public/ts/app-state.js', () => ({
  getActiveSessionId: vi.fn(() => state.activeId),
  isLoadingHistory: vi.fn(() => false),
  getSelectedModel: vi.fn(() => 'm'),
  notifyMessageSent: vi.fn(),
  onSessionArchived: vi.fn(() => () => {}),
}));
vi.mock('../../public/ts/view-controller.js', () => ({ isViewState: vi.fn(() => false) }));
const wsHandlers = vi.hoisted(() => [] as Array<(e: unknown) => void>);
vi.mock('../../public/ts/websocket.js', () => ({ onEvent: vi.fn((h: (e: unknown) => void) => { wsHandlers.push(h); return () => {}; }), onReconnect: vi.fn(() => () => {}) }));
vi.mock('../../public/ts/toast.js', () => ({ showToast }));
vi.mock('../../public/ts/applet-runtime.js', () => ({
  getAndClearPendingAppletState: vi.fn(() => null),
  getNavigationContext: vi.fn(() => null),
}));
vi.mock('../../public/ts/terminal-events.js', () => ({ isTerminalEvent: vi.fn(() => false) }));
vi.mock('../../public/ts/dom-regions.js', () => ({
  hasInserter: vi.fn(() => false),
  ChatRegion: class { setupClickHandler() {} renderEvent = renderEvent; },
  regions: { chat: { clear: vi.fn() } },
  CONTENT_EVENTS: new Set<string>(),
}));
vi.mock('../../public/ts/session-observed.js', () => ({ markSessionObserved: vi.fn() }));
vi.mock('../../public/ts/session-state-tracker.js', () => ({ sessionTracker }));
vi.mock('../../public/ts/adhoc-bar.js', () => ({ adHocBar: { activateSession: vi.fn() } }));
vi.mock('../../public/ts/fetch-timeout.js', () => ({ fetchWithTimeout }));
vi.mock('../../public/ts/chat-view-controller.js', () => ({ chatView }));
vi.mock('../../public/ts/form-state-store.js', () => ({ formStateStore: { set: vi.fn() } }));
const safetyUi = vi.hoisted(() => ({ setSessionSafetyNotice: vi.fn() }));
vi.mock('../../public/ts/safety-notice-ui.js', () => safetyUi);
vi.mock('../../public/ts/human-token.js', () => ({ humanHeaders: () => ({ 'X-Caco-Human': 'page-token' }) }));

import { streamResponse, initMessageStreaming, flushInChatNotice } from '../../public/ts/message-streaming.js';

const okJson = (body: unknown) => ({ ok: true, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
const errJson = (status: number, body: unknown) => ({ ok: false, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  state.activeId = null;
});

describe('streamResponse new-chat supersession (P3-3b)', () => {
  it('still POSTs to the created session but does NOT switch the view when the user navigated away', async () => {
    fetchWithTimeout.mockImplementation((url: string) => {
      if (url === '/api/sessions') {
        // Simulate the user clicking another session during create.
        return Promise.resolve({ ok: true, json: async () => { state.activeId = 'other'; return { sessionId: 'new1', cwd: '/x' }; } } as unknown as Response);
      }
      return Promise.resolve(okJson({}));
    });

    await streamResponse('hello', 'm', '', true);

    expect(fetchWithTimeout).toHaveBeenCalledWith('/api/sessions/new1/messages', expect.anything(), expect.anything());
    expect(chatView.savePrompt).toHaveBeenCalledWith('hello', 'new1');
    expect(sessionTracker.setBusy).toHaveBeenCalledWith('new1', true);
    expect(chatView.onNewSessionCreated).not.toHaveBeenCalled();
  });

  it('switches the view normally when the user stayed on the new-chat surface', async () => {
    fetchWithTimeout.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/sessions' ? okJson({ sessionId: 'new1', cwd: '/x' }) : okJson({})));

    await streamResponse('hi', 'm', '', true);

    expect(chatView.onNewSessionCreated).toHaveBeenCalledWith('new1', '/x');
  });
});

describe('streamResponse failure recovery (P3-3b)', () => {
  it('restores the prompt/busy to the dispatch target, not the now-active session', async () => {
    fetchWithTimeout.mockImplementation((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({ ok: true, json: async () => { state.activeId = 'other'; return { sessionId: 'new1', cwd: '/x' }; } } as unknown as Response);
      }
      return Promise.resolve(errJson(500, { error: 'boom' }));
    });

    await streamResponse('hello', 'm', '', true);

    expect(sessionTracker.setBusy).toHaveBeenCalledWith('new1', false);
    expect(chatView.restoreFailedPrompt).toHaveBeenCalledWith('new1');
    expect(chatView.restoreFailedPrompt).not.toHaveBeenCalledWith('other');
  });

  it('restores the new-chat prompt when create fails before a session exists', async () => {
    fetchWithTimeout.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/sessions' ? errJson(500, { error: 'nope' }) : okJson({})));

    await streamResponse('lost text', 'm', '', true);

    expect(chatView.restoreNewChatPrompt).toHaveBeenCalledWith('lost text');
    expect(chatView.restoreFailedPrompt).not.toHaveBeenCalled();
    expect(sessionTracker.setBusy).not.toHaveBeenCalled();
  });

  it('existing-session send failure restores to that session', async () => {
    state.activeId = 'sessX';
    fetchWithTimeout.mockResolvedValue(errJson(500, { error: 'bad' }));

    await streamResponse('msg', 'm', '', false);

    expect(sessionTracker.setBusy).toHaveBeenCalledWith('sessX', false);
    expect(chatView.restoreFailedPrompt).toHaveBeenCalledWith('sessX');
  });
});

// spec-session-in-use A4: a SESSION_IN_USE refusal is said in the chat.
describe('streamResponse SESSION_IN_USE refusal', () => {
  const inUse = (token?: string) => errJson(409, {
    error: 'This session is open in another app (VS Code). Caco did not send your message.',
    code: 'SESSION_IN_USE', client: 'vscode-agent-host', ...(token && { takeoverToken: token }),
  });

  beforeEach(() => { initMessageStreaming(); });

  it('renders the in-chat session.error block, restores the raw prompt, clears busy and re-enables the form, no toast', async () => {
    state.activeId = 'held';
    fetchWithTimeout.mockResolvedValueOnce(inUse('tok-1'));

    await streamResponse('fix it', 'm', '', false, undefined, '  fix it\n\n');

    expect(renderEvent).toHaveBeenCalledWith({ type: 'session.error', data: { message: expect.stringContaining('open in another app (VS Code)') } });
    expect(chatView.restoreInUsePrompt).toHaveBeenCalledWith('held', '  fix it\n\n', 'fix it');
    expect(chatView.restoreFailedPrompt).not.toHaveBeenCalled();
    expect(sessionTracker.setBusy).toHaveBeenCalledWith('held', false);
    expect(chatView.setFormEnabled).toHaveBeenCalledWith(true);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('stores the token for the next send to that session only, then drops it', async () => {
    state.activeId = 'held';
    fetchWithTimeout.mockResolvedValueOnce(inUse('tok-2'));
    await streamResponse('a', 'm', '', false, undefined, 'a');

    fetchWithTimeout.mockResolvedValueOnce(okJson({}));
    await streamResponse('a', 'm', '', false, undefined, 'a');
    const second = JSON.parse(fetchWithTimeout.mock.calls[1][1].body);
    expect(second.takeover).toBe('tok-2');

    fetchWithTimeout.mockResolvedValueOnce(okJson({}));
    await streamResponse('b', 'm', '', false, undefined, 'b');
    const third = JSON.parse(fetchWithTimeout.mock.calls[2][1].body);
    expect(third).not.toHaveProperty('takeover');
  });

  it('queues the notice for a session not on screen and renders it when shown', async () => {
    state.activeId = 'held';
    fetchWithTimeout.mockResolvedValueOnce({
      ok: false, status: 409,
      json: async () => { state.activeId = 'other'; return { error: 'open elsewhere', code: 'SESSION_IN_USE', takeoverToken: 't' }; },
    } as unknown as Response);

    await streamResponse('x', 'm', '', false, undefined, 'x');
    expect(renderEvent).not.toHaveBeenCalled();
    expect(chatView.restoreInUsePrompt).toHaveBeenCalledWith('held', 'x', 'x');
    expect(chatView.setFormEnabled).not.toHaveBeenCalled();

    state.activeId = 'held';
    flushInChatNotice('held');
    expect(renderEvent).toHaveBeenCalledWith({ type: 'session.error', data: { message: 'open elsewhere' } });
    renderEvent.mockClear();
    flushInChatNotice('held');
    expect(renderEvent).not.toHaveBeenCalled();
  });
});

// spec-runaway-safety A6: a safety refusal of a human send is said in the chat and restores the prompt.
describe('streamResponse safety refusals (spec-runaway-safety)', () => {
  beforeEach(() => { initMessageStreaming(); });

  it.each([
    [503, 'COST_BREAKER', 'Cost breaker tripped: Caco spent more than its limit.'],
    [429, 'AUTO_TURN_BUDGET', 'Automatic turns paused.'],
  ])('a %s %s renders the in-chat block and restores the raw prompt, no toast', async (status, code, error) => {
    state.activeId = 'held';
    fetchWithTimeout.mockResolvedValueOnce(errJson(status, { error, code }));
    await streamResponse('do it', 'm', '', false, undefined, ' do it\n');
    expect(JSON.parse(fetchWithTimeout.mock.calls[0][1].body)).toMatchObject({ prompt: 'do it', origin: 'user' });
    // The page's human UI token rides with every chat-form send (review 1).
    expect(fetchWithTimeout.mock.calls[0][1].headers).toMatchObject({ 'X-Caco-Human': 'page-token' });
    expect(renderEvent).toHaveBeenCalledWith({ type: 'session.error', data: { message: error } });
    expect(chatView.restoreInUsePrompt).toHaveBeenCalledWith('held', ' do it\n', 'do it');
    expect(sessionTracker.setBusy).toHaveBeenCalledWith('held', false);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a live caco.safety event sets the keyed notice of the session on screen, and cleared:true removes it (review 8)', async () => {
    const handler = wsHandlers[0];
    state.activeId = 'held';
    handler({ type: 'caco.safety', data: { layer: 3, message: 'Automatic turns paused', at: 'x' } });
    expect(safetyUi.setSessionSafetyNotice).toHaveBeenLastCalledWith('held', { message: 'Automatic turns paused', at: 'x', layer: 3 });
    handler({ type: 'caco.safety', data: { cleared: true } });
    expect(safetyUi.setSessionSafetyNotice).toHaveBeenLastCalledWith('held', null);
    // Not a transcript error: nothing is rendered into the chat.
    expect(renderEvent).not.toHaveBeenCalled();
  });

  it('applies the live notice even while history is loading', async () => {
    const appState = await import('../../public/ts/app-state.js');
    vi.mocked(appState.isLoadingHistory).mockReturnValue(true);
    try {
      state.activeId = 'held';
      wsHandlers[0]({ type: 'caco.safety', data: { layer: 4, message: 'Cost breaker tripped', at: 'y' } });
      expect(safetyUi.setSessionSafetyNotice).toHaveBeenLastCalledWith('held', { message: 'Cost breaker tripped', at: 'y', layer: 4 });
    } finally {
      vi.mocked(appState.isLoadingHistory).mockReturnValue(false);
    }
  });

  it('a steer carries the human UI token', async () => {
    const { dispatchSteer } = await import('../../public/ts/message-streaming.js');
    const f = vi.fn().mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', f);
    try {
      await dispatchSteer('s1', 'now');
      expect(f.mock.calls[0][1].headers).toMatchObject({ 'X-Caco-Human': 'page-token' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
