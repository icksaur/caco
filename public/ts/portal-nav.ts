/**
 * Portal navigation queue (docs/spec-portal-notifications.md, Click).
 *
 * `openSession(peerId, sessionId)` must work even when the target frame is still
 * loading, so a navigation is queued until the frame reports `caco:frameReady`,
 * and resent once if no `caco:navigated` ack arrives within NAV_ACK_MS. One
 * outstanding navigation per peer; a newer one replaces it.
 */

export const NAV_ACK_MS = 3000;
const MAX_SENDS = 2;

export interface NavQueueDeps {
  /** Make the peer's frame exist and switch the portal to it. False if unknown. */
  show(peerId: string): boolean;
  isReady(peerId: string): boolean;
  post(peerId: string, msg: { type: 'caco:navigateSession'; sessionId: string }): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

export interface NavQueue {
  open(peerId: string, sessionId: string): void;
  onReady(peerId: string): void;
  onAck(peerId: string, sessionId: string): void;
  pending(peerId: string): string | null;
}

interface Pending { sessionId: string; sends: number; timer: unknown }

export function createNavQueue(deps: NavQueueDeps): NavQueue {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
  const queue = new Map<string, Pending>();

  function drop(peerId: string): void {
    const q = queue.get(peerId);
    if (q && q.timer !== null) clearTimer(q.timer);
    queue.delete(peerId);
  }

  function send(peerId: string): void {
    const q = queue.get(peerId);
    if (!q) return;
    if (q.timer !== null) { clearTimer(q.timer); q.timer = null; }
    if (q.sends >= MAX_SENDS) { queue.delete(peerId); return; }
    q.sends++;
    deps.post(peerId, { type: 'caco:navigateSession', sessionId: q.sessionId });
    q.timer = setTimer(() => {
      if (queue.get(peerId) !== q) return;
      q.timer = null;
      send(peerId);
    }, NAV_ACK_MS);
  }

  return {
    open(peerId, sessionId) {
      if (!deps.show(peerId)) return;
      drop(peerId);
      queue.set(peerId, { sessionId, sends: 0, timer: null });
      if (deps.isReady(peerId)) send(peerId);
    },
    onReady(peerId) {
      // A frame that (re)loads with a navigation outstanding gets it now.
      if (queue.has(peerId)) send(peerId);
    },
    onAck(peerId, sessionId) {
      if (queue.get(peerId)?.sessionId === sessionId) drop(peerId);
    },
    pending(peerId) {
      return queue.get(peerId)?.sessionId ?? null;
    },
  };
}
