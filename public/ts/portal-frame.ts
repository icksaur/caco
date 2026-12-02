/**
 * Frame side of the portal protocol (docs/spec-portal-notifications.md).
 *
 * Inside a portal frame this page reports `caco:frameReady` once it can take a
 * navigation (and again when the portal probes with `caco:frameProbe` after the
 * frame's load event), acks each `caco:navigateSession` with `caco:navigated`,
 * reports the session whose chat is on screen (`caco:frameSession`), says
 * `caco:frameUnload` when the document goes away, and learns from
 * `caco:frameActive` whether it is the frame on screen. Messages go only to, and
 * are accepted only from, the embedding parent at an origin allowed to embed
 * this instance (its own origin and CACO_PORTAL_ORIGINS).
 */

export interface PortalFrameWindow {
  parent: unknown;
  location: { origin: string };
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
  addEventListener(type: 'pagehide', fn: () => void): void;
}

interface PostTarget { postMessage(msg: unknown, targetOrigin: string): void }

export interface PortalFrameDeps {
  win: PortalFrameWindow;
  allowed: readonly string[];
  navigate(sessionId: string): void;
  setFrameActive(active: boolean): void;
  /** The session whose chat is rendered here, or null. */
  shownSessionId(): string | null;
  onShownSessionChange(fn: (sessionId: string | null) => void): unknown;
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

  function announce(): void {
    post({ type: 'caco:frameSession', sessionId: deps.shownSessionId() });
    post({ type: 'caco:frameReady' });
  }

  win.addEventListener('message', (e: MessageEvent) => {
    // Only the embedding portal, at an allowed origin, may drive this page:
    // sibling frames can share its origin, and any site can embed it.
    if (e.source !== win.parent || !origins.includes(e.origin)) return;
    const d = e.data as { type?: unknown; sessionId?: unknown; active?: unknown } | null;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'caco:navigateSession' && typeof d.sessionId === 'string' && SESSION_ID_RE.test(d.sessionId)) {
      navigated = true;
      post({ type: 'caco:navigated', sessionId: d.sessionId });
      deps.navigate(d.sessionId);
    } else if (d.type === 'caco:frameActive') {
      deps.setFrameActive(d.active === true);
    } else if (d.type === 'caco:frameProbe') {
      announce();
    }
  });
  win.addEventListener('pagehide', () => post({ type: 'caco:frameUnload' }));

  deps.onShownSessionChange(next => post({ type: 'caco:frameSession', sessionId: next }));
  announce();
  return { navigated: () => navigated };
}
