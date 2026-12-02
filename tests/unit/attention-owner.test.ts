// @vitest-environment jsdom
/**
 * Attention owner (spec-portal-notifications A6 notify part, A7 focus, A8).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  createAttentionOwner, mountEnableControl, pageIsAttended, pollPagerFeed, isEmbedded,
  type OwnerWindow, type NotificationCtor,
} from '../../public/ts/attention-owner.js';
import { ATTENTION_COALESCE_MS, SHOW_TEXT_KEY } from '../../public/ts/attention-notifier.js';

const SERVER = '11111111-2222-3333-4444-555555555555';
const NOW = Date.now();
const view = (head: number, ids: string[] = []) => ({
  version: head, busy: [], waiting: [],
  instance: { id: SERVER, name: 'laptop' }, now: new Date(NOW).toISOString(),
  attention: { epoch: 'ep', head, events: ids.map((sessionId, i) => ({ seq: head - ids.length + 1 + i, sessionId, name: sessionId, at: new Date(NOW - 1000).toISOString(), offered: false })) },
});

interface Made { title: string; opts: { body: string; tag: string }; n: { onclick: (() => void) | null; close: () => void } }

function fakeNotification(permission = 'granted') {
  const made: Made[] = [];
  const ctor = vi.fn(function (this: Made['n'], title: string, opts: Made['opts']) {
    this.onclick = null;
    this.close = vi.fn();
    made.push({ title, opts, n: this });
  }) as unknown as NotificationCtor & ReturnType<typeof vi.fn>;
  Object.assign(ctor, { permission, requestPermission: vi.fn(async () => 'granted') });
  return { ctor, made };
}

let store = new Map<string, string>();
const memStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };

function fakeWin(over: Partial<OwnerWindow> = {}): OwnerWindow {
  const w: OwnerWindow = { top: null, focus: vi.fn(), localStorage: memStorage, ...over };
  if (w.top === null) w.top = w;
  return w;
}

beforeEach(() => { store = new Map(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('embedded pages are silent (A8)', () => {
  it('a framed page gets no owner and never constructs a Notification', async () => {
    const { ctor } = fakeNotification();
    const win = fakeWin({ top: {}, Notification: ctor });
    expect(isEmbedded(win)).toBe(true);
    expect(createAttentionOwner({ win, navigate: vi.fn() })).toBeNull();
    expect(mountEnableControl(document.createElement('div'), win)).toBeNull();
    expect(ctor).not.toHaveBeenCalled();
    expect((ctor as unknown as { requestPermission: ReturnType<typeof vi.fn> }).requestPermission).not.toHaveBeenCalled();
  });

  it('a top that throws on access counts as embedded', () => {
    const win = fakeWin();
    Object.defineProperty(win, 'top', { get() { throw new Error('cross-origin'); } });
    expect(isEmbedded(win)).toBe(true);
  });

  it('embedded pager.html (portal mode) never constructs a Notification', async () => {
    const page = readFileSync(join(process.cwd(), 'public', 'pager.html'), 'utf8');
    const bodyHtml = /<body>([\s\S]*?)<script/.exec(page)![1];
    const scriptBody = /<script>([\s\S]*)<\/script>/.exec(page)![1];
    window.history.replaceState(null, '', '/pager.html?portal=1');
    document.body.innerHTML = bodyHtml;
    const createAttentionOwnerSpy = vi.fn();
    const mountSpy = vi.fn();
    const w = window as unknown as Record<string, unknown>;
    w.cacoAttention = { createAttentionOwner: createAttentionOwnerSpy, mountEnableControl: mountSpy };
    w.cacoPortalPager = { subscribe() { return () => {}; } };
    const N = vi.fn();
    w.Notification = N;
    try {
      new Function(scriptBody)();
      expect(createAttentionOwnerSpy).not.toHaveBeenCalled();
      expect(mountSpy).not.toHaveBeenCalled();
      expect(N).not.toHaveBeenCalled();
    } finally {
      delete w.cacoAttention; delete w.cacoPortalPager; delete w.Notification;
      window.history.replaceState(null, '', '/');
    }
  });
});

describe('standalone pager.html owner', () => {
  it('feeds the owner from its fetches and opens the session through the base-aware link', async () => {
    const page = readFileSync(join(process.cwd(), 'public', 'pager.html'), 'utf8');
    const bodyHtml = /<body>([\s\S]*?)<script/.exec(page)![1];
    const scriptBody = /<script>([\s\S]*)<\/script>/.exec(page)![1];
    window.history.replaceState(null, '', '/pager.html');
    document.body.innerHTML = bodyHtml;
    const ingest = vi.fn();
    let navigate: ((a: unknown) => void) | null = null;
    const w = window as unknown as Record<string, unknown>;
    w.cacoAttention = {
      createAttentionOwner: (o: { navigate: (a: unknown) => void }) => { navigate = o.navigate; return { ingest }; },
      mountEnableControl: vi.fn(),
    };
    const v = view(1, ['s1']);
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => v })) as unknown as typeof fetch;
    try {
      new Function(scriptBody)();
      await vi.advanceTimersByTimeAsync(0);
      expect(ingest).toHaveBeenCalledWith('', '', v, expect.any(Function), { reconnected: false });
      expect(navigate).not.toBeNull();
    } finally {
      delete w.cacoAttention;
      window.history.replaceState(null, '', '/');
    }
  });

  it('flags the first view after a failed fetch as a reconnect', async () => {
    const page = readFileSync(join(process.cwd(), 'public', 'pager.html'), 'utf8');
    const bodyHtml = /<body>([\s\S]*?)<script/.exec(page)![1];
    const scriptBody = /<script>([\s\S]*)<\/script>/.exec(page)![1];
    window.history.replaceState(null, '', '/pager.html');
    document.body.innerHTML = bodyHtml;
    const ingest = vi.fn();
    const w = window as unknown as Record<string, unknown>;
    w.cacoAttention = { createAttentionOwner: () => ({ ingest }), mountEnableControl: vi.fn() };
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error('down');
      if (calls > 2) return new Promise<never>(() => {});
      return { ok: true, json: async () => view(1, ['s1']) };
    }) as unknown as typeof fetch;
    try {
      new Function(scriptBody)();
      await vi.advanceTimersByTimeAsync(1000);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(ingest.mock.calls[0][4]).toEqual({ reconnected: true });
    } finally {
      delete w.cacoAttention;
      window.history.replaceState(null, '', '/');
    }
  });
});

describe('owner (A6, A7)', () => {
  it('a hidden standalone tab still notifies for the session it has open', async () => {
    const { ctor, made } = fakeNotification();
    const hidden = { visibilityState: 'hidden', hasFocus: () => false };
    const win = fakeWin({ Notification: ctor });
    const owner = createAttentionOwner({ win, navigate: vi.fn(), isShowing: (_r, sid) => pageIsAttended(hidden) && sid === 'open' })!;
    owner.ingest('', '', view(0));
    owner.ingest('', '', view(1, ['open']));
    await vi.advanceTimersByTimeAsync(ATTENTION_COALESCE_MS);
    expect(made.map(m => m.opts.tag)).toEqual([`${SERVER}:ep:1`]);
  });

  it('a visible, focused page showing that session is not notified', async () => {
    const { ctor, made } = fakeNotification();
    const seen = { visibilityState: 'visible', hasFocus: () => true };
    const owner = createAttentionOwner({ win: fakeWin({ Notification: ctor }), navigate: vi.fn(), isShowing: (_r, sid) => pageIsAttended(seen) && sid === 'open' })!;
    owner.ingest('', '', view(0));
    owner.ingest('', '', view(1, ['open']));
    await owner.flush();
    expect(made).toHaveLength(0);
  });

  it('click navigates even when focus is refused, and closes the notification', async () => {
    const { ctor, made } = fakeNotification();
    const navigate = vi.fn();
    const win = fakeWin({ Notification: ctor, focus: () => { throw new Error('denied'); } });
    const owner = createAttentionOwner({ win, navigate })!;
    owner.ingest('p1', 'devbox', view(0));
    owner.ingest('p1', 'devbox', view(1, ['s9']));
    await owner.flush();
    made[0].n.onclick!();
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'event', route: 'p1', sessionId: 's9' }));
    expect(made[0].n.close).toHaveBeenCalled();
  });

  it('shows nothing without permission', async () => {
    const { ctor, made } = fakeNotification('default');
    const owner = createAttentionOwner({ win: fakeWin({ Notification: ctor }), navigate: vi.fn() })!;
    owner.ingest('', '', view(0));
    owner.ingest('', '', view(1, ['s1']));
    await owner.flush();
    expect(made).toHaveLength(0);
  });
});

describe('enable control', () => {
  it('asks only from its click while permission is default, then re-renders', async () => {
    const { ctor } = fakeNotification('default');
    const box = document.createElement('div');
    mountEnableControl(box, fakeWin({ Notification: ctor }));
    const btn = box.querySelector('button')!;
    expect(btn.textContent).toBe('Enable desktop notifications');
    const req = (ctor as unknown as { requestPermission: ReturnType<typeof vi.fn> }).requestPermission;
    expect(req).not.toHaveBeenCalled();
    Object.assign(ctor, { permission: 'granted' });
    btn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(req).toHaveBeenCalledTimes(1);
    const opt = box.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(opt.checked).toBe(false);
    opt.checked = true;
    opt.dispatchEvent(new Event('change'));
    expect(memStorage.getItem(SHOW_TEXT_KEY)).toBe('1');
  });

  it('shows a note when denied or unsupported, and nothing compact when granted', () => {
    const denied = document.createElement('div');
    mountEnableControl(denied, fakeWin({ Notification: fakeNotification('denied').ctor }));
    expect(denied.textContent).toContain('blocked');
    const none = document.createElement('div');
    mountEnableControl(none, fakeWin());
    expect(none.textContent).toContain('not supported');
    const compact = document.createElement('div');
    mountEnableControl(compact, fakeWin({ Notification: fakeNotification('granted').ctor }), { compact: true });
    expect(compact.textContent).toBe('');
  });
});

describe('pollPagerFeed', () => {
  it('long-polls with the last version and backs off on errors', async () => {
    const urls: string[] = [];
    let n = 0;
    const fetchFn = vi.fn(async (url: string) => {
      urls.push(url);
      n++;
      if (n >= 5) return new Promise<never>(() => {});
      if (n === 2) throw new Error('down');
      return { ok: true, status: 200, json: async () => ({ version: n }) };
    });
    const seen: Array<{ reconnected: boolean }> = [];
    const sleep = vi.fn(async () => {});
    const p = pollPagerFeed(fetchFn, (_v, feed) => seen.push(feed), { sleep, waitMs: 5 });
    await vi.waitFor(() => expect(urls.length).toBeGreaterThanOrEqual(4));
    p.stop();
    expect(urls[0]).toBe('/api/pager?wait=0');
    expect(urls[1]).toBe('/api/pager?wait=5&since=1');
    expect(urls[2]).toBe('/api/pager?wait=0');
    expect(sleep).toHaveBeenCalledWith(1000);
    // Only the first view after the failed poll is a reconnect.
    expect(seen.slice(0, 3)).toEqual([{ reconnected: false }, { reconnected: true }, { reconnected: false }]);
  });
});
