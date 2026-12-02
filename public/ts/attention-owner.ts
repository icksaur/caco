/**
 * Attention owner (docs/spec-portal-notifications.md): the browser side of the
 * pure notifier. One per top-level page (portal, standalone index.html,
 * standalone pager.html). Embedded pages get no owner and never touch the
 * Notification API.
 */
import {
  claimIds, createAttentionNotifier, SHOW_TEXT_KEY,
  type Alert, type AttentionNotifier, type LockManagerLike, type StorageLike,
} from './attention-notifier.js';

interface NotificationLike { onclick: (() => void) | null; close(): void }
export interface NotificationCtor {
  new (title: string, opts: { body: string; tag: string; icon?: string }): NotificationLike;
  readonly permission: string;
  requestPermission(): Promise<string>;
}

export interface OwnerWindow {
  top: unknown;
  focus(): void;
  Notification?: NotificationCtor;
  navigator?: { locks?: LockManagerLike };
  localStorage?: StorageLike;
}

/** True inside any frame. A cross-origin parent that throws counts as embedded. */
export function isEmbedded(win: OwnerWindow): boolean {
  try { return win.top !== win; } catch { return true; }
}

/** The user is looking at this page right now. */
export function pageIsAttended(doc: { visibilityState: string; hasFocus(): boolean }): boolean {
  return doc.visibilityState === 'visible' && doc.hasFocus();
}

function storageOf(win: OwnerWindow): StorageLike | null {
  try { return win.localStorage ?? null; } catch { return null; }
}

export interface OwnerOptions {
  win: OwnerWindow;
  /** Take the user to the alert's session (or the pager for a summary). Runs
   *  after a best-effort focus, whether or not focus was granted. */
  navigate(alert: Alert): void;
  machines?(): number;
  isShowing?(route: string, sessionId: string): boolean;
  icon?: string;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

export function createAttentionOwner(opts: OwnerOptions): AttentionNotifier | null {
  const { win } = opts;
  if (isEmbedded(win)) return null;
  const ctor = (): NotificationCtor | undefined => win.Notification;
  const storage = storageOf(win);
  return createAttentionNotifier({
    canShow: () => ctor()?.permission === 'granted',
    claim: ids => claimIds(ids, { locks: win.navigator?.locks ?? null, storage }),
    machines: opts.machines ?? (() => 1),
    isShowing: opts.isShowing,
    showText: () => storage?.getItem(SHOW_TEXT_KEY) === '1',
    setTimer: opts.setTimer,
    clearTimer: opts.clearTimer,
    show: alert => {
      const Ctor = ctor();
      if (!Ctor) return;
      const n = new Ctor(alert.title, { body: alert.body, tag: alert.tag, ...(opts.icon ? { icon: opts.icon } : {}) });
      n.onclick = () => {
        try { win.focus(); } catch { /* focus may be refused; navigation proceeds */ }
        try { n.close(); } catch { /* ignore */ }
        opts.navigate(alert);
      };
    },
  });
}

/**
 * The permission control for top-level chrome: a button while permission is
 * `default` (the request runs in its click handler), a short note when denied or
 * unsupported. When granted, the full control offers the opt-in for offer text;
 * the compact one shows nothing. Returns null inside a frame (frames never ask).
 */
export function mountEnableControl(
  container: HTMLElement,
  win: OwnerWindow,
  opts: { compact?: boolean } = {},
): { refresh(): void } | null {
  if (isEmbedded(win)) return null;
  const doc = container.ownerDocument;
  const root = doc.createElement('div');
  root.className = 'notify-enable' + (opts.compact ? ' compact' : '');
  container.appendChild(root);
  const storage = storageOf(win);

  function note(text: string, short: string): void {
    const span = doc.createElement('span');
    span.className = 'notify-note';
    span.textContent = opts.compact ? short : text;
    span.title = text;
    root.appendChild(span);
  }

  function refresh(): void {
    root.textContent = '';
    const N = win.Notification;
    if (!N) { note('Desktop notifications are not supported in this browser.', 'no notif.'); return; }
    if (N.permission === 'denied') { note('Desktop notifications are blocked for this site.', 'notif. off'); return; }
    if (N.permission === 'granted') {
      if (opts.compact) return;
      const label = doc.createElement('label');
      label.className = 'notify-text-opt';
      const box = doc.createElement('input');
      box.type = 'checkbox';
      box.checked = storage?.getItem(SHOW_TEXT_KEY) === '1';
      box.addEventListener('change', () => {
        try { storage?.setItem(SHOW_TEXT_KEY, box.checked ? '1' : '0'); } catch { /* ignore */ }
      });
      label.appendChild(box);
      label.appendChild(doc.createTextNode(' show offer text in notifications'));
      root.appendChild(label);
      return;
    }
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'notify-enable-btn';
    btn.textContent = opts.compact ? 'Notify' : 'Enable desktop notifications';
    btn.title = 'Enable desktop notifications';
    btn.addEventListener('click', () => {
      void Promise.resolve(N.requestPermission()).catch(() => undefined).then(refresh);
    });
    root.appendChild(btn);
  }

  refresh();
  return { refresh };
}

/**
 * Long-poll /api/pager for a standalone page and hand every successful view to
 * `onView`. Mirrors the pager's own loop: back off on errors and on a repeated
 * version (the server shed the hold). The first view after a failed poll is
 * flagged `reconnected`; a long poll that simply timed out is not a failure.
 */
export function pollPagerFeed(
  fetchFn: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
  onView: (view: unknown, feed: { reconnected: boolean }) => void,
  opts: { sleep?: (ms: number) => Promise<void>; waitMs?: number } = {},
): { stop(): void } {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const waitMs = opts.waitMs ?? 10_000;
  let stopped = false;
  void (async () => {
    let since: number | null = null;
    let backoff = 1000;
    let failed = false;
    while (!stopped) {
      const url = '/api/pager?wait=' + (since === null ? 0 : waitMs) + (since === null ? '' : '&since=' + since);
      try {
        const res = await fetchFn(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const view = await res.json() as { version?: unknown };
        if (stopped) return;
        const progressed = view.version !== since;
        since = typeof view.version === 'number' ? view.version : null;
        backoff = 1000;
        const reconnected = failed;
        failed = false;
        onView(view, { reconnected });
        if (!progressed) await sleep(1000);
      } catch {
        failed = true;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15_000);
        since = null;
      }
    }
  })();
  return { stop() { stopped = true; } };
}
