/**
 * Restart resume (spec-restart-resume): a session that calls restart_server with
 * resume: true gets one scheduler message after the new server is listening.
 *
 * State crosses the process boundary in one marker file, written by the old
 * server once every turn is idle and taken (read, then deleted) by the new one
 * before anything is sent. Delete-before-send is what makes delivery at most
 * once; a marker that cannot be deleted delivers nothing.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  AUTO_ARCHIVE_FOLDER, RESUME_DELIVERY_DEADLINE_MS, RESUME_MAX_AGE_MS, RESUME_MAX_CHAIN,
  RESUME_POST_TIMEOUT_MS, RESUME_PROMPT, SERVER_URL,
} from './config.js';
import { STORAGE_ROOT } from './storage-paths.js';
import { getSessionMeta, updateSessionMeta } from './storage.js';
import type { SessionMeta } from './session-meta-store.js';
import { wouldAdmitAuto } from './dispatch-admission.js';

export const RESUME_MARKER_FILE = join(STORAGE_ROOT, 'restart-resume.json');
export const RESUME_MAX_SESSIONS = 20;
const FUTURE_SKEW_MS = 60_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export interface ResumeEntry { id: string; chain: number }
interface ResumeMarker { version: 1; writtenAt: string; fromPid: number; sessions: ResumeEntry[] }

export interface ResumeFs {
  read(path: string): string;
  /** Atomic replace. */
  write(path: string, data: string): void;
  remove(path: string): void;
}

export interface ResumeMeta {
  get(id: string): Pick<SessionMeta, 'restartResumeChain' | 'folder'> | undefined;
  /** False when the meta could not be written. */
  setChain(id: string, chain: number): boolean;
}

const realFs: ResumeFs = {
  read: path => readFileSync(path, 'utf8'),
  write: (path, data) => {
    mkdirSync(STORAGE_ROOT, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  },
  remove: path => unlinkSync(path),
};

const realMeta: ResumeMeta = {
  get: id => getSessionMeta(id),
  setChain: (id, chain) => updateSessionMeta(id, m => { m.restartResumeChain = chain; }, { createIfMissing: false }),
};

function log(msg: string): void {
  console.log(`[RESTART-RESUME] ${msg}`);
}

export function isResumableId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID.test(id);
}

/** The chain a resume for this session would have, and whether the cap refuses it. */
export function nextChain(id: string, meta: ResumeMeta = realMeta): { chain: number; blocked: boolean } {
  const chain = (meta.get(id)?.restartResumeChain ?? 0) + 1;
  return { chain, blocked: chain > RESUME_MAX_CHAIN };
}

/**
 * Write the marker for these sessions. Each session's chain is persisted to its
 * meta first; a session whose meta cannot be written, or that is at the cap, is
 * left out. Returns the entries written (none written means no file).
 */
export function writeResumeMarker(
  ids: readonly string[],
  deps: { fs?: ResumeFs; meta?: ResumeMeta; now?: () => number; pid?: number; path?: string } = {},
): ResumeEntry[] {
  const fs = deps.fs ?? realFs;
  const meta = deps.meta ?? realMeta;
  const unique = [...new Set(ids.filter(isResumableId))];
  if (unique.length > RESUME_MAX_SESSIONS) log(`Dropping ${unique.length - RESUME_MAX_SESSIONS} resume request(s) over the limit`);
  const entries: ResumeEntry[] = [];
  for (const id of unique.slice(0, RESUME_MAX_SESSIONS)) {
    if (!meta.get(id)) { log(`Skipping ${id.slice(0, 8)}: no session meta`); continue; }
    const { chain, blocked } = nextChain(id, meta);
    if (blocked) { log(`Skipping ${id.slice(0, 8)}: ${RESUME_MAX_CHAIN} resumes in a row without a human message`); continue; }
    let recorded = false;
    try { recorded = meta.setChain(id, chain); } catch { recorded = false; }
    if (!recorded) { log(`Skipping ${id.slice(0, 8)}: could not record the resume chain`); continue; }
    entries.push({ id, chain });
  }
  if (entries.length === 0) return [];
  const marker: ResumeMarker = {
    version: 1,
    writtenAt: new Date((deps.now ?? Date.now)()).toISOString(),
    fromPid: deps.pid ?? process.pid,
    sessions: entries,
  };
  fs.write(deps.path ?? RESUME_MARKER_FILE, JSON.stringify(marker));
  log(`Wrote resume marker for ${entries.length} session(s)`);
  return entries;
}

export interface TakenMarker { writtenAtMs: number; entries: ResumeEntry[] }

