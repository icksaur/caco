import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { createNavQueue } from '../../public/ts/portal-nav.js';

/**
 * portal.html under the hub proxy (spec-portal-single-port, Phase C / A8). Runs
 * the page's real inline script in jsdom against a stubbed server.
 */

const HUB = 'http://localhost:53000';
const P1 = { url: 'http://localhost:53001', hostname: 'one', name: 'one', origin: 'http://localhost:53001', addedBy: 'portal', proxyPath: '/peer/AAA/' };
const P2 = { url: 'http://localhost:53002', hostname: 'two', name: 'two', origin: 'http://localhost:53002', addedBy: 'portal', proxyPath: '/peer/BBB/' };
const RAW = { url: 'http://10.0.0.9:53000', hostname: 'far', name: 'far', origin: 'http://10.0.0.9:53000', addedBy: 'portal' };

let dom: JSDOM | undefined;
afterEach(() => { dom?.window.close(); dom = undefined; });

async function loadPortal(serverPeers: unknown[] = [P1, P2, RAW], stored?: unknown[]) {
  const html = readFileSync(join(__dirname, '../../public/portal.html'), 'utf8')
    .replace(/<script type="module"[^>]*><\/script>/, '');
  const calls: Array<{ url: string; method: string }> = [];
  dom = new JSDOM(html, {
    url: `${HUB}/portal.html`,
    runScripts: 'dangerously',
    beforeParse(window) {
      if (stored) window.localStorage.setItem('caco:portal:peers', JSON.stringify(stored));
      (window as unknown as { fetch: unknown }).fetch = vi.fn(async (url: string, init?: { method?: string }) => {
        calls.push({ url: String(url), method: init?.method ?? 'GET' });
        if (String(url) === '/api/peers' && (init?.method ?? 'GET') === 'GET') return { ok: true, json: async () => serverPeers };
        if (String(url).endsWith('/export')) return { ok: true, blob: async () => 'tar' };
        return { ok: true, status: 200, json: async () => ({}) };
      });
      window.alert = () => {};
    },
  });
  await new Promise(r => setTimeout(r, 30));
  const w = dom.window;
  const frame = (name: string) => {
    const peers = JSON.parse(w.localStorage.getItem('caco:portal:peers')!) as Array<{ id: string; name: string }>;
    const id = peers.find(p => p.name === name)!.id;
    return { id, el: w.document.getElementById('frame-' + id) as HTMLIFrameElement };
  };
  const post = (source: unknown, data: unknown) =>
    w.dispatchEvent(new w.MessageEvent('message', { data, origin: HUB, source: source as Window }));
  return { w, calls, frame, post };
}

