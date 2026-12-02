/**
 * Attention notifier (docs/spec-portal-notifications.md), pure.
 *
 * Turns the idle-feed projection each server carries in its pager view
 * (`instance`, `now`, `attention`) into desktop notifications: one per event,
 * never a replay. Per server identity it keeps `{ epoch, cursor }`; a first view
 * or a new epoch only baselines. Events older than ATTENTION_MAX_AGE_MS on the
 * server's own clock are dropped, a gap in the carried window collapses into one
 * summary, and a burst inside the coalesce window becomes one summary.
 *
 * No DOM here: showing, claiming and timers are injected (attention-owner.ts
 * wires the browser).
 */
import { isValidSessionId } from './pager-bridge.js';
import { isGlyphFolder } from './glyph-folder.js';

export const ATTENTION_MAX_AGE_MS = 10 * 60_000;
export const ATTENTION_COALESCE_MS = 1500;
/** More than this many alerts in one coalesce window become one summary. */
export const ATTENTION_COALESCE_MAX = 3;
export const ATTENTION_EVENTS_MAX = 20;
export const NOTIFY_NAME_MAX = 80;
const OFFER_TEXT_MAX = 200;

export const CLAIM_LOCK = 'caco-notify';
export const CLAIM_KEY = 'caco:notify:claimed';
export const CLAIM_CAP = 500;
/** Opt-in (off by default): show offer text in the notification body. */
export const SHOW_TEXT_KEY = 'caco:notify:showText';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// C0/C1 controls and bidi formatting characters (LRM, RLM, ALM, embeddings,
// overrides and isolates): peer text must not reorder or hide what is shown.
// eslint-disable-next-line no-control-regex
const UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface AttentionEvent { seq: number; sessionId: string; name: string; at: string; offered: boolean; glyph?: string }
export interface Attention { epoch: string; head: number; events: AttentionEvent[] }
export interface AttentionView { instance: { id: string; name: string }; now: string; attention: Attention }