/** Read and delete the marker. Never throws; anything unusable yields no entries. */
export function takeResumeMarker(
  deps: { fs?: ResumeFs; now?: () => number; path?: string } = {},
): TakenMarker {
  const fs = deps.fs ?? realFs;
  const path = deps.path ?? RESUME_MARKER_FILE;
  const none: TakenMarker = { writtenAtMs: 0, entries: [] };
  let raw: string;
  try {
    raw = fs.read(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log(`Could not read resume marker: ${(err as Error)?.name ?? 'error'}`);
    return none;
  }
  try {
    fs.remove(path);
  } catch (err) {
    // Fail closed: a marker that stays would replay on every boot.
    log(`Could not delete resume marker (${(err as Error)?.name ?? 'error'}); delivering nothing`);
    return none;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { log('Malformed resume marker dropped'); return none; }
  const m = parsed as Partial<ResumeMarker> | null;
  if (!m || m.version !== 1 || typeof m.writtenAt !== 'string' || !Array.isArray(m.sessions)) {
    log('Unrecognized resume marker dropped');
    return none;
  }
  const writtenAtMs = Date.parse(m.writtenAt);
  const now = (deps.now ?? Date.now)();
  if (!Number.isFinite(writtenAtMs) || now - writtenAtMs > RESUME_MAX_AGE_MS || writtenAtMs - now > FUTURE_SKEW_MS) {
    log('Stale resume marker dropped');
    return none;
  }
  const seen = new Set<string>();
  const entries: ResumeEntry[] = [];
  for (const s of m.sessions.slice(0, RESUME_MAX_SESSIONS)) {
    const e = s as Partial<ResumeEntry> | null;
    if (!e || !isResumableId(e.id) || seen.has(e.id)) continue;
    if (typeof e.chain !== 'number' || !Number.isSafeInteger(e.chain) || e.chain < 1) continue;
    seen.add(e.id);
    entries.push({ id: e.id, chain: e.chain });
  }
  return { writtenAtMs, entries };
}

export type ResumePost = (id: string, prompt: string, signal: AbortSignal, notAfter: string) => Promise<number>;

const realPost: ResumePost = async (id, prompt, signal, notAfter) => {
  const res = await fetch(`${SERVER_URL}/api/sessions/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, source: 'scheduler', scheduleSlug: 'restart', notAfter }),
    signal,
  });
  return res.status;
};

/**
 * Deliver any pending resume. Run after listen() and before the other boot-time
 * producers (herd scan, wakes) so a resume target is claimed first. Bounded in
 * time and never throws, so boot always continues.
 */
export async function deliverRestartResume(
  deps: { fs?: ResumeFs; meta?: ResumeMeta; post?: ResumePost; now?: () => number; path?: string; admissible?: (id: string) => boolean } = {},
): Promise<number> {
  const now = deps.now ?? Date.now;
  const meta = deps.meta ?? realMeta;
  const post = deps.post ?? realPost;
  const admissible = deps.admissible ?? wouldAdmitAuto;
  let delivered = 0;
  // Refused by a runaway-safety limit before posting: kept in the marker for a
  // later restart (spec-runaway-safety), still bounded by the marker's age.
  const kept: ResumeEntry[] = [];
  let keptWrittenAt = 0;
  try {
    const { writtenAtMs, entries } = takeResumeMarker({ fs: deps.fs, now, path: deps.path });
    keptWrittenAt = writtenAtMs;
    const deadline = now() + RESUME_DELIVERY_DEADLINE_MS;
    const expiry = writtenAtMs + RESUME_MAX_AGE_MS;
    for (const e of entries) {
      const short = e.id.slice(0, 8);
      const t = now();
      if (t >= deadline) { log('Delivery deadline passed; dropping the rest'); break; }
      if (t >= expiry) { log(`Skipping ${short}: marker too old`); continue; }
      // Each send is bounded by the overall deadline and the marker's age; the
      // route enforces the same instant, so a late admission cannot start a turn.
      const until = Math.min(t + RESUME_POST_TIMEOUT_MS, deadline, expiry);
      const m = meta.get(e.id);
      if (!m) { log(`Skipping ${short}: session not found`); continue; }
      if (m.folder === AUTO_ARCHIVE_FOLDER) { log(`Skipping ${short}: in auto-archive`); continue; }
      if (!admissible(e.id)) { log(`Holding ${short}: refused by a safety limit; kept for a later restart`); kept.push(e); continue; }
      try {
        const status = await post(e.id, RESUME_PROMPT, AbortSignal.timeout(Math.max(1, until - t)), new Date(until).toISOString());
        if (status >= 200 && status < 300) { delivered++; log(`Resumed ${short}`); }
        else if (status === 429 || status === 503) log(`Resume of ${short} dropped: refused by a safety limit (HTTP ${status})`);
        else log(`Resume of ${short} refused: HTTP ${status}`);
      } catch (err) {
        log(`Resume of ${short} failed: ${(err as Error)?.name ?? 'error'}`);
      }
    }
  } catch (err) {
    log(`Resume delivery error: ${(err as Error)?.name ?? 'error'}`);
  }
  if (kept.length > 0) {
    try {
      const marker: ResumeMarker = { version: 1, writtenAt: new Date(keptWrittenAt).toISOString(), fromPid: process.pid, sessions: kept };
      (deps.fs ?? realFs).write(deps.path ?? RESUME_MARKER_FILE, JSON.stringify(marker));
    } catch (err) {
      log(`Could not keep held resumes: ${(err as Error)?.name ?? 'error'}`);
    }
  }
  return delivered;
}
