/**
 * Frame side of the portal protocol (docs/spec-portal-notifications.md).
 *
 * Inside a portal frame this page reports `caco:frameReady` once it can take a
 * navigation, acks each `caco:navigateSession` with `caco:navigated`, reports the
 * session it has open (`caco:frameSession`), and learns from `caco:frameActive`
 * whether it is the frame on screen. Messages go only to origins allowed to
 * embed this instance (its own origin and CACO_PORTAL_ORIGINS).
 */

export interface PortalFrameWindow {
  parent: unknown;
  location: { origin: string };
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
}

interface PostTarget { postMessage(msg: unknown, targetOrigin: string): void }

export interface PortalFrameDeps {
  win: PortalFrameWindow;
  allowed: readonly string[];
  navigate(sessionId: string): void;
  setFrameActive(active: boolean): void;
  activeSessionId(): string | null;
  onActiveSessionChange(fn: (prev: string | null, next: string | null) => void): unknown;
}

export interface PortalFrame {
  /** A portal navigation arrived; the startup restore must not override it. */
  navigated(): boolean;
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function initPortalFrame(deps: PortalFrameDeps): PortalFrame | null {
  const { win } = deps;
  if (win.parent === win) return null;
  const parent = win.parent as PostTarget;
  const origins = [...new Set([win.location.origin, ...deps.allowed])];
  let navigated = false;

  function post(msg: unknown): void {
    // A non-matching targetOrigin is dropped by the browser, so only an allowed
    // portal ever receives these.
    for (const o of origins) {
      try { parent.postMessage(msg, o); } catch { /* ignore */ }
    }
  }

  win.addEventListener('message', (e: MessageEvent) => {
    // Only the embedding portal may drive this page; sibling frames can share its origin.
    if (e.source !== win.parent) return;
    const d = e.data as { type?: unknown; sessionId?: unknown; active?: unknown } | null;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'caco:navigateSession' && typeof d.sessionId === 'string' && SESSION_ID_RE.test(d.sessionId)) {
      navigated = true;
      post({ type: 'caco:navigated', sessionId: d.sessionId });
      deps.navigate(d.sessionId);
    } else if (d.type === 'caco:frameActive') {
      deps.setFrameActive(d.active === true);
    }
  });

  deps.onActiveSessionChange((_prev, next) => post({ type: 'caco:frameSession', sessionId: next }));
  post({ type: 'caco:frameSession', sessionId: deps.activeSessionId() });
  post({ type: 'caco:frameReady' });
  return { navigated: () => navigated };
}
