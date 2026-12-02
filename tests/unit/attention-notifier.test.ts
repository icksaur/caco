/**
 * Attention notifier (spec-portal-notifications A3, A4, A5).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createAttentionNotifier, claimIds, parseAttentionView, eventContent, summaryContent, cleanText,
  ATTENTION_COALESCE_MS, ATTENTION_MAX_AGE_MS, CLAIM_KEY, CLAIM_CAP,
  type Alert, type NotifierDeps, type LockManagerLike, type StorageLike,
} from '../../public/ts/attention-notifier.js';

const SERVER = '11111111-2222-3333-4444-555555555555';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

interface Ev { seq: number; sessionId?: string; name?: string; offered?: boolean; at?: string; glyph?: string }
function view(head: number, events: Ev[], over: { epoch?: string; now?: number; id?: string; name?: string } = {}) {
  return {
    version: 1, busy: [], waiting: [],
    instance: { id: over.id ?? SERVER, name: over.name ?? 'laptop' },
    now: iso(over.now ?? NOW),
    attention: {
      epoch: over.epoch ?? 'ep-1',
      head,
      events: events.map(e => ({
        seq: e.seq, sessionId: e.sessionId ?? 's' + e.seq, name: e.name ?? 'name ' + e.seq,
        at: e.at ?? iso((over.now ?? NOW) - 1000), offered: e.offered ?? false, ...(e.glyph ? { glyph: e.glyph } : {}),
      })),
    },
  };
}

class FakeStorage implements StorageLike {
  map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
}

/** An exclusive lock: callbacks run one at a time, in request order. */
class FakeLocks implements LockManagerLike {
  private tail: Promise<unknown> = Promise.resolve();
  names: string[] = [];
  request<T>(name: string, cb: () => T | Promise<T>): Promise<T> {
    this.names.push(name);
    const next = this.tail.then(() => cb());
    this.tail = next.catch(() => undefined);
    return next;
  }
}

