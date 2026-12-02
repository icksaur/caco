/**
 * Portal navigation queue (spec-portal-notifications A7).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNavQueue, NAV_ACK_MS, type NavQueueDeps } from '../../public/ts/portal-nav.js';

function harness(ready = false) {
  const state = { ready };
  const posts: Array<{ peerId: string; sessionId: string }> = [];
  const shown: string[] = [];
  const deps: NavQueueDeps = {
    show: id => { shown.push(id); return id !== 'unknown'; },
    isReady: () => state.ready,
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
