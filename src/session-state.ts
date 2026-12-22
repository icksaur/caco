import { sessionManager } from './session-manager.js';
import { loadPreferences, savePreferences, DEFAULT_MODEL, resolveModelAlias } from './preferences.js';
import { buildSystemMessage, resolveSystemMessage } from './prompts.js';
import type { UserPreferences, SessionStateConfig, ResumeResult } from './types.js';
import { COMMS_GUARD_MODES } from './comms-guard.js';
import { SessionInUseError } from './session-in-use.js';
import { DEFAULT_NEW_SESSION_CAP_FRACTION, validCapFraction } from './context-budget.js';

/** @internal Exported only as a unit-test seam; routes use the `sessionState`
 *  singleton below. */
export class SessionState {
  private static readonly DEFAULT_CLIENT = 'default';
  
  private _clientSessions = new Map<string, string | null>();
  private _clientPendingResume = new Map<string, string | null>();
  /** Per-client serialization tail. Only one session transition (ensure /
   *  switch / new-chat / delete) runs at a time for a given client, so
   *  concurrent transitions cannot interleave their awaits and commit active
   *  session / preferences out of order. */
  private _clientTransition = new Map<string, Promise<unknown>>();
  private _preferences: UserPreferences;
  private _config: SessionStateConfig;
  /** Listeners fired after a successful deleteSession() call. Used for
   *  cleanup of per-session state owned by other modules (file watchers,
   *  etc.). One-way; listeners cannot veto deletion. */
  private _sessionEndListeners = new Set<(sessionId: string) => void>();

  constructor(config: SessionStateConfig, preferences: UserPreferences, pendingResumeId: string | null) {
    this._config = config;
    this._preferences = preferences;
    if (pendingResumeId) {
      this._clientPendingResume.set(SessionState.DEFAULT_CLIENT, pendingResumeId);
    }
  }

  /** @deprecated Use getActiveSessionId(clientId) for multi-client support */
  get activeSessionId(): string | null {
    return this._clientSessions.get(SessionState.DEFAULT_CLIENT) ?? null;
  }

  /** @deprecated Use getSessionIdForHistory(clientId) for multi-client support */
  get sessionIdForHistory(): string | null {
    return this.getSessionIdForHistory();
  }

  getActiveSessionId(clientId?: string): string | null {
    return this._clientSessions.get(clientId || SessionState.DEFAULT_CLIENT) ?? null;
  }

  private setActiveSessionId(sessionId: string | null, clientId?: string): void {
    this._clientSessions.set(clientId || SessionState.DEFAULT_CLIENT, sessionId);
  }

  private getPendingResumeId(clientId?: string): string | null {
    return this._clientPendingResume.get(clientId || SessionState.DEFAULT_CLIENT) ?? null;
  }

  private setPendingResumeId(sessionId: string | null, clientId?: string): void {
    this._clientPendingResume.set(clientId || SessionState.DEFAULT_CLIENT, sessionId);
  }

  getSessionIdForHistory(clientId?: string): string | null {
    const cid = clientId || SessionState.DEFAULT_CLIENT;
    return this._clientSessions.get(cid) ?? this._clientPendingResume.get(cid) ?? null;
  }

  get preferences(): UserPreferences {
    return this._preferences;
  }

  getSessionConfig() {
    return {
      toolFactory: this._config.toolFactory,
      excludedTools: this._config.excludedTools
    };
  }

  /**
   * Serialize a state-mutating transition for one client. `body` is chained
   * after the current tail so two transitions for the same client never run
   * concurrently; the last one enqueued (the user's latest action) commits
   * last and wins. A rejected body propagates to its caller but does not wedge
   * the chain for the next transition.
   */
  private runTransition<T>(clientId: string | undefined, body: () => Promise<T>): Promise<T> {
    const cid = clientId || SessionState.DEFAULT_CLIENT;
    const prev = this._clientTransition.get(cid) ?? Promise.resolve();
    const run = prev.then(body, body);
    this._clientTransition.set(cid, run.then(() => {}, () => {}));
    return run;
  }

