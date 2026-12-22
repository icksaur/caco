/**
 * Session Routes
 * 
 * API endpoints for session management:
 * - GET /api/session - Current session info (accepts ?sessionId for stateless)
 * - GET /api/sessions - List all sessions
 * - POST /api/sessions - Create new session (RESTful)
 * - POST /api/sessions/:id/resume - Switch to existing session
 * - DELETE /api/sessions/:id - Delete session
 */

import type { SessionsListWire } from '../wire/sessions-list.js';
import { Router, Request, Response } from 'express';
import express from 'express';
import { existsSync, statSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { sessionManager, ForkRefusedError } from '../session-manager.js';
import { sessionState } from '../session-state.js';
import { getSessionMeta, setSessionMeta, updateSessionMeta, getSessionData, setSessionData, listSessionData, isValidDataName, getPeers, mergePeers, addPeer, removePeer, getSessionOrder, type CacoPeer, type SessionKind } from '../storage.js';
import { getCurrentIntent } from '../intent-runtime.js';
import { readSessionWorkspace, searchSessionEvents, getEventVersion } from '../sdk-session-store.js';
import { rotateSessionHistory } from '../session-history-rotation.js';
import { dispatchState } from '../dispatch-state.js';
import { proxyPathFor } from '../peer-proxy.js';
import { getLastAssistantMessage } from '../session-history.js';
import { boundDelegateResponse } from '../delegate-tool.js';
import { normalizeFolder, isValidFolder } from '../folder.js';
import { AUTO_ARCHIVE_ENABLED, AUTO_ARCHIVE_FOLDER, WAKE_MAX_FAILURES, getBoundPort } from '../config.js';
import { applyFolderChange } from '../folder-transitions.js';
import { stageForArchive, archiveEligibleAt } from '../session-archive-reaper.js';
import { unobservedTracker } from '../unobserved-tracker.js';
import { normalizePluginDirectories } from '../plugin-directories.js';
import { broadcastGlobalEvent, broadcastEvent } from './websocket.js';
import { mergeContextSet, KNOWN_SET_NAMES } from '../context-tools.js';
import { DispatchHttpError, dispatchMessage } from './session-messages.js';
import { prefixMessageSource } from '../message-source.js';
import { getSessionDraft, setSessionDraft, deleteSessionDraft } from '../chat-draft-store.js';
import { modelCostSummary } from '../model-billing.js';
import { snapshot as throughputSnapshot } from '../session-throughput.js';
import { resolveAgentSelection, visibleAgents, filterSkillCommands } from '../agent-command.js';
import { skillToolEnabled } from '../tool-registry.js';
import { wakeManager } from '../wake-runtime.js';
import { summarizeWake } from '../wake-core.js';
import { sessionHeldViewMessage, copySdkSessionTree } from '../session-in-use.js';
import { breakerState } from '../dispatch-admission.js';
import { activeSafetyNotice } from '../safety-notice.js';
import { hasHumanToken } from '../human-token.js';

/** Written into an export's caco/<id>/ when the export also deletes the source
 *  (a migration). Import consumes it (spec-session-wake). */
export const WAKE_MIGRATION_MARKER = 'wake-migration.json';

/** Canonical wrapper instructing the agent to actually call its `skill` tool. Matches
 *  the SDK's own `commands.invoke` agent-prompt; used as a fallback when the SDK result
 *  omits a prompt so we never dispatch a bare slash command the agent has to guess at. */
function buildSkillPrompt(name: string, input: string): string {
  const tail = input ? ` ${input}` : '';
  return `Use the skill tool to invoke the "${name}" skill, then follow the skill's instructions to help with:${tail}`;
}

export { buildSkillPrompt };

const router = Router();

/** Byte budget for `lastResponse` on GET /state (spec-peer-session-tools). */
const STATE_REPLY_BYTES = 4096;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readGitBranch(cwd: string): string | null {
  try {
    const head = readFileSync(join(cwd, '.git', 'HEAD'), 'utf-8').trim();
    if (head.startsWith('ref: refs/heads/')) return head.slice(16);
    return head.slice(0, 8);
  } catch { return null; }
}

/** Allow cross-origin requests from localhost (for portal session transfers) */
function allowLocalhostCors(req: Request, res: Response): boolean {
  const origin = req.headers.origin;
  if (origin && /^https?:\/\/localhost(:\d+)?$/.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

export { readGitBranch, allowLocalhostCors };

router.options('/sessions/:sessionId/export', (req, res) => { allowLocalhostCors(req, res); });
router.options('/sessions/import', (req, res) => { allowLocalhostCors(req, res); });

// Peer management
router.get('/peers', (_req: Request, res: Response) => {
  // proxyPath: where the hub serves this peer (spec-portal-single-port).
  res.json(getPeers().map(p => {
    const proxyPath = proxyPathFor(p);
    return proxyPath ? { ...p, proxyPath } : p;
  }));
});

// Legacy whole-list POST: MERGE only (adds and renames, never deletes), so a
// stale portal tab cannot drop a peer. Deletion is POST /peers/remove.
router.post('/peers', (req: Request, res: Response) => {
  const peers = req.body as CacoPeer[];
  if (!Array.isArray(peers)) {
    res.status(400).json({ error: 'Expected array of {url, hostname}' });
    return;
  }
  // Only store remote peers (skip self)
  const remote = peers.filter(p => p && typeof p.url === 'string' && p.url && p.hostname && !isSelfPeerUrl(p.url));
  const { added, updated } = mergePeers(remote);
  res.json({ ok: true, count: remote.length, added, updated });
});

router.post('/peers/add', (req: Request, res: Response) => {
  const { url, name } = (req.body ?? {}) as { url?: unknown; name?: unknown };
  if (typeof url !== 'string' || (name !== undefined && typeof name !== 'string')) {
    res.status(400).json({ error: 'Expected {url, name?}' });
    return;
  }
  if (isSelfPeerUrl(url)) {
    res.status(400).json({ error: 'url is this instance' });
    return;
  }
  const r = addPeer(url, name);
  if (!r.ok) { res.status(400).json({ error: r.error }); return; }
  res.json({ ok: true, added: r.added, peer: r.peer });
});

router.post('/peers/remove', (req: Request, res: Response) => {
  const { url } = (req.body ?? {}) as { url?: unknown };
  if (typeof url !== 'string' || !url) { res.status(400).json({ error: 'Expected {url}' }); return; }
  const r = removePeer(url);
  if (!r.ok) { res.status(r.status).json({ error: r.error }); return; }
  res.json({ ok: true });
});

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Self is a loopback host on the port this server bound, which may be a fallback port. */
function isSelfPeerUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase()) && port === getBoundPort();
}

router.get('/session', async (req: Request, res: Response) => {
  const sessionId = (req.query.sessionId as string) || sessionState.activeSessionId;
  
  if (!sessionId) {
    return res.json({
      sessionId: null,
      cwd: process.cwd(),
      isActive: false,
      hasMessages: false
    });
  }
  
  const isActive = sessionManager.isActive(sessionId);
  const hasMessages = sessionManager.hasMessages(sessionId);
  const cwd = sessionManager.getSessionCwd(sessionId);
  
  res.json({
    sessionId,
    cwd: cwd || process.cwd(),
    isActive,
    hasMessages
  });
});

router.get('/sessions', async (_req: Request, res: Response) => {
  const sessions = sessionManager.list();
  const models = sessionManager.getModels();
  
  const unobservedCount = unobservedTracker.getCount();
  const wakes = new Map(wakeManager.list().map(w => [w.sessionId, w.wake]));
  for (const session of sessions) {
    // When a staged session becomes archivable, so the list can show the
    // remaining window (spec-archive-staging). Null when it is not staged or
    // when nothing will reap it, so the UI never promises a deadline that will
    // not arrive.
    session.archiveEligibleAt = AUTO_ARCHIVE_ENABLED ? archiveEligibleAt(session.sessionId) : null;
    // Self-wake summary so the sidebar can mark tracks (spec-session-wake).
    const wake = wakes.get(session.sessionId);
    session.wake = wake ? summarizeWake(wake, session.folder === AUTO_ARCHIVE_FOLDER, WAKE_MAX_FAILURES) : null;
  }

  // Fetch peer sessions (non-blocking, best-effort)
  const peers = getPeers();
  const peerSessions: SessionsListWire<unknown>['peers'] = {};
  if (peers.length > 0) {
    const results = await Promise.allSettled(
      peers.map(async (peer) => {
        const r = await fetch(`${peer.url}/api/sessions`, { signal: AbortSignal.timeout(3000) });
        if (!r.ok) return null;
        return { peer, data: await r.json() };
      })
    );
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        const { peer, data } = result.value;
        // Peer compat: handle both flat sessions and legacy grouped format
        const peerList: unknown[] = data.sessions || Object.values(data.grouped || {}).flat();
        peerSessions[`${peer.hostname} (${peer.url})`] = peerList;
      }
    }
  }
  
  const body: SessionsListWire<typeof sessions[number]> = {
    activeSessionId: sessionState.activeSessionId,
    currentCwd: process.cwd(),
    sessions,
    sessionOrder: getSessionOrder(),
    unobservedCount,
    peers: peerSessions,
    models: models.map(m => {
      const s = modelCostSummary(m);
      return { id: m.id, name: m.name, cost: s.multiplier, priceCategory: s.priceCategory, category: s.category, inputPerMtok: s.inputPerMtok, outputPerMtok: s.outputPerMtok, cachePerMtok: s.cachePerMtok, contextWindow: s.contextWindow, supportsReasoningEffort: m.capabilities?.supports?.reasoningEffort ?? false, supportedReasoningEfforts: m.supportedReasoningEfforts, defaultReasoningEffort: m.defaultReasoningEffort };
    }),
  };
  res.json(body);
});