/** Plain text, unsafe characters stripped, whitespace collapsed, capped. */
export function cleanText(v: unknown, max = NOTIFY_NAME_MAX): string {
  if (typeof v !== 'string') return '';
  return v.replace(UNSAFE_RE, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isTime = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && Number.isFinite(Date.parse(v));

/**
 * Validate the attention part of a view from a server. It crosses a trust
 * boundary, so anything malformed is dropped. An older server sends none of
 * these fields; that is null, and raises nothing.
 */
export function parseAttentionView(raw: unknown): AttentionView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const inst = r.instance as Record<string, unknown> | undefined;
  const att = r.attention as Record<string, unknown> | undefined;
  if (!inst || typeof inst !== 'object' || typeof inst.id !== 'string' || !ID_RE.test(inst.id)) return null;
  if (!att || typeof att !== 'object' || typeof att.epoch !== 'string' || !ID_RE.test(att.epoch)) return null;
  if (!isCount(att.head) || !Array.isArray(att.events) || !isTime(r.now)) return null;
  const head = att.head;
  const events: AttentionEvent[] = [];
  let last = 0;
  for (const x of (att.events as unknown[]).slice(-ATTENTION_EVENTS_MAX)) {
    const o = (x ?? {}) as Record<string, unknown>;
    if (!isCount(o.seq) || o.seq <= last || o.seq > head) continue;
    if (!isValidSessionId(o.sessionId) || !isTime(o.at)) continue;
    const ev: AttentionEvent = { seq: o.seq, sessionId: o.sessionId, name: cleanText(o.name), at: o.at, offered: o.offered === true };
    if (typeof o.glyph === 'string' && isGlyphFolder(o.glyph)) ev.glyph = o.glyph.trim();
    events.push(ev);
    last = o.seq;
  }
  return {
    instance: { id: inst.id, name: cleanText(inst.name) },
    now: r.now,
    attention: { epoch: att.epoch, head, events },
  };
}

export interface AlertContent { title: string; body: string }

/** Title names the session (pin first) and, with more than one machine in view,
 *  the machine. The body is generic unless the user opted in to offer text. */
export function eventContent(
  ev: Pick<AttentionEvent, 'name' | 'offered' | 'glyph'>,
  machine: string,
  machines: number,
  opts: { showText?: boolean; offerText?: string } = {},
): AlertContent {
  const name = cleanText(ev.name) || 'Session';
  const where = cleanText(machine);
  const title = (ev.glyph ? ev.glyph + ' ' : '') + name + (machines > 1 && where ? ' · ' + where : '');
  const text = opts.showText && ev.offered ? cleanText(opts.offerText, OFFER_TEXT_MAX) : '';
  return { title, body: text || (ev.offered ? 'Waiting on you' : 'Reply ready') };
}

export function summaryContent(count: number, machine: string | undefined, machines: number, unknown = false): AlertContent {
  const where = cleanText(machine);
  return {
    title: 'Caco' + (machines > 1 && where ? ' · ' + where : ''),
    // Missed events that were never seen are not counted: some may be stale.
    body: unknown ? 'Sessions need you' : count === 1 ? '1 session needs you' : count + ' sessions need you',
  };
}

export type Alert =
  | { kind: 'event'; id: string; tag: string; route: string; serverId: string; sessionId: string; title: string; body: string }
  | { kind: 'summary'; id: string; tag: string; route?: string; count: number; title: string; body: string };

interface Item {
  id: string;
  route: string;
  machine: string;
  count: number;
  /** Absent for a gap summary. */
  event?: { serverId: string; sessionId: string; content: AlertContent };
  /** A gap summary: the fresh carried events it covers, and the missed range. */
  gap?: { eventIds: string[]; unknown: boolean };
}

export interface LockManagerLike {
  request<T>(name: string, cb: () => T | Promise<T>): Promise<T>;
}
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Claim event ids across tabs of one origin: inside the exclusive Web Lock the
 * ids are checked against and recorded in storage (last CLAIM_CAP kept). Returns
 * the ids this caller won. Without Web Locks it still records, best effort; the
 * notification tag is the fallback.
 *
 * A gap id (`<server>:<epoch>:gap:<from>-<to>`, the missed seq range) is won
 * when part of its range is not yet covered by a claimed range or event id of
 * the same server and epoch, so overlapping gaps seen by two owners are
 * described once.
 */
export async function claimIds(ids: string[], env: { locks?: LockManagerLike | null; storage?: StorageLike | null }): Promise<string[]> {
  if (ids.length === 0) return [];
  const run = (): string[] => {
    const storage = env.storage;
    if (!storage) return ids;
    let seen: string[] = [];
    try {
      const parsed = JSON.parse(storage.getItem(CLAIM_KEY) || '[]') as unknown;
      if (Array.isArray(parsed)) seen = parsed.filter((x): x is string => typeof x === 'string');
    } catch { /* corrupt: start over */ }
    const have = new Set(seen);
    const won: string[] = [];
    for (const id of ids) {
      if (have.has(id)) continue;
      const gap = parseGapId(id);
      if (gap && !gapHasUncovered(gap, have)) continue;
      have.add(id);
      won.push(id);
    }
    if (won.length) {
      try { storage.setItem(CLAIM_KEY, JSON.stringify([...seen, ...won].slice(-CLAIM_CAP))); } catch { /* full: the tag still dedupes */ }
    }
    return won;
  };
  if (env.locks) return env.locks.request(CLAIM_LOCK, run);
  return run();
}

interface GapRange { prefix: string; from: number; to: number }

export function gapId(serverId: string, epoch: string, from: number, to: number): string {
  return `${serverId}:${epoch}:gap:${from}-${to}`;
}

function parseGapId(id: string): GapRange | null {
  const m = /^([^:]+:[^:]+:)gap:(\d+)-(\d+)$/.exec(id);
  if (!m) return null;
  const from = Number(m[2]);
  const to = Number(m[3]);
  return from <= to ? { prefix: m[1], from, to } : null;
}

/** Some seq in the gap is covered by no claimed range or event of its server and epoch. */
function gapHasUncovered(gap: GapRange, claimed: Iterable<string>): boolean {
  const spans: Array<[number, number]> = [];
  for (const id of claimed) {
    if (!id.startsWith(gap.prefix)) continue;
    const g = parseGapId(id);
    if (g) { spans.push([g.from, g.to]); continue; }
    const rest = id.slice(gap.prefix.length);
    if (/^\d+$/.test(rest)) spans.push([Number(rest), Number(rest)]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let next = gap.from;
  for (const [a, b] of spans) {
    if (b < next) continue;
    if (a > next) return true;
    next = b + 1;
    if (next > gap.to) return false;
  }
  return next <= gap.to;
}

export interface NotifierDeps {
  show(alert: Alert): void;
  /** Ids this owner won (see claimIds). */
  claim(ids: string[]): Promise<string[]>;
  /** Permission granted and the API present; checked before claiming. */
  canShow(): boolean;
  /** How many machines are in view (adds the machine to titles when > 1). */
  machines(): number;
  /** The owner page is visible, focused and already showing this session. */
  isShowing?(route: string, sessionId: string): boolean;
  showText?(): boolean;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

export interface AttentionNotifier {
  /**
   * Feed one server's view. `route` is how a click reaches it (the portal's
   * peer id; '' standalone). `offerTextOf` looks up the session's current offer,
   * used only when the user opted in.
   */
  ingest(
    route: string, machine: string, raw: unknown,
    offerTextOf?: (sessionId: string) => string | undefined,
    feed?: { reconnected?: boolean },
  ): void;
  /** Settle the coalesce window now (tests and teardown). */
  flush(): Promise<void>;
}

export function createAttentionNotifier(deps: NotifierDeps): AttentionNotifier {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
  const cursors = new Map<string, { epoch: string; cursor: number }>();
  let pending: Item[] = [];
  let timer: unknown = null;

  function ingest(
    route: string, machine: string, raw: unknown,
    offerTextOf?: (sessionId: string) => string | undefined,
    feed?: { reconnected?: boolean },
  ): void {
    const view = parseAttentionView(raw);
    if (!view) return;
    const serverId = view.instance.id;
    const { epoch, head, events } = view.attention;
    const label = cleanText(machine) || view.instance.name;
    const state = cursors.get(serverId);
    // After a feed failure the first view rebaselines, like a page load: the
    // outage's idles are not news (I3).
    if (!state || state.epoch !== epoch || head < state.cursor || feed?.reconnected) {
      cursors.set(serverId, { epoch, cursor: head });
      return;
    }
    const cursor = state.cursor;
    state.cursor = head;
    if (head === cursor) return;

    const serverNow = Date.parse(view.now);
    const isFresh = (e: AttentionEvent): boolean => serverNow - Date.parse(e.at) <= ATTENTION_MAX_AGE_MS;
    const fresh = events.filter(e => e.seq > cursor && isFresh(e));
    if (fresh.length === 0) return;
    const machines = deps.machines();
    const idOf = (e: AttentionEvent): string => `${serverId}:${epoch}:${e.seq}`;

    // A real gap: seqs were missed, and since the oldest carried event is fresh,
    // the missed (older) ones may be too. Otherwise they are all stale.
    if (events.length > 0 && events[0].seq > cursor + 1 && isFresh(events[0])) {
      pending.push({
        id: gapId(serverId, epoch, cursor + 1, events[0].seq - 1),
        route,
        machine: label,
        count: 0,
        gap: { eventIds: fresh.map(idOf), unknown: true },
      });
    } else {
      const showText = deps.showText?.() === true;
      for (const e of fresh) {
        if (deps.isShowing?.(route, e.sessionId)) continue;
        pending.push({
          id: idOf(e),
          route,
          machine: label,
          count: 1,
          event: {
            serverId,
            sessionId: e.sessionId,
            content: eventContent(e, label, machines, { showText, offerText: showText ? offerTextOf?.(e.sessionId) : undefined }),
          },
        });
      }
    }
    if (pending.length > 0 && timer === null) timer = setTimer(() => { void flush(); }, ATTENTION_COALESCE_MS);
  }

  async function flush(): Promise<void> {
    if (timer !== null) { clearTimer(timer); timer = null; }
    const items = pending;
    pending = [];
    if (items.length === 0 || !deps.canShow()) return;
    // One claim, under one lock, for every event id and gap range in the window.
    const won = new Set(await deps.claim(items.flatMap(i => (i.gap ? [...i.gap.eventIds, i.id] : [i.id]))));
    const mine: Item[] = [];
    for (const i of items) {
      if (!i.gap) {
        if (won.has(i.id)) mine.push(i);
        continue;
      }
      const count = i.gap.eventIds.filter(id => won.has(id)).length;
      const unknown = i.gap.unknown && won.has(i.id);
      if (count > 0 || unknown) mine.push({ ...i, count, gap: { eventIds: i.gap.eventIds, unknown } });
    }
    if (mine.length === 0) return;
    const machines = deps.machines();

    if (mine.length > ATTENTION_COALESCE_MAX) {
      const routes = new Set(mine.map(i => i.route));
      const one = routes.size === 1 ? mine[0] : undefined;
      const count = mine.reduce((n, i) => n + i.count, 0);
      const unknown = mine.some(i => i.gap?.unknown === true);
      const id = 'summary:' + mine[0].id;
      deps.show({ kind: 'summary', id, tag: id, ...(one ? { route: one.route } : {}), count, ...summaryContent(count, one?.machine, machines, unknown) });
      return;
    }
    for (const i of mine) {
      if (i.event) {
        deps.show({ kind: 'event', id: i.id, tag: i.id, route: i.route, serverId: i.event.serverId, sessionId: i.event.sessionId, ...i.event.content });
      } else {
        deps.show({ kind: 'summary', id: i.id, tag: i.id, route: i.route, count: i.count, ...summaryContent(i.count, i.machine, machines, i.gap?.unknown === true) });
      }
    }
  }

  return { ingest, flush };
}
