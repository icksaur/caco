/**
 * Is the chat actually being seen? (docs/spec-portal-notifications.md)
 *
 * An idle marks its session observed only when the user can see it: the page is
 * visible and focused and, inside the portal, this frame is the active one. An
 * idle that lands unseen is held and observed when the chat is next seen with
 * the same session still open, so a hidden tab no longer clears the dot.
 */
import { getActiveSessionId } from './app-state.js';
import { markSessionObserved } from './session-observed.js';

let frameActive = true;
let deferred: string | null = null;
let listening = false;

export function isChatSeen(): boolean {
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return false;
  return window.top === window || frameActive;
}

function flushDeferred(): void {
  if (!deferred || !isChatSeen()) return;
  const id = deferred;
  deferred = null;
  if (getActiveSessionId() === id) void markSessionObserved(id);
}

function listen(): void {
  if (listening) return;
  listening = true;
  document.addEventListener('visibilitychange', flushDeferred);
  window.addEventListener('focus', flushDeferred);
}

/** The portal reports whether this frame is the one on screen. */
export function setFrameActive(active: boolean): void {
  frameActive = active;
  flushDeferred();
}

/** Mark the session observed now if seen, otherwise when it next is. */
export function observeWhenSeen(sessionId: string): void {
  listen();
  if (isChatSeen()) {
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
}