  /**
   * Ensure a session exists, creating one if needed.
   * Used for lazy session creation on first message.
   * 
   * If there's a pending resume (from init), resume that session.
   * Otherwise, create a new session with the specified model.
   * 
   * @param model - Model to use for the session
   * @param newChat - Explicitly indicates this is a new chat (clears active session)
   * @param cwd - Working directory for the session
   * @param clientId - Client identifier for multi-client support
   */
  async ensureSession(model?: string, newChat?: boolean, cwd?: string, clientId?: string, pluginDirectories?: string[]): Promise<string> {
    return this.runTransition(clientId, () => this.ensureSessionLocked(model, newChat, cwd, clientId, pluginDirectories));
  }

  private async ensureSessionLocked(model?: string, newChat?: boolean, cwd?: string, clientId?: string, pluginDirectories?: string[]): Promise<string> {
    const activeId = this.getActiveSessionId(clientId);
    
    // Explicit new chat request - just clear the active session reference
    // Don't stop the old session - it may still be running
    if (newChat && activeId) {
      console.log(`[SESSION] New chat requested - clearing active session reference (${activeId} continues running)`);
      this.setActiveSessionId(null, clientId);
    }
    
    // Also clear pending resume when new chat is requested
    if (newChat) {
      this.setPendingResumeId(null, clientId);
    }
    
    // If we have an active session, return it
    const currentActiveId = this.getActiveSessionId(clientId);
    if (currentActiveId && sessionManager.isActive(currentActiveId)) {
      console.log(`[MODEL] Reusing existing session ${currentActiveId} - requested model '${model || '(undefined)'}' is IGNORED`);
      return currentActiveId;
    }
    
    // Use provided cwd, or last preference, or process.cwd()
    const sessionCwd = cwd || this._preferences.lastCwd || process.cwd();
    const sessionConfig = {
      toolFactory: this._config.toolFactory,
      excludedTools: this._config.excludedTools
    };
    
    // If there's a pending resume, resume that session (model is already baked in)
    const pendingId = this.getPendingResumeId(clientId);
    if (pendingId) {
      try {
        const result = await sessionManager.resume(pendingId, { ...sessionConfig, intent: 'view' });
        this.setActiveSessionId(result.sessionId, clientId);
        this._preferences.lastSessionId = result.sessionId;
        await savePreferences(this._preferences);
        console.log(`✓ Resumed pending session ${result.sessionId}`);
        this.setPendingResumeId(null, clientId); // Clear pending
        return result.sessionId;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`Could not resume pending session: ${message}`);
        this.setPendingResumeId(null, clientId); // Clear and fall through to create
      }
    }
    
    // Create new session with specified model
    const finalModel = resolveModelAlias(model || DEFAULT_MODEL);
    console.log(`[MODEL] Creating SDK session with model: ${finalModel} (from param: ${model || '(undefined)'})`);
    console.log(`[CWD] Creating session with cwd: ${sessionCwd}`);
    
    const newSessionId = await sessionManager.create(sessionCwd, {
      model: finalModel,
      systemMessage: resolveSystemMessage(await buildSystemMessage(), sessionCwd),
      toolFactory: this._config.toolFactory,
      excludedTools: this._config.excludedTools,
      ...(pluginDirectories?.length && { pluginDirectories }),
      // spec-new-session-context-cap: the default applies only here, to new sessions.
      newSessionCapFraction: this._preferences.contextWindowDefault ?? DEFAULT_NEW_SESSION_CAP_FRACTION,
    });
    
    this.setActiveSessionId(newSessionId, clientId);
    this._preferences.lastSessionId = newSessionId;
    this._preferences.lastCwd = sessionCwd; // Save cwd for next time
    await savePreferences(this._preferences);
    console.log(`✓ Created session ${newSessionId} with model ${finalModel}`);
    
