/**
 * Frame side of the portal protocol (spec-portal-notifications A6, A7).
 */
import { describe, it, expect, vi } from 'vitest';
import { initPortalFrame, type PortalFrameWindow } from '../../public/ts/portal-frame.js';

function setup(over: { top?: boolean } = {}) {
  const posted: Array<{ msg: { type: string; sessionId?: unknown }; origin: string }> = [];
  const parent = { postMessage: (msg: { type: string }, origin: string) => posted.push({ msg, origin }) };
  let handler: ((e: MessageEvent) => void) | null = null;
  const win: PortalFrameWindow = {
    parent,
    location: { origin: 'http://hub' },
    addEventListener: (_t, fn) => { handler = fn; },
  };
  if (over.top) win.parent = win;
  let changed: ((p: string | null, n: string | null) => void) | null = null;
  const deps = {
    win,
    allowed: ['https://portal.example', 'http://hub'],
    navigate: vi.fn(),
    setFrameActive: vi.fn(),
    activeSessionId: () => 'open-1',
    onActiveSessionChange: (fn: (p: string | null, n: string | null) => void) => { changed = fn; },
  };
  const frame = initPortalFrame(deps);
  const send = (data: unknown, source: unknown = parent) => handler!({ data, source } as MessageEvent);
  return { frame, deps, posted, send, change: (n: string | null) => changed!(null, n) };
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
});
