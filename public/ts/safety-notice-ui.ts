/**
 * Safety notice (spec-runaway-safety): one keyed notice per session, shown in
 * its own element above the chat form, separate from transcript errors. The
 * resume payload reconciles it on every history load and reload (set or clear),
 * and the live `caco.safety` event sets or clears it. Switching sessions shows
 * the notice of the session on screen, if any.
 */

import { getActiveSessionId, onActiveSessionChange } from './app-state.js';

export interface SafetyNoticeView {
  message: string;
  at?: string;
}

const notices = new Map<string, SafetyNoticeView>();
let unsubscribe: (() => void) | null = null;

function element(): HTMLElement | null {
  let el = document.getElementById('safetyNotice');
  if (el) return el;
  const form = document.getElementById('chattingForm');
  if (!form) return null;
  el = document.createElement('div');
  el.id = 'safetyNotice';
  el.className = 'safety-notice-banner';
  el.setAttribute('role', 'status');
  el.hidden = true;
  form.before(el);
  return el;
}

/** Render the notice of the session on screen, or hide the element. */
export function renderSafetyNotice(): void {
  const id = getActiveSessionId();
  const notice = id ? notices.get(id) : undefined;
  const el = element();
  if (!el) return;
  if (!notice) {
    el.hidden = true;
    el.textContent = '';
    delete el.dataset.sessionId;
    return;
  }
  el.textContent = notice.message;
  el.dataset.sessionId = id!;
  el.hidden = false;
}

/** Set (or clear, with null) a session's standing notice. */
export function setSessionSafetyNotice(sessionId: string, notice: SafetyNoticeView | null | undefined): void {
  if (notice && notice.message) notices.set(sessionId, { message: notice.message, ...(notice.at && { at: notice.at }) });
  else notices.delete(sessionId);
  if (sessionId === getActiveSessionId()) renderSafetyNotice();
}

export function getSessionSafetyNotice(sessionId: string): SafetyNoticeView | undefined {
  return notices.get(sessionId);
}

export function initSafetyNoticeUi(): void {
  if (unsubscribe) return;
  unsubscribe = onActiveSessionChange(() => renderSafetyNotice());
}

/** Test seam. */
export function _resetSafetyNoticeUi(): void {
  notices.clear();
  unsubscribe?.();
  unsubscribe = null;
  document.getElementById('safetyNotice')?.remove();
}