describe('portal frames through the hub proxy', () => {
  it('loads proxyable peers at their proxyPath and others at their own URL', async () => {
    const { frame, w } = await loadPortal();
    expect(frame('one').el.getAttribute('src')).toBe('/peer/AAA/');
    expect(frame('two').el.getAttribute('src')).toBe('/peer/BBB/');
    expect(frame('far').el.getAttribute('src')).toBe('http://10.0.0.9:53000');
    const icons = [...w.document.querySelectorAll<HTMLImageElement>('.peer-icon')].map(i => i.getAttribute('src'));
    expect(icons).toContain('/peer/AAA/api/favicon');
    expect(icons).toContain('http://10.0.0.9:53000/api/favicon');
  });

  it('re-points a stored frame when the server reports a proxyPath', async () => {
    const { frame } = await loadPortal([P1], [{ id: 'local', url: HUB, name: 'local' }, { id: 'x1', url: 'http://localhost:53001', name: 'one' }]);
    expect(frame('one').el.getAttribute('src')).toBe('/peer/AAA/');
  });

  it('gives the merged pager each frame\'s real origin', async () => {
    const { w } = await loadPortal();
    const peers = (w as unknown as { cacoPortal: { getPeers(): Array<{ name: string; frameOrigin: string }> } }).cacoPortal.getPeers();
    expect(Object.fromEntries(peers.map(p => [p.name, p.frameOrigin]))).toMatchObject({ one: HUB, two: HUB, far: 'http://10.0.0.9:53000' });
  });

  it('attributes status messages by sending window, not origin', async () => {
    const { w, frame, post } = await loadPortal();
    const two = frame('two');
    post(two.el.contentWindow, { type: 'caco:status', busyCount: 1, unobservedCount: 0, hostname: 'two' });
    post({}, { type: 'caco:status', busyCount: 0, unobservedCount: 3, hostname: 'intruder' });
    expect(w.document.getElementById('badge-' + two.id)!.classList.contains('busy')).toBe(true);
    expect(w.document.getElementById('badge-' + frame('one').id)!.className).toBe('peer-badge');
    expect(w.document.body.textContent).not.toContain('intruder');
  });

  it('transfers a dragged session between two proxied peers through the proxy', async () => {
    const { w, calls, frame, post } = await loadPortal();
    post(frame('one').el.contentWindow, { type: 'caco:transfer:dragstart', sessionId: 's1', sessionName: 'S' });
    const target = w.document.querySelector<HTMLElement>(`.peer[data-id="${frame('two').id}"]`)!;
    target.dispatchEvent(new w.Event('drop', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 30));
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual(expect.arrayContaining([
      'GET /peer/AAA/api/sessions/s1/export',
      'POST /peer/BBB/api/sessions/import?force=true',
    ]));
  });

  it('only the dragging frame can end its drag', async () => {
    const { w, calls, frame, post } = await loadPortal();
    post(frame('one').el.contentWindow, { type: 'caco:transfer:dragstart', sessionId: 's1', sessionName: 'S' });
    post(frame('far').el.contentWindow, { type: 'caco:transfer:dragend' });
    w.document.querySelector<HTMLElement>(`.peer[data-id="${frame('two').id}"]`)!.dispatchEvent(new w.Event('drop', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 30));
    expect(calls.some(c => c.url === '/peer/AAA/api/sessions/s1/export')).toBe(true);
  });

  it('keeps a stored peer at its own URL when the server offers no proxyPath', async () => {
    const stored = [{ id: 'local', url: HUB, name: 'local' }, { id: 'x1', url: 'http://localhost:53001', name: 'one' }];
    const { w } = await loadPortal([], stored);
    expect(w.document.getElementById('frame-x1')!.getAttribute('src')).toBe('http://localhost:53001');
  });

  it('ignores a navigation request from an unknown window', async () => {
    const { frame, post } = await loadPortal();
    const target = frame('two').el.contentWindow!;
    const spy = vi.spyOn(target, 'postMessage');
    post({}, { type: 'caco:navigate', targetUrl: 'http://localhost:53002', sessionId: 's9' });
    expect(spy).not.toHaveBeenCalled();
    post(frame('one').el.contentWindow, { type: 'caco:navigate', targetUrl: 'http://localhost:53002', sessionId: 's9' });
    expect(spy).toHaveBeenCalledWith({ type: 'caco:navigateSession', sessionId: 's9' }, HUB);
  });

  it('ignores a drag from an unknown window', async () => {
    const { w, calls, frame, post } = await loadPortal();
    post({}, { type: 'caco:transfer:dragstart', sessionId: 's1', sessionName: 'S' });
    w.document.querySelector<HTMLElement>(`.peer[data-id="${frame('two').id}"]`)!.dispatchEvent(new w.Event('drop', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 30));
    expect(calls.some(c => c.url.endsWith('/export'))).toBe(false);
  });
});