router.get('/sessions/search', (req: Request, res: Response) => {
  const query = (req.query.q as string || '').trim();
  if (!query) { res.json({ results: [] }); return; }

  const sessions = sessionManager.list();
  const results: Array<{
    sessionId: string;
    name: string;
    cwd: string | null;
    matchCount: number;
    matches: Array<{ snippet: string; matchStart: number; matchEnd: number; eventType: string; timestamp?: string }>;
  }> = [];

  for (const s of sessions) {
    if (!s.cwd) continue;
    const events = searchSessionEvents(s.sessionId, query);
    const totalMatches = events.totalMatches;
    if (totalMatches > 0) {
      const matches = [...events.matches];
      results.push({
        sessionId: s.sessionId,
        name: s.name || s.sessionId.slice(0, 8),
        cwd: s.cwd,
        matchCount: totalMatches,
        matches,
      });
    }
  }

  results.sort((a, b) => {
    if (a.matchCount !== b.matchCount) return b.matchCount - a.matchCount;
    const aMeta = getSessionMeta(a.sessionId);
    const bMeta = getSessionMeta(b.sessionId);
    const aTime = aMeta?.lastUsedAt ? new Date(aMeta.lastUsedAt).getTime() : 0;
    const bTime = bMeta?.lastUsedAt ? new Date(bMeta.lastUsedAt).getTime() : 0;
    return bTime - aTime;
  });
  res.json({ results, query });
});