function harness(over: Partial<NotifierDeps> = {}) {
  const shown: Alert[] = [];
  const storage = new FakeStorage();
  const locks = new FakeLocks();
  const n = createAttentionNotifier({
    show: a => shown.push(a),
    claim: ids => claimIds(ids, { locks, storage }),
    canShow: () => true,
    machines: () => 1,
    ...over,
  });
  return { n, shown, storage, locks };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('notifier cursors (A3)', () => {
  it('baselines on the first view, then fires a new seq once', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(5, [{ seq: 4 }, { seq: 5 }]));
    await n.flush();
    expect(shown).toHaveLength(0);

    n.ingest('', '', view(6, [{ seq: 5 }, { seq: 6, name: 'alpha' }]));
    await n.flush();
    expect(shown).toEqual([expect.objectContaining({ kind: 'event', id: `${SERVER}:ep-1:6`, sessionId: 's6', title: 'alpha', body: 'Reply ready' })]);

    n.ingest('', '', view(6, [{ seq: 5 }, { seq: 6 }]));
    await n.flush();
    expect(shown).toHaveLength(1);
  });

  it('fires after the coalesce window without an explicit flush', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(0, []));
    n.ingest('', '', view(1, [{ seq: 1 }]));
    expect(shown).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(ATTENTION_COALESCE_MS);
    expect(shown).toHaveLength(1);
  });

  it('rebaselines on an epoch change (a peer restart) and raises nothing for it', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(9, []));
    n.ingest('', '', view(2, [{ seq: 1 }, { seq: 2 }], { epoch: 'ep-2' }));
    await n.flush();
    expect(shown).toHaveLength(0);
    n.ingest('', '', view(3, [{ seq: 3 }], { epoch: 'ep-2' }));
    await n.flush();
    expect(shown.map(a => a.id)).toEqual([`${SERVER}:ep-2:3`]);
  });

  it('collapses a gap (more than the carried window arrived) into one summary', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(10, []));
    const events = Array.from({ length: 20 }, (_, i) => ({ seq: 16 + i }));
    n.ingest('', '', view(35, events));
    await n.flush();
    // 20 carried events are counted; the 5 missed ones are unknown, so no number.
    expect(shown).toEqual([expect.objectContaining({ kind: 'summary', id: `${SERVER}:ep-1:gap:11-15`, count: 20, body: 'Sessions need you' })]);
  });

  it('a gap whose carried events are mostly expired shows only the fresh one, not the head-cursor count', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(10, []));
    const old = iso(NOW - ATTENTION_MAX_AGE_MS - 1);
    const events = Array.from({ length: 20 }, (_, i) => ({ seq: 16 + i, ...(i < 19 ? { at: old } : {}) }));
    n.ingest('', '', view(35, events));
    await n.flush();
    expect(shown).toEqual([expect.objectContaining({ kind: 'event', id: `${SERVER}:ep-1:35` })]);
  });

  it('two owners: a gap summary is not shown for events the other owner already showed', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    const shownA: Alert[] = [];
    const shownB: Alert[] = [];
    const mk = (out: Alert[]) => createAttentionNotifier({
      show: a => out.push(a), claim: ids => claimIds(ids, { locks, storage }), canShow: () => true, machines: () => 1,
    });
    const a = mk(shownA);
    const b = mk(shownB);
    // A polled often and showed 13..15 individually; B was behind and sees a gap.
    a.ingest('', '', view(12, []));
    b.ingest('', '', view(10, []));
    a.ingest('', '', view(15, [{ seq: 13 }, { seq: 14 }, { seq: 15 }]));
    await a.flush();
    expect(shownA.map(x => x.id)).toEqual([13, 14, 15].map(s => `${SERVER}:ep-1:${s}`));
    b.ingest('', '', view(15, [{ seq: 13 }, { seq: 14 }, { seq: 15 }]));
    await b.flush();
    // 11..12 were never claimed by anyone, so B describes them, without a count.
    expect(shownB).toEqual([expect.objectContaining({ kind: 'summary', count: 0, body: 'Sessions need you' })]);

    // A third owner with the same gap and events finds everything claimed.
    const shownC: Alert[] = [];
    const c = mk(shownC);
    c.ingest('', '', view(10, []));
    c.ingest('', '', view(15, [{ seq: 13 }, { seq: 14 }, { seq: 15 }]));
    await c.flush();
    expect(shownC).toEqual([]);
  });

  it('overlapping gaps from two owners are described once', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    const out: Alert[] = [];
    const mk = () => createAttentionNotifier({
      show: x => out.push(x), claim: ids => claimIds(ids, { locks, storage }), canShow: () => true, machines: () => 1,
    });
    const a = mk();
    const b = mk();
    a.ingest('', '', view(5, []));
    b.ingest('', '', view(8, []));
    a.ingest('', '', view(30, [{ seq: 29 }, { seq: 30 }]));
    b.ingest('', '', view(30, [{ seq: 29 }, { seq: 30 }]));
    await a.flush();
    await b.flush();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'summary', id: `${SERVER}:ep-1:gap:6-28`, count: 2 });
  });

  it('suppresses events older than 10 minutes on the server clock', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(1, []));
    n.ingest('', '', view(3, [
      { seq: 2, at: iso(NOW - ATTENTION_MAX_AGE_MS - 1) },
      { seq: 3, at: iso(NOW - ATTENTION_MAX_AGE_MS + 1000) },
    ]));
    await n.flush();
    expect(shown.map(a => a.id)).toEqual([`${SERVER}:ep-1:3`]);
  });

  it('uses the server clock, never the local one', async () => {
    const { n, shown } = harness();
    const serverNow = Date.parse('2020-01-01T00:00:00.000Z');
    n.ingest('', '', view(1, [], { now: serverNow }));
    n.ingest('', '', view(2, [{ seq: 2, at: iso(serverNow - 5000) }], { now: serverNow }));
    await n.flush();
    expect(shown).toHaveLength(1);
  });

  it('collapses more than 3 in the window into one summary across servers', async () => {
    const { n, shown } = harness({ machines: () => 2 });
    const other = '99999999-2222-3333-4444-555555555555';
    n.ingest('a', 'laptop', view(0, []));
    n.ingest('b', 'devbox', view(0, [], { id: other }));
    n.ingest('a', 'laptop', view(2, [{ seq: 1 }, { seq: 2 }]));
    n.ingest('b', 'devbox', view(3, [{ seq: 1 }, { seq: 2 }, { seq: 3 }], { id: other }));
    await vi.advanceTimersByTimeAsync(ATTENTION_COALESCE_MS);
    expect(shown).toEqual([expect.objectContaining({ kind: 'summary', count: 5, title: 'Caco', body: '5 sessions need you' })]);
    expect(shown[0]).not.toHaveProperty('route');
  });

  it('keeps 3 in the window as separate notifications', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(0, []));
    n.ingest('', '', view(3, [{ seq: 1 }, { seq: 2 }, { seq: 3 }]));
    await n.flush();
    expect(shown.map(a => a.kind)).toEqual(['event', 'event', 'event']);
  });

  it('raises nothing for an older peer without attention, and validates fields', async () => {
    const { n, shown } = harness();
    n.ingest('', '', { version: 1, busy: [], waiting: [] });
    n.ingest('', '', { ...view(1, []), instance: { id: '../x', name: 'n' } });
    expect(parseAttentionView({ ...view(1, []), now: 'not a time' })).toBeNull();
    const v = parseAttentionView(view(3, [{ seq: 2, sessionId: '../evil' }, { seq: 3 }, { seq: 9 }]))!;
    expect(v.attention.events.map(e => e.seq)).toEqual([3]);
    await n.flush();
    expect(shown).toHaveLength(0);
  });

  it('skips a session the owner page is already showing, but still advances', async () => {
    const isShowing = vi.fn((_r: string, sid: string) => sid === 's2');
    const { n, shown } = harness({ isShowing });
    n.ingest('', '', view(1, []));
    n.ingest('', '', view(3, [{ seq: 2 }, { seq: 3 }]));
    await n.flush();
    expect(shown.map(a => (a as { sessionId: string }).sessionId)).toEqual(['s3']);
  });

  it('claims nothing while permission is not granted', async () => {
    const claim = vi.fn(async (ids: string[]) => ids);
    const { n, shown } = harness({ canShow: () => false, claim });
    n.ingest('', '', view(0, []));
    n.ingest('', '', view(1, [{ seq: 1 }]));
    await n.flush();
    expect(claim).not.toHaveBeenCalled();
    expect(shown).toHaveLength(0);
  });

  it('the first view after a feed failure rebaselines: outage idles raise nothing', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(1, []));
    n.ingest('', '', view(4, [{ seq: 2 }, { seq: 3 }, { seq: 4 }]), undefined, { reconnected: true });
    await n.flush();
    expect(shown).toHaveLength(0);
    n.ingest('', '', view(5, [{ seq: 5 }]));
    await n.flush();
    expect(shown.map(a => a.id)).toEqual([`${SERVER}:ep-1:5`]);
  });

  it('a normal long-poll answer is not a reconnect', async () => {
    const { n, shown } = harness();
    n.ingest('', '', view(1, []));
    n.ingest('', '', view(1, []), undefined, { reconnected: false });
    n.ingest('', '', view(2, [{ seq: 2 }]), undefined, { reconnected: false });
    await n.flush();
    expect(shown.map(a => a.id)).toEqual([`${SERVER}:ep-1:2`]);
  });
});

