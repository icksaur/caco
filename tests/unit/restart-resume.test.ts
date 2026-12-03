import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  writeResumeMarker, takeResumeMarker, deliverRestartResume, nextChain,
  RESUME_MAX_SESSIONS, type ResumeFs, type ResumeMeta,
} from '../../src/restart-resume.js';
import {
  RESUME_MAX_AGE_MS, RESUME_MAX_CHAIN, RESUME_POST_TIMEOUT_MS, RESUME_DELIVERY_DEADLINE_MS, AUTO_ARCHIVE_FOLDER,
} from '../../src/config.js';

const P = '/caco/restart-resume.json';
const A = '11111111-aaaa-bbbb-cccc-000000000001';
const B = '11111111-aaaa-bbbb-cccc-000000000002';
const C = '11111111-aaaa-bbbb-cccc-000000000003';
const NOW = Date.parse('2026-11-30T22:00:00.000Z');

function memFs(init?: string): ResumeFs & { files: Map<string, string>; failRemove?: boolean } {
  const files = new Map<string, string>();
  if (init !== undefined) files.set(P, init);
  const fs = {
    files,
    failRemove: false,
    read: (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return v;
    },
    write: (p: string, d: string) => { files.set(p, d); },
    remove: (p: string) => {
      if (fs.failRemove) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      files.delete(p);
    },
  };
  return fs;
}

function memMeta(init: Record<string, { restartResumeChain?: number; folder?: string }>, failWrite = new Set<string>()):
  ResumeMeta & { data: typeof init } {
  const data = { ...init };
  return {
    data,
    get: id => data[id],
    setChain: (id, chain) => {
      if (failWrite.has(id) || !data[id]) return false;
      data[id] = { ...data[id], restartResumeChain: chain };
      return true;
    },
  };
}

const marker = (over: Record<string, unknown> = {}): string => JSON.stringify({
  version: 1, writtenAt: new Date(NOW).toISOString(), fromPid: 1, sessions: [{ id: A, chain: 1 }], ...over,
});

describe('writeResumeMarker', () => {
  it('persists the chain first, then writes the marker', () => {
    const fs = memFs();
    const meta = memMeta({ [A]: {}, [B]: { restartResumeChain: 2 } });
    const out = writeResumeMarker([A, B, A], { fs, meta, now: () => NOW, pid: 7, path: P });
    expect(out).toEqual([{ id: A, chain: 1 }, { id: B, chain: 3 }]);
    expect(meta.data[A].restartResumeChain).toBe(1);
    expect(meta.data[B].restartResumeChain).toBe(3);
    expect(JSON.parse(fs.files.get(P)!)).toEqual({ version: 1, writtenAt: new Date(NOW).toISOString(), fromPid: 7, sessions: out });
  });

  it('leaves out sessions at the cap, without meta, with a failed meta write, or with a bad id', () => {
    const fs = memFs();
    const meta = memMeta({ [A]: { restartResumeChain: RESUME_MAX_CHAIN }, [C]: {} }, new Set([C]));
    expect(writeResumeMarker([A, B, C, '../x'], { fs, meta, path: P })).toEqual([]);
    expect(fs.files.has(P)).toBe(false);
    expect(meta.data[A].restartResumeChain).toBe(RESUME_MAX_CHAIN);
  });

  it('skips only the session whose meta write throws', () => {
    const fs = memFs();
    const meta = memMeta({ [A]: {}, [B]: {} });
    const orig = meta.setChain;
    meta.setChain = (id, chain) => { if (id === A) throw new Error('EPERM'); return orig(id, chain); };
    expect(writeResumeMarker([A, B], { fs, meta, path: P })).toEqual([{ id: B, chain: 1 }]);
    expect(fs.files.has(P)).toBe(true);
  });

  it('caps the number of sessions', () => {
    const ids = Array.from({ length: RESUME_MAX_SESSIONS + 3 }, (_, i) => 's' + i);
    const meta = memMeta(Object.fromEntries(ids.map(id => [id, {}])));
    expect(writeResumeMarker(ids, { fs: memFs(), meta, path: P })).toHaveLength(RESUME_MAX_SESSIONS);
  });

  it('nextChain reports the cap', () => {
    expect(nextChain(A, memMeta({ [A]: { restartResumeChain: RESUME_MAX_CHAIN - 1 } }))).toEqual({ chain: RESUME_MAX_CHAIN, blocked: false });
    expect(nextChain(A, memMeta({ [A]: { restartResumeChain: RESUME_MAX_CHAIN } })).blocked).toBe(true);
  });
});

