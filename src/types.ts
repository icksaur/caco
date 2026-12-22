/**
 * Shared types for Caco
 */

import type { AttachIntent } from './session-in-use.js';

export interface ModelInfo {
  id: string;
  name: string;
  cost: number;
}

export interface UserPreferences {
  lastCwd: string;
  lastModel: string;
  lastSessionId: string | null;
  /** Auto-continuation (spec-enable-tools-autocontinue): when a dispatch reveals
   *  tools via caco_enable_tools, Caco auto-sends one follow-up so the tools are
   *  usable. Default on; set false to require a manual message instead. */
  autoContinueEnabled?: boolean;
  /** Comms guard (spec-comms-guard): deny tools that send human-facing
   *  communication in turns the user did not start (`unattended`, default), in
   *  every turn (`always`), or never (`off`). */
  commsGuard?: 'unattended' | 'always' | 'off';
  /** Replaces the default guarded tool-name patterns when set and non-empty. */
  commsGuardPatterns?: string[];
  /** New sessions on expensive-to-rebuild models start capped at this share of the
   *  window (spec-new-session-context-cap). 0 = off; absent = 0.4. */
  contextWindowDefault?: number;
}

export interface SessionCacheEntry {
  cwd: string;
  summary: string | null;
  createdAt?: string;
  lastActiveAt?: string;
}

export interface OutputEntry {
  content: string;
  language: string;
  createdAt: number;
}


export interface SessionListItem {
  id: string;
  summary: string | null;
  age: string;
  isActive: boolean;
  lastActiveAt?: string;
  folder?: string;
}

export interface SystemMessage {
  mode: 'replace' | 'append';
  content: string;
}

/**
 * A section override in the SDK's `customize` system-message mode. Keys are
 * section ids; unmentioned sections are preserved.
 */
export interface SdkSectionOverride {
  action: 'replace' | 'remove';
  content?: string;
}

/**
 * The shape actually sent to the SDK. Caco's `SystemMessage` states intent;
 * `toSdkSystemMessage` translates it to this. Never build one by hand at a call
 * site — `mode: 'replace'` here also discards the SDK's `custom_instructions`
 * section, which is where AGENTS.md and the user's global instructions live.
 */
export type SdkSystemMessage =
  | { mode: 'append'; content: string }
  | { mode: 'customize'; sections: Record<string, SdkSectionOverride> };

export interface SessionConfig {
  model?: string;
  streaming?: boolean;
  systemMessage?: SystemMessage;
  toolFactory?: ToolFactory;
  excludedTools?: string[];
}

export interface CreateConfig {
  model?: string;
  systemMessage?: SystemMessage;
  toolFactory: ToolFactory;
  excludedTools?: string[];
  /** Open-Plugins directories for the new session (spec-plugin-directories). Absolute +
   *  already normalized by the caller (the create route owns validation + meta persistence). */
  pluginDirectories?: string[];
  /** Internal (spec-enable-tools-config-freshness cf-reload): a VALIDATED mcp-config
   *  snapshot to use verbatim instead of re-reading disk. Absent ⇒ re-read via
   *  `loadMcpServers()` (default). A concrete map ⇒ use it. `null` ⇒ validated "no
   *  servers" (distinct from absent — passes undefined to the SDK, never a re-read). Closes
   *  the reload TOCTOU (server set fixed at validation time). */
  mcpServersOverride?: Record<string, unknown> | null;
  /** A NEW session (not a reopen) on an expensive-to-rebuild model starts with a
   *  context budget of this share of the window (spec-new-session-context-cap).
   *  Set only by SessionState.ensureSession; absent or 0 means no default cap. */
  newSessionCapFraction?: number;
}

export interface ResumeConfig {
  toolFactory: ToolFactory;
  excludedTools?: string[];
  /** Internal: override the persisted model (used by cross-provider switch recreate). */
  modelOverride?: string;
  /** Internal: this resume RECREATES a currently/recently-active session (model switch,
   *  context-budget change) rather than opening a cold one. Suppresses cold-resume
   *  auto-defer (Phase C2) so a warm working session is never silently shrunk — the
   *  "warm/model-switch never auto-mutated" invariant. Genuine user cold-opens (the route
   *  resume paths) leave it unset. */
  warmRecreate?: boolean;
  /** Internal (spec-enable-tools-config-freshness cf-reload): a VALIDATED mcp-config
   *  snapshot to use verbatim instead of re-reading disk. Absent ⇒ re-read via
   *  `loadMcpServers()` (default; every non-reload caller). A concrete map ⇒ use it.
   *  `null` ⇒ validated "no servers" (distinct from absent). Closes the reload TOCTOU. */
  mcpServersOverride?: Record<string, unknown> | null;
  /** Who asked for a cold attach (spec-session-in-use). Absent = `automation`, which
   *  never takes over a session another app holds. */
  intent?: AttachIntent;
  /** Human send only: the request's take-over token. Validated and reserved under
   *  the session's resume lock before the SDK is touched, and consumed only when it
   *  turns an otherwise refused attach into an admitted one. */
  takeover?: string;
}

export interface ResumeResult {
  sessionId: string;
  /** If set, the original CWD was missing and this fallback was used */
  usedFallbackCwd?: string;
  /** If set, session was auto-repaired before resuming */
  repairMessage?: string;
  /** Set by switchSession when the session is open in another app: it is selected
   *  for viewing but not attached (spec-session-in-use). */
  heldElsewhere?: { client?: string };
}

export interface SessionIdRef {
  id: string;
}

export type ToolFactory = (sessionCwd: string, sessionRef: SessionIdRef) => unknown[];

export interface SessionStateConfig {
  toolFactory: ToolFactory;
  excludedTools?: string[];
}

export interface SessionResponse {
  sessionId: string | null;
  cwd: string;
  isActive: boolean;
  hasMessages: boolean;
}

export interface CopilotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  createSession(config: SessionConfig): Promise<CopilotSession>;
  resumeSession(sessionId: string, config?: SessionConfig): Promise<CopilotSession>;
}

export interface CopilotSession {
  sessionId: string;
  send(options: SendOptions): AsyncIterable<SessionEvent>;
}

export interface SendOptions {
  prompt: string;
  attachments?: Attachment[];
  mode?: string;
}

export interface Attachment {
  type: 'file' | 'image';
  path: string;
}

export interface SessionEvent {
  type: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OEmbedProvider {
  name: string;
  patterns: RegExp[];
  endpoint: string;
  format?: string;
}

export interface OEmbedResponse {
  type: string;
  html?: string;
  title?: string;
  thumbnail_url?: string;
  provider_name?: string;
  [key: string]: unknown;
}

export interface OEmbedOptions {
  maxwidth?: number;
  maxheight?: number;
}
