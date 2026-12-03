// @vitest-environment jsdom
/**
 * spec-runaway-safety A6 (review 8): the keyed per-session safety notice,
 * separate from transcript errors, set and cleared live and by the resume
 * payload, and following the session on screen.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const app = vi.hoisted(() => ({ active: null as string | null, listeners: [] as Array<() => void> }));
vi.mock('../../public/ts/app-state.js', () => ({
  getActiveSessionId: () => app.active,
  onActiveSessionChange: (fn: () => void) => { app.listeners.push(fn); return () => { app.listeners = app.listeners.filter(f => f !== fn); }; },
}));

import { setSessionSafetyNotice, initSafetyNoticeUi, _resetSafetyNoticeUi } from '../../public/ts/safety-notice-ui.js';

const notice = () => document.getElementById('safetyNotice');
const switchTo = (id: string | null) => { app.active = id; for (const fn of app.listeners) fn(); };

beforeEach(() => {
  _resetSafetyNoticeUi();
  app.active = null;
  app.listeners = [];
  document.body.innerHTML = '<div id="chat"></div><form id="chattingForm"></form>';
  initSafetyNoticeUi();
});

describe('safety notice element', () => {
  it('is its own element outside the transcript, set and cleared for the session on screen', () => {
    switchTo('s1');
    setSessionSafetyNotice('s1', { message: 'Automatic turns paused' });
    expect(notice()!.hidden).toBe(false);
    expect(notice()!.textContent).toBe('Automatic turns paused');
    expect(document.getElementById('chat')!.contains(notice())).toBe(false);
    // A history reload clears the transcript; the notice stays.
    document.getElementById('chat')!.innerHTML = '';
    expect(notice()!.hidden).toBe(false);
    setSessionSafetyNotice('s1', null);
    expect(notice()!.hidden).toBe(true);
  });

  it('is keyed per session: switching shows the notice of the session on screen', () => {
    switchTo('s1');
    setSessionSafetyNotice('s2', { message: 'Cost breaker tripped' });
    expect(notice()?.hidden ?? true).toBe(true);
    switchTo('s2');
    expect(notice()!.textContent).toBe('Cost breaker tripped');
    switchTo('s1');
    expect(notice()!.hidden).toBe(true);
    switchTo(null);
    expect(notice()!.hidden).toBe(true);
  });
});