describe('takeResumeMarker', () => {
  it('returns the entries and removes the file', () => {
    const fs = memFs(marker());
    expect(takeResumeMarker({ fs, now: () => NOW, path: P }).entries).toEqual([{ id: A, chain: 1 }]);
    expect(fs.files.has(P)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['malformed', '{nope'],
    ['wrong version', marker({ version: 2 })],
    ['stale', marker({ writtenAt: new Date(NOW - RESUME_MAX_AGE_MS - 1).toISOString() })],
    ['future-dated', marker({ writtenAt: new Date(NOW + 120_000).toISOString() })],
  ])('%s yields nothing and leaves no file', (_label, init) => {
    const fs = memFs(init);
    expect(takeResumeMarker({ fs, now: () => NOW, path: P }).entries).toEqual([]);
    expect(fs.files.has(P)).toBe(false);
  });

  it('fails closed when the file cannot be deleted', () => {
    const fs = memFs(marker());
    fs.failRemove = true;
    expect(takeResumeMarker({ fs, now: () => NOW, path: P }).entries).toEqual([]);
  });

  it('drops duplicate and invalid entries', () => {
    const fs = memFs(marker({ sessions: [{ id: A, chain: 1 }, { id: A, chain: 2 }, { id: '../x', chain: 1 }, { id: B, chain: 0 }, null, { id: C, chain: 3 }] }));
    expect(takeResumeMarker({ fs, now: () => NOW, path: P }).entries).toEqual([{ id: A, chain: 1 }, { id: C, chain: 3 }]);
  });
});

describe('deliverRestartResume', () => {
  const three = () => marker({ sessions: [{ id: A, chain: 1 }, { id: B, chain: 1 }, { id: C, chain: 1 }] });

  it('posts one scheduler message per entry and skips missing and archived sessions', async () => {
    const post = vi.fn((_id: string, _prompt: string, _signal: AbortSignal, _notAfter: string) => Promise.resolve(200));
    const meta = memMeta({ [A]: {}, [C]: { folder: AUTO_ARCHIVE_FOLDER } });
    const n = await deliverRestartResume({ fs: memFs(three()), meta, post, now: () => NOW, path: P });
    expect(n).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(A);
    expect(post.mock.calls[0][1]).toMatch(/^Caco server restarted\./);
  });

  it('keeps going after a refusal or a failure', async () => {
    const post = vi.fn()
      .mockReturnValueOnce(Promise.resolve(409))
      .mockReturnValueOnce(Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })))
      .mockReturnValueOnce(Promise.resolve(200));
    const meta = memMeta({ [A]: {}, [B]: {}, [C]: {} });
    expect(await deliverRestartResume({ fs: memFs(three()), meta, post: post as never, now: () => NOW, path: P })).toBe(1);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('bounds each post and passes the same instant to the route as notAfter', async () => {
    const seen: Array<{ signal: AbortSignal; notAfter: string }> = [];
    const post = vi.fn((_id: string, _p: string, signal: AbortSignal, notAfter: string) => { seen.push({ signal, notAfter }); return Promise.resolve(200); });
    await deliverRestartResume({ fs: memFs(marker()), meta: memMeta({ [A]: {} }), post, now: () => NOW, path: P });
    expect(seen).toHaveLength(1);
    expect(seen[0].signal.aborted).toBe(false);
    expect(Date.parse(seen[0].notAfter)).toBe(NOW + RESUME_POST_TIMEOUT_MS);
  });

  it('never lets a post outlive the overall deadline or the marker age', async () => {
    const written = NOW - RESUME_MAX_AGE_MS + 5_000;
    const fresh = marker({ writtenAt: new Date(written).toISOString() });
    let notAfter = '';
    const post = vi.fn((_id: string, _p: string, _s: AbortSignal, n: string) => { notAfter = n; return Promise.resolve(200); });
    await deliverRestartResume({ fs: memFs(fresh), meta: memMeta({ [A]: {} }), post, now: () => NOW, path: P });
    expect(Date.parse(notAfter)).toBe(written + RESUME_MAX_AGE_MS);
    expect(Date.parse(notAfter) - NOW).toBeLessThanOrEqual(RESUME_DELIVERY_DEADLINE_MS);
  });

  it('drops an entry that ages past the limit during delivery', async () => {
    let t = NOW;
    const post = vi.fn(() => { t += RESUME_MAX_AGE_MS; return Promise.resolve(200); });
    const meta = memMeta({ [A]: {}, [B]: {}, [C]: {} });
    await deliverRestartResume({ fs: memFs(three()), meta, post, now: () => t, path: P });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('stops at the overall deadline', async () => {
    let t = NOW - RESUME_MAX_AGE_MS / 2;
    const fresh = marker({ writtenAt: new Date(t).toISOString(), sessions: [{ id: A, chain: 1 }, { id: B, chain: 1 }, { id: C, chain: 1 }] });
    const post = vi.fn(() => { t += RESUME_DELIVERY_DEADLINE_MS + 1; return Promise.resolve(200); });
    const meta = memMeta({ [A]: {}, [B]: {}, [C]: {} });
    await deliverRestartResume({ fs: memFs(fresh), meta, post, now: () => t, path: P });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('never throws', async () => {
    const fs = memFs(marker());
    fs.read = () => { throw new Error('boom'); };
    await expect(deliverRestartResume({ fs, meta: memMeta({}), post: vi.fn(), path: P })).resolves.toBe(0);
  });
  // spec-runaway-safety A4: typed outcomes for restart-resume.
  it('keeps an entry refused by a safety limit before posting in the marker; drops one refused after posting', async () => {
    const fs = memFs(three());
    const post = vi.fn((id: string) => Promise.resolve(id === C ? 429 : 200));
    const meta = memMeta({ [A]: {}, [B]: {}, [C]: {} });
    const n = await deliverRestartResume({ fs, meta, post, now: () => NOW, path: P, admissible: id => id !== B });
    expect(n).toBe(1);
    expect(post.mock.calls.map(c => c[0])).toEqual([A, C]);
    const kept = JSON.parse(fs.files.get(P)!);
    expect(kept.sessions).toEqual([{ id: B, chain: 1 }]);
    expect(kept.writtenAt).toBe(new Date(NOW).toISOString());
  });
});

describe('wiring', () => {
  const read = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8');

  it('delivers before the other boot-time producers', () => {
    const server = read('server.ts');
    const deliver = server.indexOf('await deliverRestartResume()');
    expect(deliver).toBeGreaterThan(0);
    expect(deliver).toBeLessThan(server.indexOf('void scanHerdsOnBoot()'));
    expect(deliver).toBeLessThan(server.indexOf('startWakeManager();'));
    expect(deliver).toBeGreaterThan(server.indexOf('listenWithFallback('));
  });

  it('restores the runaway-safety state before any boot producer (spec-runaway-safety)', () => {
    const server = read('server.ts');
    const init = server.indexOf('initRunawaySafety(');
    expect(init).toBeGreaterThan(0);
    expect(init).toBeLessThan(server.indexOf('await deliverRestartResume()'));
    expect(init).toBeLessThan(server.indexOf('void scanHerdsOnBoot()'));
    expect(init).toBeLessThan(server.indexOf('startWakeManager();'));
  });

  it('clears the chain on both human paths of the message route', () => {
    const route = read('src', 'routes', 'session-messages.ts');
    const sets = route.split('meta.lastUsedAt = new Date().toISOString();').length - 1;
    const clears = route.split('meta.restartResumeChain = undefined;').length - 1;
    expect(sets).toBe(2);
    expect(clears).toBe(2);
  });
});