router.post('/sessions', async (req: Request, res: Response) => {
  const { cwd, model, description, parentSessionId, kind, pluginDirectories } = req.body as { cwd?: string; model?: string; description?: string; parentSessionId?: string; kind?: SessionKind; pluginDirectories?: string[] };
  const clientId = req.headers['x-client-id'] as string | undefined;
  
  const sessionCwd = cwd || process.cwd();
  
  // Validate path
  if (!existsSync(sessionCwd)) {
    return res.status(400).json({ error: `Path does not exist: ${sessionCwd}` });
  }
  if (!statSync(sessionCwd).isDirectory()) {
    return res.status(400).json({ error: `Path is not a directory: ${sessionCwd}` });
  }

  // The create route is the SINGLE owner of create-time plugin-directory validation and
  // persistence (spec-plugin-directories): it normalizes once, passes the result to the SDK
  // create AND stamps the same list into the new session's meta below, so the very first
  // resume re-applies it. `create()` itself never writes this field.
  let normalizedPluginDirs: string[] | undefined;
  let pluginWarnings: string[] = [];
  if (pluginDirectories !== undefined) {
    if (!Array.isArray(pluginDirectories) || pluginDirectories.some(d => typeof d !== 'string')) {
      return res.status(400).json({ error: 'pluginDirectories must be an array of strings' });
    }
    try {
      const result = normalizePluginDirectories(sessionCwd, pluginDirectories);
      normalizedPluginDirs = result.directories;
      pluginWarnings = result.warnings;
    } catch (e) {
      return res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
  
  try {
    // Create new session (forces new, ignoring any existing active session)
    const sessionId = await sessionState.ensureSession(model, true, sessionCwd, clientId, normalizedPluginDirs);
    const actualCwd = sessionManager.getSessionCwd(sessionId);
    
    // Set metadata
    const resolvedKind: SessionKind = kind ?? (parentSessionId ? 'agent' : 'interactive');
    updateSessionMeta(sessionId, meta => {
      meta.kind = resolvedKind;
      if (description) meta.name = description;
      if (parentSessionId) meta.parentSessionId = parentSessionId;
      if (normalizedPluginDirs?.length) meta.pluginDirectories = normalizedPluginDirs;
    });
    
    // Broadcast session list change for all clients to refresh
    broadcastGlobalEvent({ 
      type: 'session.listChanged', 
      data: { reason: 'created', sessionId } 
    });
    
    res.json({ 
      sessionId, 
      cwd: actualCwd || sessionCwd,
      model: model || 'default',
      // spec-new-session-context-cap: lets the client show the new cap at once.
      contextBudgetTokens: getSessionMeta(sessionId)?.contextBudgetTokens ?? null,
      ...(normalizedPluginDirs?.length && { pluginDirectories: normalizedPluginDirs }),
      ...(pluginWarnings.length && { pluginWarnings })
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: message });
  }
});

router.post('/sessions/:sessionId/resume', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const clientId = req.headers['x-client-id'] as string | undefined;
  const t0 = performance.now();

  try {
    const tSwitch0 = performance.now();
    const result = await sessionState.switchSession(sessionId, clientId);
    const tSwitch = performance.now() - tSwitch0;
    const cwd = sessionManager.getSessionCwd(result.sessionId) || sessionState.preferences.lastCwd;
    const isBusy = sessionManager.isBusy(result.sessionId);
    const model = sessionManager.getSessionModel(result.sessionId);
    
    const hasGit = !!(cwd && existsSync(join(cwd, '.git')));
    const gitBranch = hasGit && cwd ? readGitBranch(cwd) : null;
    const meta = getSessionMeta(result.sessionId);
    
    res.json({ 
      success: true, 
      sessionId: result.sessionId, 
      cwd, 
      isBusy,
      model,
      hasGit,
      gitBranch,
      name: meta?.name || null,
      kind: meta?.kind || 'interactive',
      currentIntent: getCurrentIntent(result.sessionId, meta ?? undefined) || null,
      cwdFallback: result.usedFallbackCwd,
      repairMessage: result.repairMessage || null,
      responseOptions: meta?.responseOptions || null,
      contextBudgetTokens: meta?.contextBudgetTokens ?? null,
      pluginDirectories: meta?.pluginDirectories ?? [],
      reasoningEffort: meta?.reasoningEffort ?? null,
      activeApplet: meta?.activeApplet || null,
      appletParams: meta?.appletParams || null,
      appletPanelVisible: meta?.appletPanelVisible ?? true,
      throughput: throughputSnapshot(result.sessionId),
      eventVersion: getEventVersion(result.sessionId),
      // Runaway safety (spec-runaway-safety): replayed in the chat, and the
      // instance breaker for the reconnect payload.
      safetyNotice: activeSafetyNotice(meta?.safetyNotice) ?? null,
      costBreaker: breakerState(),
      ...(result.heldElsewhere && {
        heldElsewhere: { ...result.heldElsewhere, message: sessionHeldViewMessage(result.heldElsewhere.client) },
      }),
    });
    const tTotal = performance.now() - t0;
    console.log(`[PERF] resume ${sessionId.slice(0, 8)} switchSession=${tSwitch.toFixed(1)}ms total=${tTotal.toFixed(1)}ms`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: message });
  }
});

router.post('/sessions/:sessionId/rotate', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;

  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  try {
    const result = await rotateSessionHistory(sessionId);
    if (result.ok) {
      res.json({ success: true, ...result });
    } else {
      res.status(409).json({ success: false, ...result });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(409).json({ success: false, reason: 'refused', error: message });
  }
});

router.get('/sessions/:sessionId/agents', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;

  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  try {
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, sessionState.getSessionConfig());
    }
    const agents = visibleAgents(await sessionManager.listAgents(sessionId));
    res.json({ agents });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: `Failed to list agents: ${message}` });
  }
});

router.post('/sessions/:sessionId/agent-select', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const { input } = req.body as { input?: string };

  if (!input?.trim()) {
    res.status(400).json({ error: 'input is required' });
    return;
  }
  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }
  if (sessionManager.isBusy(sessionId)) {
    res.status(409).json({ error: 'Session is busy processing another message', code: 'SESSION_BUSY' });
    return;
  }

  try {
    // The agent list is session/cwd-scoped, so resolve against the live list (the
    // session must be active to list/select). `/agent <name>` SELECTS only — no prompt,
    // no turn; the agent stays active for the user's next message (CLI semantics).
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, sessionState.getSessionConfig());
    }
    const agents = visibleAgents(await sessionManager.listAgents(sessionId));
    const resolution = resolveAgentSelection(agents, input);
    if (!resolution.ok) {
      res.status(resolution.status).json({ error: resolution.error });
      return;
    }

    const agent = await sessionManager.selectAgent(sessionId, resolution.agentId);
    broadcastEvent(sessionId, {
      type: 'caco.agent_selected',
      data: { agentId: agent.id, displayName: agent.displayName },
    });

    updateSessionMeta(sessionId, meta => { meta.lastUsedAt = new Date().toISOString(); }, { createIfMissing: false });
    res.json({ ok: true, sessionId, agentId: agent.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: message });
  }
});

