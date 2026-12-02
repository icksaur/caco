# Portal-wide Notifications

A desktop notification when any session on any machine needs the user, raised once,
naming the session and machine, and taking the user to that session when clicked.

## Goals

- **Every session can notify.** A notification fires for any session whose turn ends
  in a way that is owed the user's attention, not only the session open in the current
  page. Today only the open session notifies, because session events go only to its
  viewers (`broadcastEvent`, `src/routes/websocket.ts:480-510`).
- **Every machine can notify.** In the portal, a session on a tunneled peer notifies the
  same way a local one does.
- **One notification per event.** A portal with N instance frames, a pager frame, and a
  second tab on the same origin raises it once.
- **Click goes there.** Clicking switches the portal to that peer and opens that
  session; standalone, it opens the session in that page.
- **Says who, discloses little.** The notification names the session and, when more
  than one machine is in view, the machine. Reply and offer text is not shown unless
  the user opts in.
- **Same trigger as the dot.** It fires for exactly the idles the idle authority marks
  unobserved (`observesIdle`): a human turn ending, a wake that wrote a new offer.
  Quiet wakes, herd children, delegates and auto-continue false idles never notify.

Non-goals: OS push (service workers, Web Push) for a closed browser; sound;
do-not-disturb rules; per-session mute.

## Design

### Signal: the idle feed, carried by the pager feed

The trigger is an **event**, not a snapshot of the dot. A dot snapshot misses idles:
`markIdle` / `markObserved` do not bump `activityVersion` (`src/unobserved-tracker.ts:48-102`), a second
idle on an already-unobserved session changes nothing visible, and an open session in a
hidden tab marks itself observed on idle without checking visibility
(`message-streaming.ts:117-132`, `session-observed.ts`), clearing the dot before any poll.

The server already records the right event: `idleFeed.append` runs at the idle
authority on exactly the real idles that set the dot (`src/idle-feed.ts`,
`notifyExternalIdle` in `src/idle-authority.ts`), with a global monotonic `seq`, a bounded
ring and an explicit `reset`. Notifications reuse it.

`PagerView` gains:

```ts
instance: { id: string; name: string };    // getInstanceIdentity(): stable server identity
attention: {
  epoch: string;     // random per server process; seq restarts with the process
  head: number;      // idleFeed head seq at build time
  events: Array<{ seq: number; sessionId: string; name: string; at: string;
                  offered: boolean; glyph?: string }>;   // newest last, last 20
};
```

- `events` is a projection of the ring: no `response` text crosses the bridge. `offered`
  is true when the session held a fresh offer at append time.
- `idleFeed.append` bumps `activityVersion`, so the pager long poll wakes on it. This
  is the only new bump; it does not change dot semantics.
- Sessions excluded from the board (herd children) never reach the feed in the first
  place (`observesIdle` already excludes them).

### Decision: a pure notifier with per-server cursors

New `public/ts/attention-notifier.ts`, pure and unit-tested. Per server identity it keeps
`{ epoch, cursor }`.

- **Baseline.** The first successful view for a server (or a view whose `epoch` differs
  from the stored one) sets `cursor = head` and raises nothing. A page load, a reconnect, or
  a peer restart never replays old events.
- **Fire.** Each event with `seq > cursor` is a candidate; then `cursor = head`.
- **Gap.** If the oldest carried event is newer than `cursor + 1` (more than 20 arrived
  between polls), the missed ones collapse into one summary notification for that
  server.
- **Age.** The view also carries the server's `now`; an event whose server-side age
  exceeds 10 minutes is not raised (a peer unreachable for a day does not dump a
  backlog). Ages are computed on one clock, never across machines.
- **Coalesce.** Candidates are held for 1.5 s across all servers; if more than 3
  arrive in that window, one summary ("5 sessions need you") replaces them.

### Owner: one per top-level page, one claim per event

