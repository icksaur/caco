/**
 * Portal navigation queue (docs/spec-portal-notifications.md, Click).
 *
 * `openSession(peerId, sessionId)` must work even when the target frame is still
 * loading or reloading. For a frame that speaks the protocol (some document in
 * it has sent `caco:frameReady`), a navigation is queued until the CURRENT
 * document reports ready, then sent and resent once if no `caco:navigated` ack
 * arrives within NAV_ACK_MS. A reload (unload, load) clears readiness and
 * restarts that budget; the navigation stays queued for up to NAV_WAIT_MS.
 *
 * An older peer never sends `caco:frameReady`. Until a frame has, the legacy
 * path applies: a loaded frame gets `caco:navigateSession` at once (as before
 * this protocol), and a loading frame is pointed at the session's deep link.
 * One outstanding navigation per peer; a newer one replaces it.
 */

export const NAV_ACK_MS = 3000;
export const NAV_WAIT_MS = 60_000;
const MAX_SENDS = 2;

export interface NavQueueDeps {
  /** Make the peer's frame exist and switch the portal to it. False if unknown. */
  show(peerId: string): boolean;
  /** The frame's current document reported `caco:frameReady`. */
  isReady(peerId: string): boolean;
  /** Some document in this frame has reported ready: it speaks the protocol.
   *  Defaults to `isReady`. */
  supportsProtocol?(peerId: string): boolean;
  /** The frame's load event fired for its current document. Defaults to true. */
  isLoaded?(peerId: string): boolean;
  /** Point a loading frame at the session's deep link. */
  deepLink?(peerId: string, sessionId: string): void;
  post(peerId: string, msg: { type: 'caco:navigateSession'; sessionId: string }): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

export interface NavQueue {
  open(peerId: string, sessionId: string): void;
  onReady(peerId: string): void;
  /** The frame's document went away or a new one loaded: readiness is stale. */
  onUnready(peerId: string): void;
  onAck(peerId: string, sessionId: string): void;
  pending(peerId: string): string | null;
}

interface Pending { sessionId: string; sends: number; timer: unknown }

export function createNavQueue(deps: NavQueueDeps): NavQueue {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
  const supports = (id: string): boolean => deps.supportsProtocol?.(id) ?? deps.isReady(id);
  const loaded = (id: string): boolean => deps.isLoaded?.(id) ?? true;
  const queue = new Map<string, Pending>();

  function stopTimer(q: Pending): void {
    if (q.timer !== null) { clearTimer(q.timer); q.timer = null; }
  }

  function drop(peerId: string): void {
    const q = queue.get(peerId);
    if (q) stopTimer(q);
    queue.delete(peerId);
  }

  /** Hold the navigation until the frame's document reports ready. */
  function wait(peerId: string, q: Pending): void {
    stopTimer(q);
    q.sends = 0;
    q.timer = setTimer(() => {
      if (queue.get(peerId) === q) queue.delete(peerId);
    }, NAV_WAIT_MS);
  }

  function send(peerId: string): void {
    const q = queue.get(peerId);
    if (!q) return;
    stopTimer(q);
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
      const q: Pending = { sessionId, sends: 0, timer: null };
      if (deps.isReady(peerId)) {
        queue.set(peerId, q);
        send(peerId);
        return;
      }
      if (!supports(peerId) && !loaded(peerId) && deps.deepLink) {
        deps.deepLink(peerId, sessionId);
        return;
      }
      if (!supports(peerId)) {
        // Legacy delivery for an older peer. A newer page still starting up
        // ignores it, so the navigation also waits for that page's ready.
        deps.post(peerId, { type: 'caco:navigateSession', sessionId });
      }
      queue.set(peerId, q);
      wait(peerId, q);
    },
    onReady(peerId) {
      // A frame that (re)loads with a navigation outstanding gets it now.
      const q = queue.get(peerId);
      if (q && q.sends === 0) send(peerId);
    },
    onUnready(peerId) {
      const q = queue.get(peerId);
      if (q) wait(peerId, q);
    },
    onAck(peerId, sessionId) {
      if (queue.get(peerId)?.sessionId === sessionId) drop(peerId);
    },
    pending(peerId) {
      return queue.get(peerId)?.sessionId ?? null;
    },
  };
}
