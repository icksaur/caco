/**
 * Portal navigation queue (spec-portal-notifications A7).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNavQueue, NAV_ACK_MS, NAV_WAIT_MS, type NavQueueDeps } from '../../public/ts/portal-nav.js';

function harness(ready = false) {
  const state = { ready };
  const posts: Array<{ peerId: string; sessionId: string }> = [];
  const shown: string[] = [];
  const deps: NavQueueDeps = {
    show: id => { shown.push(id); return id !== 'unknown'; },
    isReady: () => state.ready,
    supportsProtocol: () => true,
    post: (peerId, msg) => posts.push({ peerId, sessionId: msg.sessionId }),
  };
  return { q: createNavQueue(deps), posts, shown, state };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('createNavQueue', () => {
  it('queues until the frame reports ready', () => {
    const { q, posts, shown, state } = harness(false);
    q.open('p1', 's1');
    expect(shown).toEqual(['p1']);
    expect(posts).toEqual([]);
    expect(q.pending('p1')).toBe('s1');
    state.ready = true;
    q.onReady('p1');
    expect(posts).toEqual([{ peerId: 'p1', sessionId: 's1' }]);
  });

  it('sends at once to a ready frame and stops on the ack', () => {
    const { q, posts } = harness(true);
    q.open('p1', 's1');
    q.onAck('p1', 's1');
    vi.advanceTimersByTime(NAV_ACK_MS * 3);
    expect(posts).toHaveLength(1);
    expect(q.pending('p1')).toBeNull();
  });

  it('retries once without an ack, then gives up', () => {
    const { q, posts } = harness(true);
    q.open('p1', 's1');
    vi.advanceTimersByTime(NAV_ACK_MS);
    expect(posts).toHaveLength(2);
    vi.advanceTimersByTime(NAV_ACK_MS * 5);
    expect(posts).toHaveLength(2);
    expect(q.pending('p1')).toBeNull();
  });

  it('ignores an ack for another session and lets a newer open replace the old', () => {
    const { q, posts } = harness(true);
    q.open('p1', 's1');
    q.onAck('p1', 'other');
    q.open('p1', 's2');
    q.onAck('p1', 's2');
    vi.advanceTimersByTime(NAV_ACK_MS * 3);
    expect(posts.map(p => p.sessionId)).toEqual(['s1', 's2']);
  });

  it('does nothing for an unknown peer', () => {
    const { q, posts } = harness(true);
    q.open('unknown', 's1');
    q.onReady('unknown');
    expect(posts).toEqual([]);
  });
});

function peerHarness(over: { ready?: boolean; supports?: boolean; loaded?: boolean } = {}) {
  const state = { ready: false, supports: false, loaded: true, ...over };
  const posts: string[] = [];
  const links: string[] = [];
  const q = createNavQueue({
    show: () => true,
    isReady: () => state.ready,
    supportsProtocol: () => state.supports,
    isLoaded: () => state.loaded,
    deepLink: (_p, sid) => { links.push(sid); state.loaded = false; },
    post: (_p, msg) => posts.push(msg.sessionId),
  });
  return { q, posts, links, state };
}

describe('older peers (no caco:frameReady)', () => {
  it('a loaded older frame gets the navigation at once, as before the protocol', () => {
    const { q, posts, links } = peerHarness({ loaded: true });
    q.open('p1', 's1');
    expect(posts).toEqual(['s1']);
    expect(links).toEqual([]);
    vi.advanceTimersByTime(NAV_WAIT_MS + 1);
    expect(posts).toEqual(['s1']);
    expect(q.pending('p1')).toBeNull();
  });

  it('a still-loading older frame is pointed at the session deep link', () => {
    const { q, posts, links } = peerHarness({ loaded: false });
    q.open('p1', 's1');
    expect(links).toEqual(['s1']);
    expect(posts).toEqual([]);
    expect(q.pending('p1')).toBeNull();
  });

  it('a newer page still starting up after load gets it once it reports ready', () => {
    const { q, posts, state } = peerHarness({ loaded: true });
    q.open('p1', 's1');
    state.ready = true; state.supports = true;
    q.onReady('p1');
    expect(posts).toEqual(['s1', 's1']);
    q.onAck('p1', 's1');
    expect(q.pending('p1')).toBeNull();
  });

  it('a newer peer that has reported ready uses the queue, not the legacy post', () => {
    const { q, posts, links } = peerHarness({ supports: true, loaded: false });
    q.open('p1', 's1');
    expect(posts).toEqual([]);
    expect(links).toEqual([]);
    expect(q.pending('p1')).toBe('s1');
  });
});

describe('frame reload (stale readiness)', () => {
  it('a click during reload is delivered once to the new document after it readies', () => {
    const { q, posts, state } = peerHarness({ ready: true, supports: true });
    // The old document unloads: readiness is cleared.
    state.ready = false; state.loaded = false;
    q.onUnready('p1');
    q.open('p1', 's1');
    expect(posts).toEqual([]);
    // The new document loads; its load event clears readiness again.
    state.loaded = true;
    q.onUnready('p1');
    vi.advanceTimersByTime(NAV_ACK_MS * 4);
    expect(posts).toEqual([]);
    state.ready = true;
    q.onReady('p1');
    // A second ready (the probe answer) does not resend.
    q.onReady('p1');
    expect(posts).toEqual(['s1']);
    q.onAck('p1', 's1');
    vi.advanceTimersByTime(NAV_ACK_MS * 4);
    expect(posts).toEqual(['s1']);
  });

  it('a send to a dying document does not spend the budget of the next one', () => {
    const { q, posts, state } = peerHarness({ ready: true, supports: true });
    q.open('p1', 's1');
    expect(posts).toEqual(['s1']);
    state.ready = false;
    q.onUnready('p1');
    vi.advanceTimersByTime(NAV_ACK_MS * 2);
    expect(posts).toEqual(['s1']);
    state.ready = true;
    q.onReady('p1');
    expect(posts).toEqual(['s1', 's1']);
    vi.advanceTimersByTime(NAV_ACK_MS);
    expect(posts).toEqual(['s1', 's1', 's1']);
    vi.advanceTimersByTime(NAV_ACK_MS * 3);
    expect(posts).toHaveLength(3);
  });

  it('gives up a queued navigation whose frame never readies', () => {
    const { q, state } = peerHarness({ supports: true });
    q.open('p1', 's1');
    vi.advanceTimersByTime(NAV_WAIT_MS + 1);
    expect(q.pending('p1')).toBeNull();
    state.ready = true;
    q.onReady('p1');
    expect(q.pending('p1')).toBeNull();
  });
});