router.get('/sessions/:sessionId/skills', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;

  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  try {
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, sessionState.getSessionConfig());
    }
    const skills = filterSkillCommands(await sessionManager.listCommands(sessionId));
    res.json({ skills });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: `Failed to list skills: ${message}` });
  }
});

router.post('/sessions/:sessionId/skill-invoke', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const requestId = (req.headers['x-request-id'] as string) || `skill-${Date.now().toString(36)}`;
  const { name, input, origin } = req.body as { name?: string; input?: string; origin?: unknown };

  if (!name?.trim()) {
    res.status(400).json({ error: 'name is required' });
    return;
  }
  if (!skillToolEnabled()) {
    res.status(400).json({ error: 'The skill tool is disabled in this Caco instance; skills cannot run' });
    return;
  }
  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }
  if (sessionManager.isBusy(sessionId)) {
    res.status(409).json({ error: 'Session is busy processing another message', code: 'SESSION_BUSY' });
    return;
  }

  try {
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, sessionState.getSessionConfig());
    }
    const skills = filterSkillCommands(await sessionManager.listCommands(sessionId));
    if (!skills.some(s => s.name === name)) {
      res.status(404).json({ error: `Skill not found: ${name}` });
      return;
    }

    const trimmedInput = input?.trim() ?? '';
    const result = await sessionManager.invokeCommand(sessionId, name, trimmedInput || undefined);

    if (result.kind === 'agent-prompt') {
      // The agent must be told to actually call the skill tool. Prefer the SDK's
      // canonical agent-prompt; fall back to our explicit wrapper so we never dispatch
      // a bare slash the agent has to interpret.
      const agentPrompt = typeof result.prompt === 'string' && result.prompt.trim()
        ? result.prompt
        : buildSkillPrompt(name, trimmedInput);
      // Show the actual prompt the agent received, tagged `skill` so it renders as a
      // purple system-produced message (transparent, not a parrot of the user's text).
      const displayPrompt = prefixMessageSource('skill', name, agentPrompt);
      await dispatchMessage(
        sessionId,
        agentPrompt,
        { requestId, needsObservation: true, displayPrompt, humanRooted: true, kind: origin === 'user' && hasHumanToken(req.headers) ? 'human' : 'auto' },
        { onEvent: (evt) => broadcastEvent(sessionId, evt) }
      );
      res.json({ ok: true, sessionId });
      return;
    }

    if (result.kind === 'text' && typeof result.text === 'string') {
      broadcastEvent(sessionId, { type: 'session.info', data: { message: result.text } });
      res.json({ ok: true, sessionId });
      return;
    }

    res.json({ ok: true, sessionId, unsupported: result.kind });
  } catch (error) {
    if (error instanceof DispatchHttpError) {
      res.status(error.status).json({ error: error.message, ...(error.code && { code: error.code }) });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: message });
  }
});

/**
 * PATCH /api/sessions/:sessionId/applet
 * Update applet params (debounced sync from navigateAppletUrlParam/updateAppletUrlParam).
 * Keeps meta.appletParams in sync with the actual URL as the user navigates within an applet.
 */
router.patch('/sessions/:sessionId/applet', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const { appletParams, panelVisible } = req.body as { appletParams?: Record<string, string>; panelVisible?: boolean };

  let appletState: 'ok' | 'no-applet' = 'no-applet';
  const persisted = updateSessionMeta(sessionId, meta => {
    // Only update if there's an active applet; otherwise ignore (no-op).
    if (!meta.activeApplet) { appletState = 'no-applet'; return; }
    appletState = 'ok';
    if (appletParams !== undefined) meta.appletParams = appletParams;
    if (panelVisible !== undefined) meta.appletPanelVisible = panelVisible;
  }, { createIfMissing: false });
  if (!persisted) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }
  if (appletState === 'no-applet') {
    res.json({ ok: true, ignored: 'no active applet' });
    return;
  }
  res.json({ ok: true });
});

/**
 * POST /api/sessions/:sessionId/fork
 * Fork a session: create a new session that inherits the parent's full
 * conversation history. Child session has fresh caco state (no roadmap,
 * notes, intent history, applet state). Inherits name (prefixed), folder,
 * model, cwd, and parentSessionId.
 */