describe('portal notifications plumbing (spec-portal-notifications A6, A7)', () => {
  type Host = {
    openSession(p: string, s: string): void; showPeer(p: string): boolean; isFrameReady(p: string): boolean;
    isShowing(p: string, s: string): boolean; supportsProtocol(p: string): boolean; isFrameLoaded(p: string): boolean;
  };
  const hostOf = (w: unknown) => (w as { cacoPortal: Host }).cacoPortal;

  it('tracks frame readiness, answers with frame activity, and forwards to the nav queue', async () => {
    const { w, frame, post } = await loadPortal();
    const one = frame('one');
    const nav = { open: vi.fn(), onReady: vi.fn(), onAck: vi.fn(), onUnready: vi.fn() };
    (w as unknown as { cacoPortalNav: unknown }).cacoPortalNav = nav;
    const spy = vi.spyOn(one.el.contentWindow!, 'postMessage');
    expect(hostOf(w).isFrameReady(one.id)).toBe(false);
    post(one.el.contentWindow, { type: 'caco:frameReady' });
    expect(hostOf(w).isFrameReady(one.id)).toBe(true);
    expect(nav.onReady).toHaveBeenCalledWith(one.id);
    expect(spy).toHaveBeenCalledWith({ type: 'caco:frameActive', active: expect.any(Boolean) }, HUB);
    post(one.el.contentWindow, { type: 'caco:navigated', sessionId: 's1' });
    expect(nav.onAck).toHaveBeenCalledWith(one.id, 's1');
    post({}, { type: 'caco:frameReady' });
    expect(nav.onReady).toHaveBeenCalledTimes(1);
  });

  it('openSession goes through the nav queue when it is loaded', async () => {
    const { w, frame } = await loadPortal();
    const nav = { open: vi.fn(), onReady: vi.fn(), onAck: vi.fn(), onUnready: vi.fn() };
    (w as unknown as { cacoPortalNav: unknown }).cacoPortalNav = nav;
    const two = frame('two');
    const spy = vi.spyOn(two.el.contentWindow!, 'postMessage');
    hostOf(w).openSession(two.id, 's7');
    expect(nav.open).toHaveBeenCalledWith(two.id, 's7');
    expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'caco:navigateSession' }), expect.anything());
  });

  it('switching tells each frame whether it is active', async () => {
    const { w, frame } = await loadPortal();
    w.document.hasFocus = () => true;
    Object.defineProperty(w.document, 'visibilityState', { value: 'visible', configurable: true });
    const one = frame('one');
    const two = frame('two');
    const s1 = vi.spyOn(one.el.contentWindow!, 'postMessage');
    const s2 = vi.spyOn(two.el.contentWindow!, 'postMessage');
    expect(hostOf(w).showPeer(two.id)).toBe(true);
    expect(s1).toHaveBeenCalledWith({ type: 'caco:frameActive', active: false }, HUB);
    expect(s2).toHaveBeenCalledWith({ type: 'caco:frameActive', active: true }, HUB);
    expect(hostOf(w).showPeer('nope')).toBe(false);
  });

  it('an unfocused portal tells even the shown frame it is not active', async () => {
    const { w, frame } = await loadPortal();
    w.document.hasFocus = () => false;
    Object.defineProperty(w.document, 'visibilityState', { value: 'visible', configurable: true });
    const two = frame('two');
    const s2 = vi.spyOn(two.el.contentWindow!, 'postMessage');
    hostOf(w).showPeer(two.id);
    expect(s2).toHaveBeenCalledWith({ type: 'caco:frameActive', active: false }, HUB);
    w.document.hasFocus = () => true;
    w.dispatchEvent(new w.Event('focus'));
    expect(s2).toHaveBeenLastCalledWith({ type: 'caco:frameActive', active: true }, HUB);
  });

  it('rejects frame protocol messages from the right window at the wrong origin', async () => {
    const { w, frame } = await loadPortal();
    const one = frame('one');
    const far = frame('far');
    const nav = { open: vi.fn(), onReady: vi.fn(), onAck: vi.fn(), onUnready: vi.fn() };
    (w as unknown as { cacoPortalNav: unknown }).cacoPortalNav = nav;
    const evil = (source: unknown, data: unknown, origin: string) =>
      w.dispatchEvent(new w.MessageEvent('message', { data, origin, source: source as Window }));
    evil(one.el.contentWindow, { type: 'caco:frameReady' }, 'https://evil.example');
    evil(one.el.contentWindow, { type: 'caco:navigated', sessionId: 's1' }, 'https://evil.example');
    evil(one.el.contentWindow, { type: 'caco:frameSession', sessionId: 's1' }, 'https://evil.example');
    // A direct (non-proxied) peer speaks from its own origin, not the hub's.
    evil(far.el.contentWindow, { type: 'caco:frameReady' }, HUB);
    expect(hostOf(w).isFrameReady(one.id)).toBe(false);
    expect(hostOf(w).isFrameReady(far.id)).toBe(false);
    expect(nav.onReady).not.toHaveBeenCalled();
    expect(nav.onAck).not.toHaveBeenCalled();
    hostOf(w).showPeer(one.id);
    expect(hostOf(w).isShowing(one.id, 's1')).toBe(false);
    evil(far.el.contentWindow, { type: 'caco:frameReady' }, 'http://10.0.0.9:53000');
    expect(hostOf(w).isFrameReady(far.id)).toBe(true);
  });

  it('a load or unload clears readiness and the shown session; load probes the new document', async () => {
    const { w, frame, post } = await loadPortal();
    const one = frame('one');
    const nav = { open: vi.fn(), onReady: vi.fn(), onAck: vi.fn(), onUnready: vi.fn() };
    (w as unknown as { cacoPortalNav: unknown }).cacoPortalNav = nav;
    post(one.el.contentWindow, { type: 'caco:frameReady' });
    post(one.el.contentWindow, { type: 'caco:frameSession', sessionId: 's1' });
    post(one.el.contentWindow, { type: 'caco:frameUnload' });
    expect(hostOf(w).isFrameReady(one.id)).toBe(false);
    expect(hostOf(w).supportsProtocol(one.id)).toBe(true);
    expect(hostOf(w).isFrameLoaded(one.id)).toBe(false);
    expect(nav.onUnready).toHaveBeenCalledWith(one.id);
    post(one.el.contentWindow, { type: 'caco:frameReady' });
    const spy = vi.spyOn(one.el.contentWindow!, 'postMessage');
    one.el.dispatchEvent(new w.Event('load'));
    expect(hostOf(w).isFrameReady(one.id)).toBe(false);
    expect(hostOf(w).isFrameLoaded(one.id)).toBe(true);
    expect(spy).toHaveBeenCalledWith({ type: 'caco:frameProbe' }, HUB);
  });

  it('an inactive frame is not "showing" its open session, so it still notifies', async () => {
    const { w, frame, post } = await loadPortal();
    const one = frame('one');
    const two = frame('two');
    post(one.el.contentWindow, { type: 'caco:frameSession', sessionId: 's1' });
    hostOf(w).showPeer(two.id);
    expect(hostOf(w).isShowing(one.id, 's1')).toBe(false);
    hostOf(w).showPeer(one.id);
    expect(hostOf(w).isShowing(one.id, 's1')).toBe(true);
    post(one.el.contentWindow, { type: 'caco:frameSession', sessionId: null });
    expect(hostOf(w).isShowing(one.id, 's1')).toBe(false);
  });
});