    return newSessionId;
  }

  /**
   * Switch to a different session
   * @param sessionId - Session to switch to
   * @param clientId - Client identifier for multi-client support
   * @returns ResumeResult with sessionId and optional fallback CWD used
   */
  async switchSession(sessionId: string, clientId?: string): Promise<ResumeResult> {
    const tCall = performance.now();
    return this.runTransition(clientId, () =>
      this.switchSessionLocked(sessionId, clientId, performance.now() - tCall));
  }

  private async switchSessionLocked(sessionId: string, clientId?: string, lockWaitMs = 0): Promise<ResumeResult> {
    this.setPendingResumeId(null, clientId);
    
    // Resume new session (loads SDK client if needed, doesn't stop others)
    const tResume0 = performance.now();
    let result: ResumeResult;
    try {
      result = await sessionManager.resume(sessionId, {
        toolFactory: this._config.toolFactory,
        excludedTools: this._config.excludedTools,
        intent: 'view',
      });
    } catch (e) {
      // Open in another app (spec-session-in-use): the tab still selects the
      // session and views its history from disk; it is just not attached.
      if (!(e instanceof SessionInUseError)) throw e;
      result = { sessionId, heldElsewhere: { ...(e.client && { client: e.client }) } };
    }
    const tResume = performance.now() - tResume0;
    
    this.setActiveSessionId(result.sessionId, clientId);
    this._preferences.lastSessionId = result.sessionId;
    const resumedCwd = sessionManager.getSessionCwd(result.sessionId);
    if (resumedCwd) {
      this._preferences.lastCwd = resumedCwd;
    }
    const tSave0 = performance.now();
    await savePreferences(this._preferences);
    const tSave = performance.now() - tSave0;
    
    console.log(
      `[PERF] switchSessionLocked ${sessionId.slice(0, 8)} lockWait=${lockWaitMs.toFixed(1)}ms ` +
      `resume=${tResume.toFixed(1)}ms savePrefs=${tSave.toFixed(1)}ms`,
    );
    
    return result;
  }

  /**
   * Prepare for a new chat (clear session reference, set cwd)
   * Does NOT stop the current session - it may still be running
   * @param cwd - Working directory for the new chat
   * @param clientId - Client identifier for multi-client support
   */
  async prepareNewChat(cwd: string, clientId?: string): Promise<void> {
    return this.runTransition(clientId, () => this.prepareNewChatLocked(cwd, clientId));
  }

  private async prepareNewChatLocked(cwd: string, clientId?: string): Promise<void> {
    const activeId = this.getActiveSessionId(clientId);
    if (activeId) {
      console.log(`[SESSION] Preparing new chat - clearing reference to ${activeId} (session continues running)`);
      this.setActiveSessionId(null, clientId);
    }
    
    // Clear any pending resume - user wants a fresh chat
    this.setPendingResumeId(null, clientId);
    
    this._preferences.lastSessionId = null;
    this._preferences.lastCwd = cwd;
    await savePreferences(this._preferences);
    
    console.log(`✓ New chat prepared for ${cwd} - session will create on first message`);
  }

  /**
   * Delete a session
   * @param sessionId - Session to delete
   * @param clientId - Client identifier for multi-client support
   */
  async deleteSession(sessionId: string, clientId?: string): Promise<boolean> {
    return this.runTransition(clientId, () => this.deleteSessionLocked(sessionId, clientId));
  }

  private async deleteSessionLocked(sessionId: string, clientId?: string): Promise<boolean> {
    const wasActive = sessionId === this.getActiveSessionId(clientId);
    
    await sessionManager.delete(sessionId);
    
    if (wasActive) {
      this.setActiveSessionId(null, clientId);
    }
    
    // Notify listeners. Errors in listeners don't affect the delete result.
    for (const cb of this._sessionEndListeners) {
      try { cb(sessionId); } catch (err) {
        console.error('[SESSION-END] listener error:', err);
      }
    }
    
    return wasActive;
  }

  /**
   * Register a callback to fire after a session is deleted.
   * Returns an unsubscribe function.
   */
  onSessionEnd(cb: (sessionId: string) => void): () => void {
    this._sessionEndListeners.add(cb);
    return () => this._sessionEndListeners.delete(cb);
  }

  /**
   * Update preferences.
   *
   * Routed through the per-client transition mutex so the read-modify-write of
   * the shared `_preferences` object (and its persistence) is serialized with
   * that client's session transitions, which mutate the same fields
   * (lastSessionId / lastCwd). Without this, a preferences POST could interleave
   * between a transition's mutation and its savePreferences and persist a stale
   * snapshot.
   */
  async updatePreferences(updates: Partial<UserPreferences>, clientId?: string): Promise<UserPreferences> {
    return this.runTransition(clientId, async () => {
      if (updates.lastModel) this._preferences.lastModel = updates.lastModel;
      if (updates.lastCwd) this._preferences.lastCwd = updates.lastCwd;
      if (updates.lastSessionId !== undefined) this._preferences.lastSessionId = updates.lastSessionId;
      if (updates.commsGuard !== undefined && (COMMS_GUARD_MODES as readonly unknown[]).includes(updates.commsGuard)) {
        this._preferences.commsGuard = updates.commsGuard;
      }
      if (updates.commsGuardPatterns !== undefined) {
        const p = updates.commsGuardPatterns as unknown;
        if (p === null || (Array.isArray(p) && p.length === 0)) delete this._preferences.commsGuardPatterns;
        else if (Array.isArray(p) && p.every(x => typeof x === 'string' && x.trim())) this._preferences.commsGuardPatterns = p;
      }
      if (updates.contextWindowDefault !== undefined) {
        const v = updates.contextWindowDefault as unknown;
        if (v === null) delete this._preferences.contextWindowDefault;
        else {
          const f = validCapFraction(v);
          if (f !== null) this._preferences.contextWindowDefault = f;
        }
      }

      await savePreferences(this._preferences);
      return this._preferences;
    });
  }

  /**
   * Check if session has messages
   * @param clientId - Client identifier for multi-client support
   */
  async hasMessages(clientId?: string): Promise<boolean> {
    const activeId = this.getActiveSessionId(clientId);
    if (!activeId || !sessionManager.isActive(activeId)) {
      return false;
    }
    
    try {
      const history = await sessionManager.getHistory(activeId);
      return history.some(e => e.type === 'user.message');
    } catch {
      return false;
    }
  }

  /**
   * Graceful shutdown - stops all client sessions
   */
  async shutdown(): Promise<void> {
    // Stop all active sessions across all clients
    for (const [clientId, sessionId] of this._clientSessions) {
      if (sessionId) {
        console.log(`[SHUTDOWN] Stopping session ${sessionId} for client ${clientId}`);
        await sessionManager.stop(sessionId);
      }
    }
    this._clientSessions.clear();
    this._clientPendingResume.clear();
  }
}

export let sessionState: SessionState;

export async function createSessionState(config: SessionStateConfig): Promise<SessionState> {
  await sessionManager.init();
  const preferences = await loadPreferences();

  let pendingResumeId: string | null = null;

  if (preferences.lastSessionId) {
    if (sessionManager.hasMessages(preferences.lastSessionId)) {
      pendingResumeId = preferences.lastSessionId;
      console.log(`✓ Will resume session ${pendingResumeId} on first message`);
    }
  } else if (preferences.lastSessionId === null) {
    console.log('✓ No existing session - will create on first message');
  } else {
    const cwd = process.cwd();
    const recentSessionId = sessionManager.getMostRecentForCwd(cwd);

    if (recentSessionId && sessionManager.hasMessages(recentSessionId)) {
      pendingResumeId = recentSessionId;
      preferences.lastSessionId = recentSessionId;
      await savePreferences(preferences);
      console.log(`✓ Will resume session ${pendingResumeId} on first message`);
    } else {
      console.log('✓ No existing session - will create on first message');
    }
  }

  sessionState = new SessionState(config, preferences, pendingResumeId);
  return sessionState;
}