router.post('/sessions/:sessionId/fork', async (req: Request, res: Response) => {
  const parentId = req.params.sessionId as string;
  const { toEventId, initialMessage } = req.body as { toEventId?: string; initialMessage?: string };

  if (!sessionManager.getSessionCwd(parentId)) {
    res.status(404).json({ error: `Session not found: ${parentId}` });
    return;
  }
  const parentMeta = getSessionMeta(parentId);
  if (!parentMeta) {
    res.status(404).json({ error: `Session meta not found: ${parentId}` });
    return;
  }

  let newId: string;
  let cwd: string;
  try {
    const result = await sessionManager.forkSession(parentId, toEventId);
    newId = result.sessionId;
    cwd = result.cwd;
  } catch (e) {
    // A refusal forked nothing: the parent was busy, loading, under maintenance,
    // empty, or could not be detached. It is a conflict the user can retry.
    if (e instanceof ForkRefusedError) {
      res.status(409).json({ error: e.message, code: 'FORK_REFUSED', reason: e.reason });
      return;
    }
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[FORK] SDK fork failed:', msg);
    res.status(500).json({ error: `Fork failed: ${msg}` });
    return;
  }

  try {
    const parentName = parentMeta.name || parentId.slice(0, 8);
    const childName = `[fork] ${parentName}`;
    setSessionMeta(newId, {
      name: childName,
      folder: parentMeta.folder,
      model: parentMeta.model,
      parentSessionId: parentId,
      kind: 'interactive',
      // The fork inherits the parent's context cap, never the new-session default
      // (spec-new-session-context-cap); its first resume applies it.
      ...(parentMeta.contextBudgetTokens && { contextBudgetTokens: parentMeta.contextBudgetTokens }),
    });
    broadcastGlobalEvent({ type: 'session.listChanged', data: { reason: 'forked', sessionId: newId, parentId } });

    const trimmedInitial = (initialMessage || '').trim();
    const noticeBody = [
      `You have been forked from session \`${parentId}\`.`,
      `Your new session ID is \`${newId}\`. The inherited history above belongs to the parent; from this point forward you operate independently.`,
      trimmedInitial ? `\nThe user's first message follows:\n\n${trimmedInitial}` : '',
    ].filter(Boolean).join('\n');
    const prefixed = prefixMessageSource('agent', parentId, noticeBody);
    void dispatchMessage(newId, prefixed).catch(err => {
      console.error(`[FORK] Failed to dispatch fork notice for ${newId}:`, err);
    });

    res.json({ ok: true, sessionId: newId, cwd, name: childName, model: parentMeta.model || null });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[FORK] Caco-side setup failed for orphan session ${newId} — recoverable via restart:`, msg);
    res.status(500).json({ error: `Fork partially failed (orphan ${newId}): ${msg}` });
  }
});

/**
 * POST /api/sessions/:sessionId/observe
 * Mark session as observed (user has seen the completed response)
 * Called by client when session.idle arrives while viewing that session
 */
router.post('/sessions/:sessionId/observe', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  
  // Validate session exists
  const cwd = sessionManager.getSessionCwd(sessionId);
  if (!cwd) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }
  
  // Mark as observed via tracker (handles persistence and broadcast)
  const wasUnobserved = unobservedTracker.markObserved(sessionId);
  
  res.json({ success: true, wasUnobserved, unobservedCount: unobservedTracker.getCount() });
});

router.delete('/sessions/:sessionId', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const clientId = req.headers['x-client-id'] as string | undefined;
  
  if (sessionManager.isBusy(sessionId)) {
    return res.status(400).json({ 
      error: 'Cannot archive session while it is processing',
      code: 'SESSION_BUSY'
    });
  }
  
  const wasActive = sessionId === sessionState.getActiveSessionId(clientId);
  const workspace = readSessionWorkspace(sessionId);
  const cwd = workspace?.cwd || sessionManager.getSessionCwd(sessionId) || sessionState.preferences.lastCwd || process.cwd();
  
  try {
    const { archivePath } = await sessionManager.archive(sessionId);
    
    if (wasActive) {
      await sessionState.prepareNewChat(cwd, clientId);
    }
    
    broadcastGlobalEvent({ 
      type: 'session.listChanged', 
      data: { reason: 'deleted', sessionId } 
    });
    
    res.json({ success: true, wasActive, archivePath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: message });
  }
});

/**
 * POST /api/sessions/:sessionId/stage-archive
 *
 * Stage a session for archival rather than removing it now (spec-archive-staging):
 * park it in the staging folder, where it stays visible in the session list, and
 * let the reaper archive it once it has sat there untouched past the retention
 * window. Moving it out of the folder cancels.
 *
 * Park and release are paired server-side so the browser cannot navigate between
 * them and leave a session parked but still loaded — which would never reap.
 */
router.post('/sessions/:sessionId/stage-archive', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const clientId = req.headers['x-client-id'] as string | undefined;

  const workspace = readSessionWorkspace(sessionId);
  const cwd = workspace?.cwd || sessionManager.getSessionCwd(sessionId) || sessionState.preferences.lastCwd || process.cwd();

  const result = await stageForArchive(sessionId);
  if (!result.ok) {
    // Busy is a conflict rather than a bad request: the caller is not wrong, the
    // session is momentarily unavailable and the same call will work shortly.
    const status = result.reason === 'busy' ? 409 : 404;
    res.status(status).json({
      error: result.reason === 'busy'
        ? 'Session is processing; try staging it again when it is idle.'
        : 'Session not found',
      code: result.reason === 'busy' ? 'SESSION_BUSY' : 'SESSION_NOT_FOUND',
    });
    return;
  }

  // Read the client's active session AFTER staging, not before: if the user
  // switched away while it ran, they should not be yanked into a new chat.
  const wasActive = sessionId === sessionState.getActiveSessionId(clientId);
  if (wasActive) {
    await sessionState.prepareNewChat(cwd, clientId);
  }

  broadcastGlobalEvent({ type: 'session.listChanged', data: { reason: 'staged', sessionId } });

  res.json({
    success: true,
    wasActive,
    folder: result.folder,
    stagedAt: result.stagedAt,
    // The park is durable even when the release failed; say so rather than
    // reporting a clean success the reaper cannot honour yet.
    released: result.released,
    // Absent when the reaper is disabled: no deadline exists to promise.
    eligibleAt: AUTO_ARCHIVE_ENABLED ? result.eligibleAt : null,
  });
});

/**
 * PATCH /api/sessions/:sessionId
 * Update session metadata (custom name, environment hint, context)
 */
router.patch('/sessions/:sessionId', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const { name, envHint, model, cwd: newCwd, setContext, folder, contextBudgetTokens, reasoningEffort, pluginDirectories } = req.body as { 
    name?: string; 
    envHint?: string;
    model?: string;
    cwd?: string;
    folder?: string;
    setContext?: { setName: string; items: string[]; mode?: 'replace' | 'merge' };
    contextBudgetTokens?: number | null;
    reasoningEffort?: string | null;
    pluginDirectories?: string[] | null;
  };
  
  const currentCwd = sessionManager.getSessionCwd(sessionId);
  if (!currentCwd) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  if (newCwd !== undefined) {
    const { existsSync } = await import('fs');
    if (!newCwd.trim() || !existsSync(newCwd)) {
      res.status(400).json({ error: `Directory not found: ${newCwd}` });
      return;
    }
    try {
      await sessionManager.changeCwd(sessionId, newCwd);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).json({ error: msg });
      return;
    }
  }
  
  if (folder !== undefined) {
    if (folder !== '' && folder !== '/' && folder.toLowerCase() !== 'root' && !isValidFolder(folder)) {
      res.status(400).json({ error: 'Invalid folder name: a single emoji, or only letters, numbers, space, dash, underscore. Nested paths not supported.' });
      return;
    }
    // A folder change alters auto-archive eligibility; refuse it while the reaper
    // holds this session's maintenance claim so the mid-archive snapshot can't be
    // invalidated (spec-soft-archive-folder). A rescue move-out is retried, not lost.
    if (sessionManager.isUnderMaintenance(sessionId)) {
      res.status(409).json({ error: 'Session is being archived; try again shortly.' });
      return;
    }
  }

  // Handle model change via SDK
  if (model) {
    // Reject a model change while a dispatch is in flight: the in-flight
    // request's tokens were produced by the current model, and a mid-request
    // swap would misprice the durable usage record (spec-usage-metrics).
    if (sessionManager.isBusy(sessionId)) {
      res.status(409).json({ error: 'Session busy — try again when idle', code: 'SESSION_BUSY' });
      return;
    }
    try {
      await sessionManager.setSessionModel(sessionId, model);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).json({ error: `Failed to change model: ${msg}` });
      return;
    }
  }
  
  // Handle context-window budget change via SDK (recreate session)
  if (contextBudgetTokens !== undefined) {
    if (sessionManager.isBusy(sessionId)) {
      res.status(409).json({ error: 'Session busy — try again when idle', code: 'SESSION_BUSY' });
      return;
    }
    const tokens = contextBudgetTokens;
    if (tokens !== null) {
      if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
        res.status(400).json({ error: 'contextBudgetTokens must be a positive number or null' });
        return;
      }
      const currentModel = sessionManager.getSessionModel(sessionId);
      const limits = currentModel ? sessionManager.modelTokenLimits(currentModel) : undefined;
      const w = limits?.maxPromptTokens ?? limits?.maxContextWindowTokens ?? 0;
      if (w === 0) {
        res.status(400).json({ error: 'Model context window unknown — cannot set a budget' });
        return;
      }
      if (tokens > w) {
        res.status(400).json({ error: `Budget ${tokens} exceeds the model window (${w})` });
        return;
      }
    }
    try {
      await sessionManager.setSessionContextBudget(sessionId, tokens);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).json({ error: `Failed to set context budget: ${msg}` });
      return;
    }
  }

  if (reasoningEffort !== undefined) {
    if (!sessionManager.isActive(sessionId)) {
      res.status(404).json({ error: 'Session not active' });
      return;
    }
    try {
      await sessionManager.setSessionReasoningEffort(sessionId, reasoningEffort);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).json({ error: `Failed to set reasoning effort: ${msg}` });
      return;
    }
  }
  
  // Per-session Open-Plugins directories (spec-plugin-directories). Unlike the budget/effort
  // branches this does NOT require an active session: an inactive target is persist-only and
  // applies on its next open. `null`/`[]` clears; an omitted field leaves the value untouched.
  // NOTE: like the model/cwd/budget branches above, a failure here returns early, so a PATCH
  // that ALSO carried name/folder/context leaves those unapplied. Callers send plugin changes
  // on their own PATCH (the slash command does), so this is not exercised in practice.
  let pluginResult: { changed: boolean; recreated: boolean } | undefined;
  let pluginWarnings: string[] = [];
  if (pluginDirectories !== undefined) {
    if (pluginDirectories !== null && (!Array.isArray(pluginDirectories) || pluginDirectories.some(d => typeof d !== 'string'))) {
      res.status(400).json({ error: 'pluginDirectories must be an array of strings, or null to clear' });
      return;
    }
    if (sessionManager.isBusy(sessionId)) {
      res.status(409).json({ error: 'Cannot change plugin directories while the session is working', code: 'SESSION_BUSY' });
      return;
    }
    let normalized: string[] = [];
    try {
      const result = normalizePluginDirectories(currentCwd, pluginDirectories ?? []);
      normalized = result.directories;
      pluginWarnings = result.warnings;
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
      return;
    }
    try {
      pluginResult = await sessionManager.setSessionPluginDirectories(sessionId, normalized);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(400).json({ error: msg });
      return;
    }
  }

  // updateSessionMeta re-reads meta from disk AFTER the model/budget mutations
  // above (each may have written to meta — model via syncModelCache,
  // contextBudgetTokens via the recreate), so those writes are preserved.
  // On corrupt meta it refuses rather than clobbering the user's rename/folder.
  let broadcastContext: Record<string, string[]> | undefined;
  const persisted = updateSessionMeta(sessionId, meta => {
    if (name !== undefined) meta.name = name;
    if (envHint !== undefined) meta.envHint = envHint;
    if (folder !== undefined) {
      const next = normalizeFolder(folder) || undefined;
      applyFolderChange(meta, next, Date.now());
    }

    if (setContext) {
      const { setName, items, mode = 'replace' } = setContext;
      if (!KNOWN_SET_NAMES.has(setName)) {
        console.warn(`[CONTEXT] Unknown set name: ${setName}`);
      }
      const context = (meta.context as Record<string, string[]> | undefined) ?? {};
      const merged = mergeContextSet(context[setName] ?? [], items, mode);
      broadcastContext = { ...context, [setName]: merged };
      meta.context = broadcastContext;
    }
  });
  if (!persisted) {
    res.status(409).json({ error: 'Session metadata is unreadable; refusing to overwrite it' });
    return;
  }

  if (setContext && broadcastContext) {
    broadcastEvent(sessionId, {
      type: 'caco.context',
      data: { reason: 'changed', context: broadcastContext, setName: setContext.setName }
    });
  }
  
  // Broadcast session list change if name changed (for clients to refresh)
  if (name !== undefined || folder !== undefined) {
    broadcastGlobalEvent({ 
      type: 'session.listChanged', 
      data: { reason: folder !== undefined ? 'updated' : 'renamed', sessionId } 
    });
  }

  // When cwd changed, return the new cwd + recomputed git info so the
  // client can re-render the full session status (the new dir may be a
  // different git repo than the old one).
  if (newCwd !== undefined) {
    const effectiveCwd = sessionManager.getSessionCwd(sessionId) || newCwd;
    const hasGit = !!(effectiveCwd && existsSync(join(effectiveCwd, '.git')));
    const gitBranch = hasGit ? readGitBranch(effectiveCwd) : null;
    res.json({ success: true, cwd: effectiveCwd, hasGit, gitBranch });
    return;
  }
  
  res.json({ success: true, ...(pluginResult && { pluginDirectoriesChanged: pluginResult.changed, pluginDirectoriesRecreated: pluginResult.recreated, ...(pluginWarnings.length && { pluginWarnings }) }) });
});

/**
 * POST /api/sessions/:sessionId/compact
 * Force context compaction for a session
 */
router.post('/sessions/:sessionId/compact', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;

  if (!sessionManager.isActive(sessionId)) {
    res.status(404).json({ error: 'Session not active' });
    return;
  }

  try {
    const customInstructions = typeof req.body?.customInstructions === 'string' ? req.body.customInstructions : undefined;
    const result = await sessionManager.compactSession(sessionId, customInstructions);
    res.json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(500).json({ error: `Compaction failed: ${msg}` });
  }
});

/**
 * GET /api/sessions/:sessionId/state
 * Get session state (for agent-to-agent polling, local and from peers).
 * Returns: status (busy/idle/inactive), cwd, model, the final offer, and `turn`
 * (running and last finished turn ids, spec-peer-session-tools). `?reply=1` adds
 * `lastResponse`, the bounded last assistant message.
 */
router.get('/sessions/:sessionId/state', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  
  const cwd = sessionManager.getSessionCwd(sessionId);
  if (!cwd) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }
  
  const isActive = sessionManager.isActive(sessionId);
  const isBusy = sessionManager.isBusy(sessionId);
  const meta = getSessionMeta(sessionId);
  const model = meta?.model || null;

  // The reply belongs to `turn.lastCompleted` only if no turn started or ended while
  // history was read; otherwise it is left out and the caller polls again.
  let turn = dispatchState.getTurn(sessionId);
  let lastResponse: string | undefined;
  if (req.query.reply === '1') {
    const text = await getLastAssistantMessage(sessionId);
    const after = dispatchState.getTurn(sessionId);
    if (after.active === turn.active && after.lastCompleted === turn.lastCompleted) {
      lastResponse = boundDelegateResponse(text, sessionId.slice(0, 8), STATE_REPLY_BYTES);
    }
    turn = after;
  }
  
  res.json({
    sessionId,
    status: isBusy ? 'busy' : (isActive ? 'idle' : 'inactive'),
    cwd,
    model,
    name: meta?.name || null,
    kind: meta?.kind || 'interactive',
    currentIntent: getCurrentIntent(sessionId, meta ?? undefined) || null,
    responseOptions: meta?.responseOptions || null,
    contextBudgetTokens: meta?.contextBudgetTokens ?? null,
    pluginDirectories: meta?.pluginDirectories ?? [],
    reasoningEffort: meta?.reasoningEffort ?? null,
    isActive,
    isBusy,
    turn,
    ...(lastResponse !== undefined && { lastResponse }),
  });
});

router.get('/sessions/:sessionId/throughput', (req: Request, res: Response) => {
  res.json(throughputSnapshot(req.params.sessionId as string));
});

router.get('/sessions/:sessionId/data', (req: Request, res: Response) => {
  res.json(listSessionData(req.params.sessionId as string));
});

router.get('/sessions/:sessionId/data/:name', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const name = req.params.name as string;
  if (!isValidDataName(name)) { res.status(400).json({ error: 'Invalid data name' }); return; }
  const data = getSessionData(sessionId, name);
  res.json(data || {});
});

router.put('/sessions/:sessionId/data/:name', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const name = req.params.name as string;
  if (!isValidDataName(name)) { res.status(400).json({ error: 'Invalid data name' }); return; }
  if (!setSessionData(sessionId, name, req.body)) {
    res.status(403).json({ error: `Cannot write to reserved name: ${name}` });
    return;
  }
  res.json(req.body);
});

const DRAFT_TEXT_PARSER = express.text({ type: 'text/plain', limit: '1mb' });

router.get('/sessions/:sessionId/draft', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const text = getSessionDraft(sessionId);
  // No draft is a normal answer, not an error: 204 keeps it out of the browser console.
  if (text === null) { res.status(204).end(); return; }
  res.type('text/plain; charset=utf-8').send(text);
});

router.put('/sessions/:sessionId/draft', DRAFT_TEXT_PARSER, (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const text = typeof req.body === 'string' ? req.body : '';
  const result = setSessionDraft(sessionId, text);
  if (result === 'missing-session') { res.status(404).end(); return; }
  res.status(204).end();
});

router.delete('/sessions/:sessionId/draft', (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const result = deleteSessionDraft(sessionId);
  if (result === 'missing-session') { res.status(404).end(); return; }
  res.status(204).end();
});

/**
 * GET /api/sessions/:sessionId/export
 * Export a session as a .tar.gz archive containing both SDK and Caco data.
 * Archive structure: sdk/<sessionId>/... and caco/<sessionId>/...
 * Query params:
 *   ?delete=true - Remove session after export (migration mode)
 */
router.get('/sessions/:sessionId/export', async (req: Request, res: Response) => {
  if (allowLocalhostCors(req, res)) return;
  const sessionId = req.params.sessionId as string;
  const shouldDelete = req.query.delete === 'true';

  if (!UUID_RE.test(sessionId)) {
    res.status(400).json({ error: 'Invalid session ID format' });
    return;
  }

  const sdkBase = join(homedir(), '.copilot', 'session-state');
  const cacoBase = join(homedir(), '.caco', 'sessions');

  // A migration (delete=true) must really delete, or the source and the
  // imported copy would both carry an armed wake. Refuse while busy rather than
  // export a "migration" that leaves the source behind.
  if (shouldDelete && sessionManager.isBusy(sessionId)) {
    res.status(409).json({ error: 'Session is busy; retry the move when it is idle' });
    return;
  }

  if (!existsSync(join(sdkBase, sessionId))) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  try {
    const tar = await import('tar');
    const { mkdtempSync, cpSync, rmSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');

    // Build a staging directory with the archive structure
    const staging = mkdtempSync(join(tmpdir(), 'caco-export-'));
    try {
      copySdkSessionTree(join(sdkBase, sessionId), join(staging, 'sdk', sessionId));
      if (existsSync(join(cacoBase, sessionId))) {
        cpSync(join(cacoBase, sessionId), join(staging, 'caco', sessionId), { recursive: true });
        // A migration (export + delete) keeps the session's wake armed on import;
        // a plain copy arrives paused (spec-session-wake).
        if (shouldDelete) writeFileSync(join(staging, 'caco', sessionId, WAKE_MIGRATION_MARKER), JSON.stringify({ exportedAt: new Date().toISOString() }));
      }

      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${sessionId}.caco-session.tar.gz"`);
      res.setHeader('Cache-Control', 'no-store');

      const stream = tar.create({ gzip: true, cwd: staging }, ['.']);
      stream.on('error', () => rmSync(staging, { recursive: true, force: true }));
      stream.pipe(res);

      stream.on('end', () => {
        rmSync(staging, { recursive: true, force: true });
        if (!shouldDelete) return;
        if (sessionManager.isBusy(sessionId)) {
          // Became busy while streaming (e.g. a wake fired): the delete is
          // skipped, so the archive alone owns the wake.
          wakeManager.clear(sessionId);
          console.warn(`[EXPORT] ${sessionId.slice(0, 8)} became busy during a move; kept it and cleared its wake`);
          return;
        }
        void sessionState.deleteSession(sessionId).then(() => {
          broadcastGlobalEvent({ type: 'session.listChanged', data: { reason: 'deleted', sessionId } });
        }).catch(e => console.error(`[EXPORT] Delete after export failed: ${e}`));
      });
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      res.status(500).json({ error: `Export failed: ${msg}` });
    }
  }
});

