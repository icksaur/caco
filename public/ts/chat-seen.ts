/**
 * Is the chat actually being seen? (docs/spec-portal-notifications.md)
 *
 * One predicate, `isChatOnScreen`, decides both observation (the dot) and
 * notification suppression: the session is the active one, its chat panel is
 * rendered (not display:none, not the new-chat view, not covered by the session
 * picker or an expanded applet), and the page is attended. Top level that means
 * visible and focused; inside the portal it means the portal marked this frame
 * active (the portal folds in its own visibility and focus) and this document
 * is visible. An idle or history load that lands unseen is held and observed
 * when the chat is next on screen with the same session still open.
 */
import { getActiveSessionId, onActiveSessionChange } from './app-state.js';
import { markSessionObserved } from './session-observed.js';

let frameActive = true;
let deferred: string | null = null;
let listening = false;
let lastShown: string | null | undefined;
const shownListeners = new Set<(sessionId: string | null) => void>();
const WATCHED = new Set(['chatPanel', 'chat', 'sessionView', 'appletPanel']);

function isEmbedded(): boolean {
  try { return window.top !== window; } catch { return true; }
}

function isHidden(el: Element | null): boolean {
  if (!el) return false;
  if (el.classList.contains('hidden')) return true;
  return getComputedStyle(el).display === 'none';
}

/** The transcript is laid out, not hidden by the layout or covered by a panel. */
export function isChatRendered(): boolean {
  if (typeof document === 'undefined') return false;
  if (isHidden(document.getElementById('chatPanel')) || isHidden(document.getElementById('chat'))) return false;
  const applet = document.getElementById('appletPanel');
  return !(applet && applet.classList.contains('expanded') && !applet.classList.contains('hidden'));
}

/** The session whose chat this page's layout shows, regardless of attention. */
export function shownSessionId(): string | null {
  const id = getActiveSessionId();
  return id && isChatRendered() ? id : null;
}

/** This session's (default: the active session's) chat is actually on screen. */
export function isChatOnScreen(sessionId?: string | null): boolean {
  if (typeof document === 'undefined') return false;
  const shown = shownSessionId();
  if (!shown || (sessionId !== undefined && sessionId !== null && sessionId !== shown)) return false;
  if (document.visibilityState !== 'visible') return false;
  return isEmbedded() ? frameActive : document.hasFocus();
}

export function isChatSeen(): boolean {
  return isChatOnScreen();
}

function flushDeferred(): void {
  if (!deferred || !isChatOnScreen()) return;
  const id = deferred;
  deferred = null;
  if (getActiveSessionId() === id) void markSessionObserved(id);
}

function recheck(): void {
  flushDeferred();
  const shown = shownSessionId();
  if (shown === lastShown) return;
  lastShown = shown;
  for (const fn of shownListeners) {
    try { fn(shown); } catch { /* one listener must not starve the rest */ }
  }
}

function listen(): void {
  if (listening || typeof document === 'undefined') return;
  listening = true;
  lastShown = shownSessionId();
  document.addEventListener('visibilitychange', recheck);
  window.addEventListener('focus', recheck);
  window.addEventListener('resize', recheck);
  onActiveSessionChange(() => recheck());
  if (typeof MutationObserver !== 'undefined') {
    // The picker, applet and view state show or hide the chat by class or style.
    new MutationObserver(records => {
      if (records.some(r => WATCHED.has((r.target as Element).id))) recheck();
    }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
}

/** The portal reports whether this frame is the one on screen and attended. */
export function setFrameActive(active: boolean): void {
  frameActive = active;
  recheck();
}

/** Called with the shown session (or null) whenever it changes. */
export function onShownSessionChange(fn: (sessionId: string | null) => void): void {
  listen();
  shownListeners.add(fn);
}

/** Mark the session observed now if its chat is on screen, otherwise when it next is. */
export function observeWhenSeen(sessionId: string): void {
  listen();
  if (isChatOnScreen(sessionId)) {
    deferred = null;
    void markSessionObserved(sessionId);
    return;
  }
  deferred = sessionId;
}

/** Test seam. */
export function _resetChatSeenForTest(): void {
  frameActive = true;
  deferred = null;
  lastShown = undefined;
  shownListeners.clear();
}