describe('cross-tab claim (A4)', () => {
  it('shows each id once across two notifier instances sharing a lock and storage', async () => {
    const storage = new FakeStorage();
    const locks = new FakeLocks();
    const shownA: Alert[] = [];
    const shownB: Alert[] = [];
    const mk = (out: Alert[]) => createAttentionNotifier({
      show: a => out.push(a), claim: ids => claimIds(ids, { locks, storage }), canShow: () => true, machines: () => 1,
    });
    const a = mk(shownA);
    const b = mk(shownB);
    for (const x of [a, b]) x.ingest('', '', view(0, []));
    for (const x of [a, b]) x.ingest('', '', view(2, [{ seq: 1 }, { seq: 2 }]));
    await Promise.all([a.flush(), b.flush()]);
    const all = [...shownA, ...shownB];
    expect(all.map(x => x.id).sort()).toEqual([`${SERVER}:ep-1:1`, `${SERVER}:ep-1:2`]);
    for (const x of all) expect(x.tag).toBe(x.id);
    expect(locks.names.every(nm => nm === 'caco-notify')).toBe(true);
  });

  it('prunes the claimed list to the last 500 and tolerates corrupt storage', async () => {
    const storage = new FakeStorage();
    storage.setItem(CLAIM_KEY, '{not json');
    const ids = Array.from({ length: CLAIM_CAP + 10 }, (_, i) => 'id' + i);
    expect(await claimIds(ids, { storage })).toHaveLength(CLAIM_CAP + 10);
    const saved = JSON.parse(storage.getItem(CLAIM_KEY)!) as string[];
    expect(saved).toHaveLength(CLAIM_CAP);
    expect(saved[CLAIM_CAP - 1]).toBe('id' + (CLAIM_CAP + 9));
    expect(await claimIds(['id' + (CLAIM_CAP + 9), 'fresh'], { storage })).toEqual(['fresh']);
  });
});

