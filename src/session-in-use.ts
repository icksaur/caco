/**
 * Sessions open in another app (spec-session-in-use).
 *
 * The refusal error thrown by SessionManager's attach check, the message text
 * the routes return, and the one-use take-over tokens a human send presents to
 * attach a session another app holds.
 */

import { randomUUID } from 'crypto';
import { cpSync } from 'fs';

/** Who asked for a cold attach. Only `send` may take over, and only with a token. */
export type AttachIntent = 'view' | 'send' | 'automation';

/** `client_name` Caco writes for sessions it creates. */
export const CACO_CLIENT_NAME = 'sdk';
export const VSCODE_CLIENT_NAME = 'vscode-agent-host';
export const CLI_CLIENT_NAME = 'github/cli';
/** Folder a root VS Code session is filed into once, on first sighting. */
export const VSCODE_FOLDER = 'VS Code';
/** Folder a root Copilot CLI session is filed into once, on first sighting. */
export const CLI_FOLDER = 'Copilot CLI';
/** Client folder by `client_name`. */
export const CLIENT_FOLDERS: Readonly<Record<string, string>> = {
  [VSCODE_CLIENT_NAME]: VSCODE_FOLDER,
  [CLI_CLIENT_NAME]: CLI_FOLDER,
};

export class SessionInUseError extends Error {
  readonly code = 'SESSION_IN_USE';
  readonly client?: string;

  constructor(client?: string) {
    super(sessionInUseMessage(client));
    this.name = 'SessionInUseError';
    this.client = client;
  }
}

/** Display name for a runtime client name: `VS Code`, `CLI`, else the raw name (max 16). */
export function clientLabel(clientName: string): string {
  if (clientName === VSCODE_CLIENT_NAME) return 'VS Code';
  if (clientName === CLI_CLIENT_NAME) return 'CLI';
  return clientName.slice(0, 16);
}

export function sessionInUseMessage(client?: string): string {
  return `This session is open in another app${appSuffix(client)}. Caco did not send your message. `
    + 'Close it there, or send again to take it over in Caco.';
}

/** Notice shown when a held session is opened for viewing. */
export function sessionHeldViewMessage(client?: string): string {
  return `This session is open in another app${appSuffix(client)}. Caco is showing its history but has not attached it. `
    + 'Close it there before sending, or send twice to take it over in Caco.';
}

function appSuffix(client?: string): string {
  return client ? ` (${clientLabel(client)})` : '';
}

const TOKEN_TTL_MS = 2 * 60_000;
const tokens = new Map<string, { sessionId: string; expiresAt: number; reserved?: boolean }>();

/** Mint a one-use take-over token bound to a session, valid two minutes. */
export function mintTakeoverToken(sessionId: string, now = Date.now()): string {
  for (const [t, v] of tokens) if (v.expiresAt <= now && !v.reserved) tokens.delete(t);
  const token = randomUUID();
  tokens.set(token, { sessionId, expiresAt: now + TOKEN_TTL_MS });
  return token;
}

/** Whether a token could take over this session now: present, bound to it, not
 *  expired, and not reserved by another in-flight attach. Does not consume. */
export function isTakeoverTokenValid(sessionId: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || !token) return false;
  const entry = tokens.get(token);
  return !!entry && entry.sessionId === sessionId && !entry.reserved && entry.expiresAt > now;
}

/** A token held by one attach: `commit` consumes it (admission), `release`
 *  returns it unused. Either is final; later calls are no-ops. */
export interface TakeoverReservation {
  commit(): void;
  release(): void;
}

/** Validate and reserve a token for one attach, under that session's resume
 *  lock. Null for missing, expired, reused, reserved, or other-session tokens. */
export function reserveTakeoverToken(sessionId: string, token: unknown, now = Date.now()): TakeoverReservation | null {
  if (!isTakeoverTokenValid(sessionId, token, now)) {
    const entry = typeof token === 'string' ? tokens.get(token) : undefined;
    if (entry && !entry.reserved && entry.expiresAt <= now) tokens.delete(token as string);
    return null;
  }
  const key = token as string;
  const entry = tokens.get(key)!;
  entry.reserved = true;
  let done = false;
  return {
    commit: () => { if (done) return; done = true; tokens.delete(key); },
    release: () => { if (done) return; done = true; entry.reserved = false; },
  };
}

/** Atomically consume a token. False for missing, expired, reused, reserved, or other-session tokens. */
export function consumeTakeoverToken(sessionId: string, token: unknown, now = Date.now()): boolean {
  const reservation = reserveTakeoverToken(sessionId, token, now);
  if (!reservation) return false;
  reservation.commit();
  return true;
}

/** Test hook. */
export function clearTakeoverTokens(): void {
  tokens.clear();
}

/** cpSync filter for session transfer: a runtime lock (`inuse.*`) never travels. */
export function excludeRuntimeLocks(src: string): boolean {
  return !/^inuse\./i.test(src.split(/[\\/]/).pop() ?? '');
}

/** Whether a process named by a runtime lock is running. Anything other than a
 *  clear "no such process" counts as running, so an unclear answer never frees
 *  a session. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Copy an SDK session folder without its runtime locks. Every export, archive
 *  and import of an SDK session tree goes through this one copy. */
export function copySdkSessionTree(src: string, dest: string, opts: { force?: boolean } = {}): void {
  cpSync(src, dest, { recursive: true, ...opts, filter: excludeRuntimeLocks });
}
