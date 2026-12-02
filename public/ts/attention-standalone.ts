/**
 * Standalone index.html as a notification owner (docs/spec-portal-notifications.md):
 * its own /api/pager long poll feeds the notifier, and the enable control lives
 * in the session panel. Inside a frame this does nothing.
 */
import { withBase } from './base-path.js';
import { sessionClick } from './router.js';
import { isChatOnScreen } from './chat-seen.js';
import { createAttentionOwner, mountEnableControl, pollPagerFeed, type OwnerWindow } from './attention-owner.js';

export function initStandaloneAttention(): void {
  const win = window as unknown as OwnerWindow;
  const owner = createAttentionOwner({
    win,
    icon: withBase('/caco.png'),
    // The same predicate that decides observation: suppressed only while the
    // chat for that session is really on screen.
    isShowing: (_route, sessionId) => isChatOnScreen(sessionId),
    navigate: alert => {
      if (alert.kind === 'event') void sessionClick(alert.sessionId);
      else window.open(withBase('/pager.html'), '_blank');
    },
  });
  if (!owner) return;
  pollPagerFeed(url => fetch(url), (view, feed) => {
    const waiting = (view as { waiting?: Array<{ sessionId?: unknown; options?: unknown }> }).waiting;
    owner.ingest('', '', view, sid => {
      const w = Array.isArray(waiting) ? waiting.find(x => x?.sessionId === sid) : undefined;
      return Array.isArray(w?.options) && typeof w.options[0] === 'string' ? w.options[0] : undefined;
    }, feed);
  });
  const panel = document.querySelector<HTMLElement>('#sessionView .session-content');
  if (panel) mountEnableControl(panel, win);
}
