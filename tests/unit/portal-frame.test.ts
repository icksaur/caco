/**
 * Frame side of the portal protocol (spec-portal-notifications A6, A7).
 */
import { describe, it, expect, vi } from 'vitest';
import { initPortalFrame, type PortalFrameWindow } from '../../public/ts/portal-frame.js';

function setup(over: { top?: boolean } = {}) {
  const posted: Array<{ msg: { type: string; sessionId?: unknown }; origin: string }> = [];
  const parent = { postMessage: (msg: { type: string }, origin: string) => posted.push({ msg, origin }) };
  const handlers: Record<string, (e: MessageEvent) => void> = {};
  const win: PortalFrameWindow = {
    parent,
    location: { origin: 'http://hub' },
    addEventListener: (t: string, fn: (e: MessageEvent) => void) => { handlers[t] = fn; },
  };
  if (over.top) win.parent = win;
  let changed: ((n: string | null) => void) | null = null;
  const deps = {
    win,
    allowed: ['https://portal.example', 'http://hub'],
    navigate: vi.fn(),
    setFrameActive: vi.fn(),
    shownSessionId: () => 'open-1',
    onShownSessionChange: (fn: (n: string | null) => void) => { changed = fn; },
  };
  const frame = initPortalFrame(deps);
  const send = (data: unknown, source: unknown = parent, origin = 'http://hub') => handlers.message!({ data, source, origin } as MessageEvent);
  return { frame, deps, posted, send, change: (n: string | null) => changed!(n), handlers };
}

describe('initPortalFrame', () => {
  it('does nothing in a top window', () => {
    expect(setup({ top: true }).frame).toBeNull();
  });

  it('reports its open session and readiness only to allowed origins', () => {
    const { posted } = setup();
    expect(new Set(posted.map(p => p.origin))).toEqual(new Set(['http://hub', 'https://portal.example']));
    expect(posted.filter(p => p.origin === 'http://hub').map(p => p.msg)).toEqual([
      { type: 'caco:frameSession', sessionId: 'open-1' },
      { type: 'caco:frameReady' },
    ]);
  });

  it('acks and performs a navigation from the parent, and marks the restore superseded', () => {
    const { frame, deps, posted, send } = setup();
    expect(frame!.navigated()).toBe(false);
    send({ type: 'caco:navigateSession', sessionId: 's9' });
    expect(deps.navigate).toHaveBeenCalledWith('s9');
    expect(posted.some(p => p.msg.type === 'caco:navigated' && p.msg.sessionId === 's9')).toBe(true);
    expect(frame!.navigated()).toBe(true);
  });

  it('ignores other senders and malformed ids', () => {
    const { deps, send } = setup();
    send({ type: 'caco:navigateSession', sessionId: 's9' }, {});
    send({ type: 'caco:navigateSession', sessionId: '../x' });
    send({ type: 'caco:frameActive', active: false }, {});
    expect(deps.navigate).not.toHaveBeenCalled();
    expect(deps.setFrameActive).not.toHaveBeenCalled();
  });

  it('relays frame activity and session changes', () => {
    const { deps, posted, send, change } = setup();
    send({ type: 'caco:frameActive', active: false });
    send({ type: 'caco:frameActive', active: true });
    expect(deps.setFrameActive.mock.calls).toEqual([[false], [true]]);
    change('s2');
    expect(posted.some(p => p.msg.type === 'caco:frameSession' && p.msg.sessionId === 's2')).toBe(true);
  });

  it('rejects the parent window speaking from an origin that may not embed it', () => {
    const { deps, posted, send } = setup();
    const before = posted.length;
    send({ type: 'caco:navigateSession', sessionId: 's9' }, undefined, 'https://evil.example');
    send({ type: 'caco:frameActive', active: false }, undefined, 'https://evil.example');
    send({ type: 'caco:frameProbe' }, undefined, 'null');
    expect(deps.navigate).not.toHaveBeenCalled();
    expect(deps.setFrameActive).not.toHaveBeenCalled();
    expect(posted.length).toBe(before);
    send({ type: 'caco:navigateSession', sessionId: 's9' }, undefined, 'https://portal.example');
    expect(deps.navigate).toHaveBeenCalledWith('s9');
  });

  it('answers a probe with its shown session and readiness, and reports unload', () => {
    const { posted, send, handlers } = setup();
    posted.length = 0;
    send({ type: 'caco:frameProbe' });
    expect(posted.filter(p => p.origin === 'http://hub').map(p => p.msg)).toEqual([
      { type: 'caco:frameSession', sessionId: 'open-1' },
      { type: 'caco:frameReady' },
    ]);
    posted.length = 0;
    (handlers.pagehide as unknown as () => void)();
    expect(posted.filter(p => p.origin === 'http://hub').map(p => p.msg)).toEqual([{ type: 'caco:frameUnload' }]);
  });
});