describe('portal Open with old and new peers (spec-portal-notifications, Click)', () => {
  type Host = {
    showPeer(p: string): boolean; isFrameReady(p: string): boolean; supportsProtocol(p: string): boolean;
    isFrameLoaded(p: string): boolean; deepLink(p: string, s: string): void; getFrameWindow(p: string): Window | null;
    openSession(p: string, s: string): void;
  };
  async function wired() {
    const ctx = await loadPortal();
    const host = (ctx.w as unknown as { cacoPortal: Host }).cacoPortal;
    const nav = createNavQueue({
      show: id => host.showPeer(id),
      isReady: id => host.isFrameReady(id),
      supportsProtocol: id => host.supportsProtocol(id),
      isLoaded: id => host.isFrameLoaded(id),
      deepLink: (id, sid) => host.deepLink(id, sid),
      post: (id, msg) => host.getFrameWindow(id)?.postMessage(msg, HUB),
    });
    (ctx.w as unknown as { cacoPortalNav: unknown }).cacoPortalNav = nav;
    return { ...ctx, host };
  }

  it('an older loaded peer (never sends frameReady) still gets the navigation', async () => {
    const { w, frame, host } = await wired();
    const two = frame('two');
    two.el.dispatchEvent(new w.Event('load'));
    const spy = vi.spyOn(two.el.contentWindow!, 'postMessage');
    host.openSession(two.id, 's7');
    expect(spy).toHaveBeenCalledWith({ type: 'caco:navigateSession', sessionId: 's7' }, HUB);
  });

  it('an older peer still loading is pointed at an encoded, base-aware deep link', async () => {
    const { frame, host } = await wired();
    const two = frame('two');
    host.deepLink(two.id, 'warm');
    host.openSession(two.id, 's 7');
    expect(two.el.getAttribute('src')).toBe('/peer/BBB/?session=s%207');
  });

  it('a newer peer gets the navigation once its current document reports ready', async () => {
    const { w, frame, post, host } = await wired();
    const one = frame('one');
    post(one.el.contentWindow, { type: 'caco:frameReady' });
    post(one.el.contentWindow, { type: 'caco:frameUnload' });
    const spy = vi.spyOn(one.el.contentWindow!, 'postMessage');
    host.openSession(one.id, 's1');
    expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'caco:navigateSession' }), expect.anything());
    one.el.dispatchEvent(new w.Event('load'));
    post(one.el.contentWindow, { type: 'caco:frameReady' });
    expect(spy.mock.calls.filter(c => (c[0] as { type: string }).type === 'caco:navigateSession')).toEqual([
      [{ type: 'caco:navigateSession', sessionId: 's1' }, HUB],
    ]);
  });
});