/**
 * POST /api/sessions/import
 * Import a session from a .tar.gz archive (raw body, not multipart).
 * Usage: curl -X POST --data-binary @session.caco-session.tar.gz http://host/api/sessions/import
 * Query params:
 *   ?cwd=/new/path - Rewrite CWD in session data (for cross-machine migration)
 *   ?force=true - Overwrite if session ID already exists
 */
router.post('/sessions/import', async (req: Request, res: Response) => {
  if (allowLocalhostCors(req, res)) return;
  const newCwd = req.query.cwd as string | undefined;
  const force = req.query.force === 'true';

  try {
    const tar = await import('tar');
    const { mkdtempSync, rmSync, existsSync: ex, readdirSync: rd, cpSync, readFileSync: rf, writeFileSync: wf } = await import('fs');
    const { tmpdir } = await import('os');
    const { parse: parseYaml } = await import('yaml');

    // Extract to temp directory
    const staging = mkdtempSync(join(tmpdir(), 'caco-import-'));
    try {
      await new Promise<void>((resolve, reject) => {
        const extract = tar.extract({ cwd: staging });
        req.pipe(extract);
        extract.on('end', resolve);
        extract.on('error', reject);
      });

      // Find session ID from extracted SDK workspace.yaml
      const sdkDir = join(staging, 'sdk');
      const cacoDir = join(staging, 'caco');

      if (!ex(sdkDir)) {
        res.status(400).json({ error: 'Invalid archive: missing sdk/ directory' });
        return;
      }

      const sessionDirs = rd(sdkDir).filter(d => ex(join(sdkDir, d, 'workspace.yaml')));
      if (sessionDirs.length === 0) {
        res.status(400).json({ error: 'Invalid archive: no session found in sdk/' });
        return;
      }

      const sessionId = sessionDirs[0];

      if (!UUID_RE.test(sessionId)) {
        res.status(400).json({ error: 'Invalid archive: session ID is not a valid UUID' });
        return;
      }

      const targetSdk = join(homedir(), '.copilot', 'session-state', sessionId);
      const targetCaco = join(homedir(), '.caco', 'sessions', sessionId);

      if (ex(targetSdk) && !force) {
        res.status(409).json({ error: `Session ${sessionId} already exists. Use ?force=true to overwrite.` });
        return;
      }

      // Optional CWD rewrite
      if (newCwd) {
        // Rewrite workspace.yaml
        const yamlPath = join(sdkDir, sessionId, 'workspace.yaml');
        if (ex(yamlPath)) {
          const yaml = parseYaml(rf(yamlPath, 'utf-8')) as Record<string, string>;
          const oldCwd = yaml.cwd;
          if (oldCwd && oldCwd !== newCwd) {
            let content = rf(yamlPath, 'utf-8');
            content = content.replaceAll(oldCwd, newCwd);
            wf(yamlPath, content);

            // Rewrite first line of events.jsonl (session.start context)
            const eventsPath = join(sdkDir, sessionId, 'events.jsonl');
            if (ex(eventsPath)) {
              const lines = rf(eventsPath, 'utf-8').split('\n');
              if (lines[0]) {
                lines[0] = lines[0].replaceAll(oldCwd.replace(/\\/g, '\\\\'), newCwd.replace(/\\/g, '\\\\'));
                lines[0] = lines[0].replaceAll(oldCwd, newCwd);
              }
              wf(eventsPath, lines.join('\n'));
            }
          }
        }
      }

      // Copy to target locations
      copySdkSessionTree(join(sdkDir, sessionId), targetSdk, { force: true });
      let wakeMigrated = false;
      if (ex(join(cacoDir, sessionId))) {
        const marker = join(cacoDir, sessionId, WAKE_MIGRATION_MARKER);
        wakeMigrated = ex(marker);
        if (wakeMigrated) rmSync(marker, { force: true });
        cpSync(join(cacoDir, sessionId), targetCaco, { recursive: true, force: true });
      }
      wakeManager.applyImport(sessionId, wakeMigrated);

      // Refresh session cache
      sessionManager.refreshCache();
      broadcastGlobalEvent({ type: 'session.listChanged', data: { reason: 'imported', sessionId } });

      res.json({ ok: true, sessionId, message: `Session ${sessionId} imported successfully` });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      res.status(500).json({ error: `Import failed: ${msg}` });
    }
  }
});

export { router };
