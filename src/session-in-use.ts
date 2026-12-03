/**
 * Sessions open in another app (spec-session-in-use).
 *
 * The refusal error thrown by SessionManager's attach check, the message text
 * the routes return, and the one-use take-over tokens a human send presents to
 * attach a session another app holds.
 */

import { randomUUID } from 'crypto';

/** Who asked for a cold attach. Only `send` may take over, and only with a token. */
export type AttachIntent = 'view' | 'send' | 'automation';

/** `client_name` Caco writes for sessions it creates. */
export const CACO_CLIENT_NAME = 'sdk';
export const VSCODE_CLIENT_NAME = 'vscode-agent-host';
export const CLI_CLIENT_NAME = 'github/cli';
/** Folder a root VS Code session is filed into once, on first sighting. */
export const VSCODE_FOLDER = 'VS Code';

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
const tokens = new Map<string, { sessionId: string; expiresAt: number }>();

/** Mint a one-use take-over token bound to a session, valid two minutes. */
export function mintTakeoverToken(sessionId: string, now = Date.now()): string {
  for (const [t, v] of tokens) if (v.expiresAt <= now) tokens.delete(t);
  const token = randomUUID();
  tokens.set(token, { sessionId, expiresAt: now + TOKEN_TTL_MS });
  return token;
}

/** Atomically consume a token. False for missing, expired, reused, or other-session tokens. */
export function consumeTakeoverToken(sessionId: string, token: unknown, now = Date.now()): boolean {
  if (typeof token !== 'string' || !token) return false;
  const entry = tokens.get(token);
  if (!entry) return false;
  if (entry.sessionId !== sessionId) return false;
  tokens.delete(token);
  return entry.expiresAt > now;
}

/** Test hook. */
export function clearTakeoverTokens(): void {
  tokens.clear();
}

/** cpSync filter for session transfer: a runtime lock (`inuse.*`) never travels. */
export function excludeRuntimeLocks(src: string): boolean {
  return !/^inuse\./i.test(src.split(/[\\/]/).pop() ?? '');
}