describe('content and safety (A5)', () => {
  it('names the session with the pin first, and the machine only with more than one', () => {
    expect(eventContent({ name: 'alpha', offered: false, glyph: '📌' }, 'devbox', 1).title).toBe('📌 alpha');
    expect(eventContent({ name: 'alpha', offered: false }, 'devbox', 2).title).toBe('alpha · devbox');
  });

  it('is generic by default and shows offer text only when opted in', () => {
    expect(eventContent({ name: 'a', offered: true }, '', 1, { offerText: 'Ship it' }).body).toBe('Waiting on you');
    expect(eventContent({ name: 'a', offered: false }, '', 1, { showText: true, offerText: 'x' }).body).toBe('Reply ready');
    expect(eventContent({ name: 'a', offered: true }, '', 1, { showText: true, offerText: 'Ship\u202e it' }).body).toBe('Ship it');
  });

  it('strips control and bidi characters and caps names at 80', () => {
    expect(cleanText('a\u0007b\u202ec\u2066d\u200fe\n f')).toBe('abcde f');
    expect(cleanText('x'.repeat(200))).toHaveLength(80);
    expect(cleanText(42)).toBe('');
    const v = parseAttentionView(view(1, [{ seq: 1, name: '\u202Eevil\u0000' + 'y'.repeat(100) }], { name: 'box\u200e' }))!;
    expect(v.attention.events[0].name).toBe('evil' + 'y'.repeat(76));
    expect(v.instance.name).toBe('box');
  });

  it('summaries name the machine only with more than one in view', () => {
    expect(summaryContent(1, 'devbox', 1)).toEqual({ title: 'Caco', body: '1 session needs you' });
    expect(summaryContent(4, 'devbox', 2).title).toBe('Caco · devbox');
  });

  it('uses the opted-in offer text through the notifier', async () => {
    const { n, shown } = harness({ showText: () => true });
    n.ingest('', '', view(0, []));
    n.ingest('', '', view(1, [{ seq: 1, offered: true }]), () => 'Deploy now');
    await n.flush();
    expect(shown[0].body).toBe('Deploy now');
  });
});