- **Portal (`portal.html` top window)** feeds the notifier from the merged view
  (`portal-pager.ts`), keyed by the server identity in `view.instance.id` (not the
  portal's local peer id) and routed by the peer id.
- **Standalone `index.html` (top window)** runs its own `/api/pager` long poll for this.
- **Standalone `pager.html` (top window)** feeds from its successful fetches (not from
  rendering).
- **Embedded pages are silent.** `index.html` and `pager.html` inside a frame never construct a
  `Notification`.
- **Cross-tab claim.** Before showing, the owner claims the event id
  `<serverId>:<epoch>:<seq>` with `navigator.locks.request('caco-notify', ...)`: inside the
  exclusive lock it checks and records the id in `localStorage` (pruned to the last 500).
  Only the claimant shows it. The notification `tag` is the same id, as a fallback.
  Scope: one origin and storage partition. Proxied peers and the `local` frame share the
  portal origin; a peer opened directly at its own URL is a separate origin and may
  notify separately, which is accepted.

### Old notifier and observation

- `notifySessionComplete` and the startup `initNotifications()` request are removed only
  after the owner path ships, and A6 proves a hidden standalone tab and an inactive
  portal frame still notify.
- `markSessionObserved` on idle is gated on the chat actually being seen: top window
  visible and focused, and, inside the portal, the frame is the active one (the portal
  tells frames which is active via `caco:frameActive`). This fixes the dot being cleared
  in a hidden tab, independently of notifications.

### Content and safety

- Title: session name (pin glyph first when present), plus ` · <machine>` when more than
  one machine is in view.
- Body: `Waiting on you` if `offered`, else `Reply ready`. Offer or reply text appears only
  with an opt-in setting (off by default) because notifications show on the lock screen.
- Peer-supplied text is untrusted: plain text only, names capped at 80 chars, control
  and bidi formatting characters stripped, ids and timestamps validated before use.
  Same-origin proxying already means trusting a peer's frontend; this spec does not
  change that boundary and says so in the README.
- Suppressed only when the owner page is visible, focused, and already showing that
  exact session on that machine.

### Click

`onclick`: request `window.focus()` (best effort; navigation proceeds even if focus is
denied), then:

- portal: `openSession(peerId, sessionId)`, changed to queue the navigation until the
  frame reports ready (`caco:frameReady`) and to retry once if no `caco:navigated` ack
  arrives within 3 s; the frame's startup restore yields to a queued navigation;
- standalone `index.html`: `sessionClick(sessionId)`;
- standalone `pager.html`: the existing base-aware, encoded session link (`pager.html:259-267`).

A summary notification opens the pager (portal: the pager tab).

### Permission

Each top-level owner shows an **Enable desktop notifications** control while
permission is `default`, and calls `Notification.requestPermission()` in its click
handler. Clicks inside frames never reach the top document, so the control lives in
the top-level chrome (portal sidebar; standalone page header). Denied and unsupported
states show a short note instead. Frames never ask.

## Invariants

- I1. A notification fires only for an idle-feed event (the same seam that sets the dot).
- I2. Within one origin and storage partition, one event raises at most one notification.
- I3. Loading, reconnecting, or a peer restarting raises nothing for events before it.
- I4. Clicking never sends anything; it only focuses and navigates.
- I5. Embedded pages never call the Notification API.
- I6. No reply or offer text appears in a notification unless the user opted in.

## Considerations

- The ring is in memory; a server restart starts a new epoch, which rebaselines.
- An older peer without `attention` raises nothing (no fallback to offers, which are not
  the same event). It notifies once updated.
- An offer flagged `offered` is read at append time; a later dismissal does not unsend a
  notification already shown.
- The merged view's first emission may contain no peer data yet; baselining is per
  server on its first successful view, so an empty start is harmless.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Duplicates across frames and tabs | Single top-level owner; Web Locks claim per event id; tag fallback |
| Missed events between polls | Cursor over a seq'd ring; gap collapses into a summary, never silent |
| Backlog flood after sleep or reconnect | Baseline per server and epoch; server-side age limit; coalesce window |
| Losing today's alert for a hidden-tab session | Remove the old path only after A6 passes; gate observation on visibility |
| Lock-screen disclosure, spoofed names | Generic body by default; sanitize and bound peer text |
| Permission never requested | Explicit enable control in top-level chrome |
| Click lands before the frame is ready | Queue until `caco:frameReady`; ack and one retry |

## Acceptance

- A1. Unit: `buildPagerView` carries `instance`, `attention.epoch/head/events` (last 20, no
  response text, `offered` set from the fresh offer at append).
- A2. Unit: `idleFeed.append` bumps `activityVersion`; `markIdle` alone does not change it.
- A3. Unit (notifier): first view baselines; new seq fires; epoch change rebaselines;
  a gap yields one summary; server-side age over 10 minutes suppressed; more than 3
  in 1.5 s collapse to one summary.
- A4. Unit: claim via a fake lock + storage shows each id once across two notifier
  instances; tag equals the id.
- A5. Unit: title, machine suffix only with more than one machine; body generic by
  default, text only when opted in; control and bidi characters stripped.
- A6. Unit + manual: a hidden standalone tab and an inactive portal frame still notify
  for their open session; that session's dot is not cleared while unseen.
- A7. Unit (portal): click queues navigation until `caco:frameReady`, retries once
  without an ack, and navigation happens even when focus is refused.
- A8. Unit: embedded `index.html` / `pager.html` never construct a `Notification`.
- A9. Manual: in the portal, a wake on a tunneled peer that writes an offer notifies
  once across two tabs; clicking switches to that peer and opens the session. A human
  turn on another local session notifies "Reply ready".

## Plan

1. Server: epoch; `instance` and `attention` in `buildPagerView` / `routes/pager`; bump
   on append; record `offered` at append. Tests A1, A2.
2. Bridge and portal parse: carry and validate `instance` and `attention` through
   `pager-bridge.ts` / `portal-pager.ts`; key by server identity.
3. `attention-notifier.ts` (pure) with claim and content helpers. Tests A3-A5.
4. Observation gating and frame activity messages. Test A6 (dot part).
5. Owners: portal bootstrap and enable control; standalone `index.html` poll and control;
   standalone `pager.html`; frames silent; `openSession` ready/ack queue. Tests A7, A8.
6. Remove `notifySessionComplete` and the startup permission request once A6 passes.
7. Docs: README (notifications, trust note), `API.md` pager response.
8. Manual A9 across the laptop and both devboxes.

## Rationale

The idle feed is the server's one authoritative record of "this turn ended and is owed
a human," and the pager feed is the one transport that already crosses machines,
merges by session, and has a working long poll and reconnect. Carrying a seq'd
projection of the first through the second gives event semantics (no missed or
doubled idles) without a new channel, and keeps the portal's `openSession` as the one
path to "take me there."

### Review (Sol, 2026-12-02)

Folded: event source instead of dot snapshot (1-3); server identity, epoch and Web
Locks claim instead of tag-only dedupe (4); per-server baseline, server-side age,
time-window coalescing (5); explicit top-level enable control (6); frame-ready queue
and base-aware links (7); generic body by default and peer-text sanitizing (8).
