/**
 * Stream Routes
 * 
 * POST /api/sessions/:id/messages - Send message, stream response via WebSocket
 * 
 * The response streams via WebSocket (not SSE):
 * - Client sends message via POST
 * - Server broadcasts events via WS to all session connections
 */

import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { writeFile, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { sessionManager } from '../session-manager.js';
import { setAutoContinuePrefProvider } from '../session-manager.js';
import { sessionState } from '../session-state.js';
import { SessionInUseError, mintTakeoverToken } from '../session-in-use.js';
import { setAppletUserState, setAppletNavigation, type NavigationContext } from '../applet-state.js';
import { parseImageDataUrl } from '../image-utils.js';
import { broadcastEvent, broadcastGlobalEvent, type SessionEvent } from './websocket.js';
import { getSessionMeta, updateSessionMeta } from '../storage.js';
import { unobservedTracker } from '../unobserved-tracker.js';
import { DISPATCH_TIMEOUT_MS, AGENT_MAX_DEPTH } from '../config.js';
import { prefixMessageSource, type MessageSource } from '../message-source.js';
import { parsePeerSender } from '../peer-message.js';
import { PEER_HOP_HEADER } from '../peer-target.js';
import { createWatchdog } from '../dispatch-watchdog.js';
import { dispatchState, type DispatchLineage } from '../dispatch-state.js';
import { retryWithFreshClient } from '../dispatch-retry.js';
import { applyDispatchEventEffects } from '../dispatch-events.js';
import { resetRequest, snapshot, markRequestComplete } from '../session-throughput.js';
import { getAutoResolvedModel } from '../auto-model-cache.js';
import { appendRequestMetrics } from '../request-metrics-log.js';
import { buildUsageRecord, emitUsageRecord, resolveUsageRates, type UsageRates, type PricedModel, type TurnUsage } from '../usage-metrics.js';
import { modelCostSummary } from '../model-billing.js';
import { maybeAutoContinue, AUTOCONTINUE_IDENTIFIER, AUTO_CONTINUE_CAP } from '../auto-continue-runtime.js';
import { isAutoContinueEnabled } from '../preferences.js';
import { onSessionIdle } from '../herd-runtime.js';
import { handleSessionIdle, type IdleAuthorityCtx } from '../idle-authority.js';
import { getLastAssistantMessage } from '../session-history.js';
import { idleFeed } from '../idle-feed.js';
import { needsTriage } from '../pager-view.js';
import { emitTurnOutcome, emitTurnRetry } from '../turn-outcome.js';
import { admitDispatch, checkAdmission, releaseAdmission, recordUsageEvent, recordDispatchEstimate, type Admission, type DispatchKind } from '../dispatch-admission.js';
import { hasHumanToken } from '../human-token.js';
import { setTurnRoot, clearTurnRoot, setCommsGuardConfigProvider, resolveCommsGuardConfig } from '../comms-guard.js';
import {
  TRANSIENT_RETRY_MAX, TRANSIENT_RETRY_IDENTIFIER, TRANSIENT_RETRY_PROMPT,
  isTransientTurnError, isClientAuthError, isModelOutputEvent, transientRetryDelayMs,
  scheduleTransientRetry, cancelTransientRetry,
} from '../transient-retry.js';

const router = Router();

/** How long an `awaitAcceptance` send waits for the SDK to accept it. */
export const SEND_ACCEPT_TIMEOUT_MS = 30_000;
/** SDK events that prove a send was accepted (the turn started). */
const ACCEPTANCE_EVENTS = new Set(['user.message', 'assistant.turn_start', 'assistant.usage', 'session.idle']);

// Wire the auto-continue preference into SessionManager's hasPendingAutoContinue
// predicate (spec-idle-authority) — injection so SessionManager needs no
// session-state/preferences import. One registration at module load.
setAutoContinuePrefProvider(() => isAutoContinueEnabled(sessionState.preferences));
setCommsGuardConfigProvider(() => resolveCommsGuardConfig(sessionState.preferences));

/**
 * Drive the auto-continue runtime for a session (spec-enable-tools-autocontinue):
 * fires a continuation for revealed tools, or at cap emits the terminal cap
 * message. Builds the effect deps around SessionManager + dispatchMessage. Called
 * by the idle authority only when a pending reveal exists. Resolves `true` iff a
 * continuation dispatch actually started.
 */
function runAutoContinue(sessionId: string, ctx: IdleAuthorityCtx): Promise<boolean> {
  return maybeAutoContinue(sessionId, {
    getPendingTools: id => sessionManager.getPendingTools(id),
    getAttempts: id => sessionManager.getAutoContinueAttempts(id),
    isBusy: id => sessionManager.isBusy(id),
    reassert: async (id, tools) => { await sessionManager.enableTools(id, tools); },
    clearPendingTools: id => sessionManager.clearPendingTools(id),
    markContinuing: id => sessionManager.markContinuationInFlight(id),
    clearContinuing: id => sessionManager.clearContinuationInFlight(id),
    bumpAttempts: id => sessionManager.bumpAutoContinueAttempts(id),
    dispatch: async (id, text) => {
      const prompt = prefixMessageSource('system', AUTOCONTINUE_IDENTIFIER, text);
      // Broadcast the continuation's events to WS viewers (same as the HTTP route),
      // otherwise the operator sees nothing live until a page refresh replays history.
      // A continuation is NOT a root: carry the revealing dispatch's captured lineage so
      // nested work cannot regain delegation budget (spec-herd-depth-breadth) or shed a
      // peer origin, and the turn keeps its id (spec-peer-session-tools). It also
      // inherits the originating dispatch's observation policy, so a human turn that
      // revealed tools still badges at the continuation's real idle, and chained
      // continuations pass it on again (spec-observation-verdict-completeness).
      await dispatchMessage(
        id,
        prompt,
        {
          needsObservation: ctx.needsObservation,
          ...(ctx.offerBaseline && { offerBaseline: ctx.offerBaseline }),
          humanRooted: ctx.humanRooted === true,
          requestId: `autocontinue-${Date.now().toString(36)}`,
          lineage: sessionManager.getRevealLineage(id),
        },
        { onEvent: (evt) => broadcastEvent(id, evt) }
      );
    },
    emitSystem: (id, text) => broadcastEvent(id, { type: 'session.info', data: { message: text } }),
    enabled: () => isAutoContinueEnabled(sessionState.preferences),
    cap: AUTO_CONTINUE_CAP,
  });
}

/**
 * The single idle seam (spec-idle-authority): classify a session.idle and
 * dispatch its effects. A pending-reveal idle (about to auto-continue) is a FALSE
 * idle — it fires the continuation and suppresses herd-wake, delegate-completion
 * (via the shared `hasPendingAutoContinue` predicate, consumed by dispatch-state),
 * and unobserved-marking. A real idle propagates to all three as before.
 */
export function handleIdle(sessionId: string, ctx: IdleAuthorityCtx, correlationId?: string): void {
  void handleSessionIdle(sessionId, ctx, {
    hasPendingAutoContinue: id => sessionManager.hasPendingAutoContinue(id),
    pendingToolCount: id => sessionManager.getPendingTools(id).length,
    runAutoContinue,
    currentOfferAt: id => getSessionMeta(id)?.responseOptionsAt,
    markIdle: id => unobservedTracker.markIdle(id),
    herdOnSessionIdle: id => { void onSessionIdle(id); },
    pollQuota: () => { void sessionManager.pollQuota(); },
    signalDispatchIdle: id => dispatchState.signalIdle(id),
    onRealIdle: id => emitTurnOutcome(id, 'ok'),
    // Publish to the external idle feed (spec-idle-notifications). The idle
    // authority calls this only where it marks the session unobserved, so herd
    // children / delegates / quiet scheduler turns never reach the feed. The final
    // response text is read here (same source as delegate/herd) and size-capped
    // by the feed.
    notifyExternalIdle: id => {
      void getLastAssistantMessage(id).then(response => {
        const meta = getSessionMeta(id);
        const kind = meta?.kind ?? 'interactive';
        // Read at append time (spec-portal-notifications): a later dismissal does
        // not unsend a notification already shown.
        const offered = !!meta && needsTriage({
          sessionId: id, name: '', cwd: null, kind, isBusy: false,
          orchestratedBy: meta.orchestratedBy, responseOptions: meta.responseOptions,
          responseOptionsAt: meta.responseOptionsAt, pagerDismissedAt: meta.pagerDismissedAt,
          lastIdleAt: meta.lastIdleAt,
        }, Date.now());
        idleFeed.append(id, response, kind, correlationId, offered);
      });
    },
  });
}

/**
 * After a turn failed on the network before the model responded, try again
 * with backoff and jitter (spec-transient-retry). The retry keeps the failed
 * turn's root, observation policy and lineage, like an auto-continuation, so the
 * comms guard and badging treat it as the same turn. A send in between cancels
 * it; a session that is busy when it fires is left alone.
 */
function scheduleNetworkRetry(
  sessionId: string,
  attempt: number,
  ctx: { needsObservation?: boolean; offerBaseline?: { at: string | null }; humanRooted: boolean; lineage?: DispatchLineage },
): void {
  const delay = transientRetryDelayMs(attempt);
  emitTurnRetry(sessionId, attempt);
  console.warn(`[DISPATCH] ${sessionId.slice(0, 8)}: network failure before the model ran; retry ${attempt}/${TRANSIENT_RETRY_MAX} in ${Math.round(delay / 1000)}s`);
  broadcastEvent(sessionId, {
    type: 'session.info',
    data: { message: `Network not ready. Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt} of ${TRANSIENT_RETRY_MAX}). Sending a message cancels the retry.` },
  });
  scheduleTransientRetry(sessionId, delay, () => {
    if (sessionManager.isBusy(sessionId)) return;
    dispatchMessage(
      sessionId,
      prefixMessageSource('system', TRANSIENT_RETRY_IDENTIFIER, TRANSIENT_RETRY_PROMPT),
      {
        needsObservation: ctx.needsObservation,
        ...(ctx.offerBaseline && { offerBaseline: ctx.offerBaseline }),
        humanRooted: ctx.humanRooted,
        lineage: ctx.lineage,
        requestId: `retry-${attempt}-${Date.now().toString(36)}`,
        transientAttempt: attempt,
      },
      { onEvent: evt => broadcastEvent(sessionId, evt) },
    ).catch(() => {
      // The dispatch reported its own error; end the original turn as failed,
      // unless another turn took over the session (that one settles it).
      if (!sessionManager.isBusy(sessionId)) emitTurnOutcome(sessionId, 'error', 'retry failed');
    });
  }, attempt);
}

/**
 * POST /api/sessions/:sessionId/messages - Send message to specific session
 * 
 * Response streams via WebSocket (not returned here).
 * Returns immediately with { ok: true, sessionId }.
 */
router.post('/sessions/:sessionId/messages', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  const requestId = (req.headers['x-request-id'] as string) || `srv-${Date.now().toString(36)}`;
  const { prompt, imageData, appletState, appletNavigation, source, appletSlug, fromSession, fromPeer, scheduleSlug, correlationId, mode, notAfter, takeover, origin, awaitAcceptance } = req.body as {
    prompt?: string;
    imageData?: string;
    appletState?: Record<string, unknown>;
    appletNavigation?: NavigationContext;
    source?: MessageSource;
    appletSlug?: string;
    fromSession?: string;
    fromPeer?: unknown;
    scheduleSlug?: string;
    correlationId?: string;
    mode?: 'immediate' | 'enqueue';
    /** ISO. A scheduler message not admitted by then is refused (spec-restart-resume). */
    notAfter?: unknown;
    /** One-use take-over token from a prior SESSION_IN_USE 409 (human sends only). */
    takeover?: unknown;
    /** 'user' from the Caco chat form and pager: with no `source` and the page's human UI token, a human turn (spec-runaway-safety). */
    origin?: unknown;
    /** Automation only: answer 200 only once the SDK accepted the send (herd wakes). */
    awaitAcceptance?: unknown;
  };
  // Only a fresh user action at a Caco page counts as a human turn: the client
  // marker plus the per-process UI token. Anything else is automatic, never refused for it.
  const kind: DispatchKind = origin === 'user' && !source && hasHumanToken(req.headers) ? 'human' : 'auto';
  
  const clientId = req.headers['x-client-id'] as string | undefined;
  
  if (!prompt) {
    res.status(400).json({ error: 'prompt is required' });
    return;
  }

  // Admission deadline (spec-restart-resume): the client may give up (timeout)
  // while this route is still resuming the session; without a server-side check
  // the turn would start anyway, late and unasked for.
  let notAfterMs: number | undefined;
  if (notAfter !== undefined) {
    notAfterMs = typeof notAfter === 'string' ? Date.parse(notAfter) : NaN;
    if (source !== 'scheduler' || !Number.isFinite(notAfterMs)) {
      res.status(400).json({ error: "notAfter requires source:'scheduler' and an ISO time" });
      return;
    }
  }
  const expired = (): boolean => notAfterMs !== undefined && Date.now() > notAfterMs;
  if (expired()) {
    res.status(410).json({ error: 'Message expired before dispatch', code: 'EXPIRED' });
    return;
  }
  
  // A message from another Caco instance (spec-peer-session-tools): always a root
  // dispatch on this machine, labelled by its unauthenticated sender claim.
  let peerLabel: string | undefined;
  if (source === 'peer') {
    const sender = parsePeerSender(fromPeer, req.get(PEER_HOP_HEADER));
    if (!sender.ok) { res.status(400).json({ error: sender.error }); return; }
    if (fromSession || correlationId) {
      res.status(400).json({ error: "source:'peer' cannot carry fromSession or correlationId" });
      return;
    }
    peerLabel = sender.label;
  }

  // Agent calls must include correlationId (passed by tool, invisible to agent)
  if (fromSession && !correlationId) {
    res.status(400).json({ error: 'correlationId required for agent-initiated calls' });
    return;
  }

  // Generate correlationId for non-agent messages (user/applet/scheduler)
  // This allows agent tools to inherit it for agent-to-agent communication
  const effectiveCorrelationId = correlationId || randomUUID();
  
  // Verify session exists (getSessionCwd returns null if not found)
  if (!sessionManager.getSessionCwd(sessionId)) {
    res.status(404).json({ error: `Session not found: ${sessionId}` });
    return;
  }

  // A herd child is supervised by its parent; a remote delegate must not fight it.
  if (source === 'peer' && getSessionMeta(sessionId)?.orchestratedBy) {
    res.status(409).json({ error: `Session ${sessionId.slice(0, 8)} is a herd child, so it cannot be delegated to. Its parent supervises it.` });
    return;
  }
  
  if (mode === 'immediate') {
    if (fromSession || source === 'agent' || source === 'peer') {
      res.status(403).json({ error: 'Steering is only available for user input' });
      return;
    }
    if (!sessionManager.isBusy(sessionId)) {
      res.status(400).json({ error: 'Cannot steer: session is not busy' });
      return;
    }
    // Committed at the SDK handoff; a failed send returns the reservation.
    const steerAdmission = admitDispatch(sessionId, kind);
    if (!steerAdmission.ok) { sendRefusal(res, steerAdmission); return; }
    updateSessionMeta(sessionId, meta => {
      if (meta.responseOptions) meta.responseOptions = undefined;
      // A steer is human activity: the wake loop's quiet window and expiry key on
      // lastUsedAt (spec-session-wake).
      meta.lastUsedAt = new Date().toISOString();
      meta.restartResumeChain = undefined;
    }, { createIfMissing: false });
    try {
      await sessionManager.sendStream(sessionId, prompt!, { mode: 'immediate' });
      broadcastEvent(sessionId, {
        type: 'user.message',
        data: { content: prompt },
      } as unknown as SessionEvent);
      res.json({ ok: true, sessionId, steered: true });
    } catch (e) {
      releaseAdmission(sessionId, kind);
      const msg = e instanceof Error ? e.message : String(e);
      res.status(500).json({ error: `Steer failed: ${msg}` });
    }
    return;
  }
  
  // Check if session is busy processing another message
  if (sessionManager.isBusy(sessionId)) {
    res.status(409).json({ error: 'Session is busy processing another message', code: 'SESSION_BUSY' });
    return;
  }
  
  // Self-POST prevention: block agent posting to its own session
  if (source === 'agent' && fromSession === sessionId) {
    res.status(400).json({ error: 'Cannot post to own session' });
    return;
  }
  
  // Agent-source ⟺ fromSession (biconditional, spec-herd-depth-breadth): source:'agent'
  // requires a caller, and a caller may only be presented by an agent call — so the
  // hop-count depth derivation below cannot be dodged by mismatching the two. Placed
  // after the steering/self-post gates so it scopes only the agent-dispatch path.
  if ((source === 'agent') !== Boolean(fromSession)) {
    res.status(400).json({ error: "source:'agent' requires fromSession, and fromSession requires source:'agent'" });
    return;
  }

  // Hop-count depth (spec-herd-depth-breadth): a root entry (user/applet/scheduler/
  // herd-wake) is depth 1; an agent call is the CALLER's live dispatch depth + 1 (the
  // push). Server-derived — no body field is trusted. A fire-and-forget agent call
  // that returns immediately is a push+pop, so siblings share a level (fan-out breadth
  // is not depth). The child→parent completion wake is source:'system' (a root), which
  // is the pop. Rejected if the caller has no live dispatch or the push exceeds the max.
  let dispatchDepth = 1;
  let peerOrigin = source === 'peer';
  if (source === 'agent' && fromSession) {
    const caller = sessionManager.getDispatchLineage(fromSession);
    const callerDepth = caller?.depth;
    if (callerDepth === undefined) {
      res.status(400).json({ error: 'Agent call rejected: caller has no active dispatch' });
      return;
    }
    dispatchDepth = callerDepth + 1;
    // A peer-rooted turn stays peer-rooted down its agent calls (spec-peer-session-tools).
    peerOrigin = caller?.peerOrigin === true;
    if (dispatchDepth > AGENT_MAX_DEPTH) {
      res.status(400).json({ error: `Agent call rejected: Effective call depth ${dispatchDepth} exceeds limit (max ${AGENT_MAX_DEPTH})` });
      return;
    }
  }

  // Runaway guard: rate + age for the correlation flow (depth is handled above).
  if (correlationId) {
    const guardResult = sessionManager.checkAgentCall(correlationId, sessionId);
    if (!guardResult.allowed) {
      res.status(400).json({ error: `Agent call rejected: ${guardResult.reason}` });
      return;
    }
  }
  
  // Admission check (spec-runaway-safety): refuse before this route's side
  // effects. Nothing is committed here; budget, the human reset, the notice
  // clear and the offer clear happen at the SDK handoff in dispatchMessage, so a
  // failed resume or a late refusal changes nothing.
  const admission = checkAdmission(sessionId, kind);
  if (!admission.ok) {
    console.log(`[DISPATCH:${requestId}] Refused for session ${sessionId}: ${admission.code}`);
    sendRefusal(res, admission);
    return;
  }

  // Store applet state if provided
  if (appletState && typeof appletState === 'object') {
    setAppletUserState(sessionId, appletState);
  }
  
  // Store navigation context if provided
  if (appletNavigation && typeof appletNavigation === 'object') {
    setAppletNavigation(sessionId, appletNavigation);
  }
  
  const tempFilePaths: string[] = [];

  // A pending offer is cleared by any message EXCEPT a scheduler wake: a wake
  // must not wipe a card the human has not read yet. The wake's turn is then
  // judged against the offer stamp as it stands now: it earns the unobserved dot
  // only by writing a NEW offer (spec-observation-verdict-completeness).
  // The clear itself runs once the send is admitted (onAdmitted below).
  let offerBaseline: { at: string | null } | undefined;
  if (source === 'scheduler') {
    offerBaseline = { at: getSessionMeta(sessionId)?.responseOptionsAt ?? null };
  }
  const clearOffer = source === 'scheduler' ? undefined : () => {
    updateSessionMeta(sessionId, meta => {
      if (meta.responseOptions) meta.responseOptions = undefined;
    }, { createIfMissing: false });
  };
  // Pre-process images (multiple supported, newline-separated)
  if (imageData) {
    const imageStrings = imageData.split('\n').filter(Boolean);
    for (const imgStr of imageStrings) {
      const parsed = parseImageDataUrl(imgStr);
      if (parsed) {
        const path = join(tmpdir(), `copilot-image-${Date.now()}-${tempFilePaths.length}.${parsed.extension}`);
        await writeFile(path, Buffer.from(parsed.base64Data, 'base64'));
        tempFilePaths.push(path);
      }
    }
  }
  
  // NOTE: We don't broadcast user.message here. SDK echoes it back with prefixed content,
  // and broadcastEvent() enriches it with source metadata by parsing the prefix.
  // This ensures ONE code path for enrichment (both live and history).
  
  // Ensure session is active BEFORE returning success
  // This surfaces resume failures as HTTP errors instead of swallowing them
  if (!sessionManager.isActive(sessionId)) {
    try {
      console.log(`[DISPATCH:${requestId}] Resuming session ${sessionId}`);
      // Only a human send may take over a session open in another app, and only
      // with the token from its earlier refusal (spec-session-in-use).
      await sessionManager.resume(sessionId, {
        ...sessionState.getSessionConfig(),
        intent: source ? 'automation' : 'send',
        ...(!source && typeof takeover === 'string' && takeover && { takeover }),
      });
    } catch (err) {
      if (err instanceof SessionInUseError) {
        if (tempFilePaths.length) await Promise.all(tempFilePaths.map(p => unlink(p).catch(() => {})));
        res.status(409).json(sessionInUseBody(sessionId, err, !source));
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DISPATCH] Resume failed for ${sessionId}:`, message);
      res.status(500).json({ error: `Failed to resume session: ${message}` });
      return;
    }
  }
  
  if (expired()) {
    res.status(410).json({ error: 'Message expired before dispatch', code: 'EXPIRED' });
    return;
  }

  // Root admission: every rejection is behind us, so this message WILL start a
  // new dispatch. Only now re-arm auto-continuation: clear a stale pending reveal
  // and reset the consecutive-continuation counter (spec-enable-tools-autocontinue
  // P5). A steer or any refused request (busy, self-post, depth, expired, failed
  // resume) must not wipe the reveal the current turn's idle is about to continue.
  // The continuation dispatch calls dispatchMessage directly (not this route), so
  // it never resets its own budget.
  sessionManager.resetAutoContinue(sessionId);

  // Only record agent-to-agent calls in correlation chain (not user/applet/scheduler messages)
  if (correlationId) {
    sessionManager.recordAgentCall(effectiveCorrelationId, sessionId);
  }
  
  // Dispatch to SDK — waits for send to succeed before returning HTTP 200.
  // The streaming response continues in the background after the POST returns.
  let promptToSend = prompt;
  if (source === 'applet' && appletSlug) {
    promptToSend = prefixMessageSource('applet', appletSlug, prompt);
  } else if (source === 'agent' && fromSession) {
    promptToSend = prefixMessageSource('agent', fromSession, prompt);
  } else if (source === 'scheduler' && scheduleSlug) {
    promptToSend = prefixMessageSource('scheduler', scheduleSlug, prompt);
  } else if (source === 'system') {
    promptToSend = prefixMessageSource('system', 'herd', prompt);
  } else if (source === 'peer' && peerLabel) {
    promptToSend = prefixMessageSource('peer', peerLabel, prompt);
  }
  
  try {
    if (!source) {
      updateSessionMeta(sessionId, meta => {
        meta.lastUsedAt = new Date().toISOString();
        // A human message restores the restart-resume allowance (spec-restart-resume).
        meta.restartResumeChain = undefined;
      }, { createIfMissing: false });
    }
    
    await dispatchMessage(
      sessionId, 
      promptToSend, 
      { tempFilePaths, clientId, correlationId: effectiveCorrelationId, requestId, needsObservation: !source || source === 'scheduler', ...(offerBaseline && { offerBaseline }), lineage: { depth: dispatchDepth, peerOrigin }, humanRooted: !source, kind, ...(clearOffer && { onAdmitted: clearOffer }), ...(source && awaitAcceptance === true && { awaitAcceptanceMs: SEND_ACCEPT_TIMEOUT_MS }) },
      {
        onEvent: (evt) => broadcastEvent(sessionId, evt)
      }
    );
    
    console.log(`[DISPATCH:${requestId}] Accepted for session ${sessionId}`);
    res.json({ ok: true, sessionId, correlationId: effectiveCorrelationId });
  } catch (err) {
    if (err instanceof SessionInUseError) {
      res.status(409).json(sessionInUseBody(sessionId, err, !source));
      return;
    }
    if (err instanceof DispatchHttpError) {
      res.status(err.status).json({ error: err.message, ...(err.code && { code: err.code }) });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[DISPATCH:${requestId}] Failed for session ${sessionId}:`, message);
    res.status(500).json({ error: `Dispatch failed: ${message}` });
  }
});

/** 429/503 for a dispatch refused by a runaway-safety limit. */
function sendRefusal(res: Response, a: Exclude<Admission, { ok: true }>): void {
  if (a.code === 'AUTO_TURN_BUDGET') res.setHeader('Retry-After', String(a.retryAfterSec));
  res.status(a.status).json({ error: a.message, code: a.code, ...(a.code === 'AUTO_TURN_BUDGET' && { retryAfterSec: a.retryAfterSec }) });
}

/** 409 body for a session open in another app. Only a human send gets a take-over token. */
function sessionInUseBody(sessionId: string, err: SessionInUseError, human: boolean): Record<string, unknown> {
  return {
    error: err.message,
    code: 'SESSION_IN_USE',
    ...(err.client && { client: err.client }),
    ...(human && { takeoverToken: mintTakeoverToken(sessionId) }),
  };
}

/**
 * Callback types for dispatch observers
 */
export type EventCallback = (event: SessionEvent) => void;

export interface DispatchCallbacks {
  onEvent?: EventCallback;
}

export class DispatchHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'DispatchHttpError';
    this.status = status;
    this.code = code;
  }
}

/** Snapshot the pricing context for a request at dispatch start: the session's
 *  model slug + its resolved per-MTOK rates + context window. Frozen here so a
 *  concurrent model change can never re-price the in-flight request's usage
 *  record (spec-usage-metrics). Unknown/unpriced model → null rates.
 *
 *  Under Auto the slug is unpriced, which is why the record prefers per-turn
 *  attribution; this remains the fallback for a request that produced no turn.
 *  Returns the priced model table too, so the per-turn path can resolve each
 *  turn's own model without rebuilding it. */
function capturePriceContext(sessionId: string): {
  model: string | null;
  rates: UsageRates | null;
  contextWindow: number | null;
  pricedModels: PricedModel[];
} {
  const model = getSessionMeta(sessionId)?.model ?? null;
  const priced = sessionManager.getModels().map(m => ({ id: m.id, ...modelCostSummary(m) }));
  return { ...resolveUsageRates(priced, model), pricedModels: priced };
}

/**
 * Dispatch a message to a session and forward SDK events.
 * 
 * Resolves after the message is successfully sent to the SDK.
 * Event streaming continues in the background after resolution.
 * Rejects if the send fails (session expired, SDK error).
 */
export async function dispatchMessage(
  sessionId: string,
  prompt: string,
  options?: { tempFilePaths?: string[]; clientId?: string; correlationId?: string; requestId?: string; needsObservation?: boolean; offerBaseline?: { at: string | null }; displayPrompt?: string; beforeSend?: () => Promise<void>; lineage?: Partial<DispatchLineage>; humanRooted?: boolean; transientAttempt?: number; kind?: DispatchKind; onAdmitted?: () => void; awaitAcceptanceMs?: number },
  callbacks?: DispatchCallbacks
): Promise<void> {
  
  const { tempFilePaths, correlationId, requestId, needsObservation, offerBaseline, displayPrompt, beforeSend, lineage, humanRooted, transientAttempt, onAdmitted, awaitAcceptanceMs } = options || {};
  // Everything but a fresh human send is automatic, including continuations and
  // retries of a human-rooted turn (spec-runaway-safety).
  const kind: DispatchKind = options?.kind ?? 'auto';
  const rid = requestId || `dispatch-${Date.now().toString(36)}`;
  const onEvent = callbacks?.onEvent || (() => {});

  if (sessionManager.isBusy(sessionId)) {
    throw new DispatchHttpError(409, 'Session is busy processing another message', 'SESSION_BUSY');
  }
  // Refuse before any of this function's side effects. Nothing is committed
  // until the SDK handoff below (admitDispatch right before sendStream).
  {
    const a = checkAdmission(sessionId, kind);
    if (!a.ok) {
      console.log(`[DISPATCH:${rid}] Refused for session ${sessionId}: ${a.code}`);
      throw new DispatchHttpError(a.status, a.message, a.code);
    }
  }
  // Any other send supersedes a pending network retry for this session.
  if (!transientAttempt) cancelTransientRetry(sessionId);

  // Register the dispatch with dispatch-state up-front. This is what
  // restart-manager watches; it must cover the full lifetime of dispatchMessage
  // so a restart requested during session-resume waits for us. The actual
  // send-to-SDK happens later but the busy state is already true here.
  const effectiveCorrelationId = correlationId || randomUUID();
  sessionManager.startDispatch(sessionId, effectiveCorrelationId, lineage ?? {});
  const startedLineage = sessionManager.getDispatchLineage(sessionId);
  // Comms guard: only a user-sent root may use guarded tools (spec-comms-guard).
  setTurnRoot(sessionId, humanRooted === true);

  // Fresh user send → reset request-scoped throughput counters and push
  // the cleared snapshot so the footer zeroes at send. Accumulation then
  // runs across the whole multi-turn request and persists after idle
  // until the next send. (Steering uses sendStream, not dispatchMessage,
  // so it accumulates into the ongoing request rather than resetting.)
  resetRequest(sessionId);
  onEvent({ type: 'caco.throughput', data: snapshot(sessionId) as unknown as Record<string, unknown> } as unknown as SessionEvent);

  // Capture the pricing context at dispatch START — the model that actually
  // produces this request's tokens. A model change mid-request is rejected by
  // the busy guard on PATCH /sessions/:id, so this stays valid to completion;
  // freezing it here means the durable usage record can never be mispriced by a
  // later swap (spec-usage-metrics).
  const priceCtx = capturePriceContext(sessionId);

  // Guard against double cleanup (completeDispatch vs outer catch)
  let dispatchCompleted = false;
  let sendStarted = false;
  let sawModelOutput = false;
  let retryScheduled = false;
  let sawUsage = false;
  let resendRefusal: string | undefined;
  let watchdog: ReturnType<typeof createWatchdog> | null = null;
  // SDK acceptance of this logical send (one per dispatch, whatever the resends):
  // true once the send resolves or the turn produces events, false if it is
  // rejected without a successful resend. Only awaited with awaitAcceptanceMs.
  let settleAcceptance: (ok: boolean) => void = () => {};
  const acceptance = new Promise<boolean>(resolve => {
    let settled = false;
    settleAcceptance = ok => { if (!settled) { settled = true; resolve(ok); } };
  });

  // Per-turn ledger for this request. Every `assistant.usage` appends one entry
  // carrying its OWN model, which is what lets an Auto request (whose captured
  // model prices nothing) and a mid-request switch be priced exactly. Ephemeral:
  // only its derivations reach the record.
  const perTurn: TurnUsage[] = [];
  let switchedDuringRequest: { fromModel: string; toModel: string; cause?: string } | undefined;

  // Single dispatch-teardown owner. Every exit path routes through this so no
  // branch can forget part of the cleanup contract. Idempotent
  // (dispatchCompleted is set synchronously) and awaitable so pre-send paths
  // delete temp files before returning/throwing. It does NOT own unsubscribe():
  // the retry helper manages subscription teardown for its own paths.
  const completeDispatch = async (reason: string): Promise<void> => {
    if (dispatchCompleted) return;
    dispatchCompleted = true;
    settleAcceptance(false);
    watchdog?.cancel();
    sessionManager.endDispatch(sessionId, reason === 'session.idle');
    clearTurnRoot(sessionId);
    broadcastGlobalEvent({ type: 'session.busy', data: { sessionId, isBusy: false } });
    if (tempFilePaths) await Promise.all(tempFilePaths.map(p => unlink(p).catch(() => {})));
    // Stamp wall-clock + persist a benchmark row for requests that ran a model
    // turn (skip pre-send aborts, which have no turns). Best-effort.
    // The breaker counts an estimate for a send that reported no usage at all.
    if (sendStarted && !sawUsage) recordDispatchEstimate(sessionId);
    const metrics = markRequestComplete(sessionId);
    if (metrics && metrics.requestTurns > 0) {
      appendRequestMetrics(sessionId, metrics);
      // Durable usage record — one per completed request. When any turn was
      // observed, `perTurn` is the single source of the record's tokens, costs
      // and turn count (it prices each turn at the model that actually ran);
      // otherwise this falls back to the dispatch-start capture. Best-effort
      // (emitUsageRecord swallows sink errors).
      const autoResolvedTo = getAutoResolvedModel(sessionId);
      emitUsageRecord(buildUsageRecord({
        sessionId,
        model: priceCtx.model,
        tokens: {
          inputTokens: metrics.requestIn,
          cachedTokens: metrics.requestCache,
          outputTokens: metrics.requestOut,
          turns: metrics.requestTurns,
        },
        rates: priceCtx.rates,
        contextWindow: priceCtx.contextWindow,
        perTurn,
        models: priceCtx.pricedModels,
        ...(autoResolvedTo !== undefined && { autoResolvedTo }),
        ...(switchedDuringRequest !== undefined && { switchedDuringRequest }),
      }));
    }
    onEvent({ type: 'caco.throughput', data: snapshot(sessionId) as unknown as Record<string, unknown> } as unknown as SessionEvent);
    console.log(`[DISPATCH:${rid}] Completed: ${reason}`);
    // Every non-idle teardown ends the turn as a failure. An idle's outcome is
    // decided by the idle authority instead (a reveal-idle is not the end). A
    // scheduled network retry is not the end either: the retry's turn settles it.
    if (reason !== 'session.idle' && !retryScheduled) emitTurnOutcome(sessionId, 'error', reason);
  };

  try {
    // Ensure session is active (defensive - route handler should have done this).
    // A cold recovery here is automation: it never takes over (spec-session-in-use).
    const automationConfig = () => ({ ...sessionState.getSessionConfig(), intent: 'automation' as const });
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, automationConfig());
    }
    
    await sessionManager.ensureClientHealthy();
    
    if (!sessionManager.isActive(sessionId)) {
      await sessionManager.resume(sessionId, automationConfig());
    }
    
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      onEvent({ type: 'session.error', data: { message: 'No active session' } });
      await completeDispatch('no-session');
      return;
    }
    
    // Push the change-triggered deferred-tools discovery reminder into the MODEL
    // prompt only (synchronous, RPC-free). Built once here so the initial send and
    // any retry (which reuse messageOptions) carry the same augmentation; the user-
    // visible displayPrompt stays the original text so the internal marker never
    // surfaces in the UI (spec-enable-tools-discovery).
    const reminder = sessionManager.nextDeferredToolsReminder(sessionId);
    const modelPrompt = reminder.text ? `${prompt}\n\n${reminder.text}` : prompt;

    const messageOptions: { 
      prompt: string; 
      attachments?: Array<{ type: string; path: string }>;
      displayPrompt?: string;
    } = { prompt: modelPrompt };

    const effectiveDisplay = displayPrompt ?? (reminder.text ? prompt : undefined);
    if (effectiveDisplay) {
      messageOptions.displayPrompt = effectiveDisplay;
    }
    
    if (tempFilePaths && tempFilePaths.length > 0) {
      messageOptions.attachments = tempFilePaths.map(p => ({ type: 'file', path: p }));
    }
    
    type SDKEventCallback = (event: SessionEvent) => void;

    const AGENT_TIMEOUT_MS = 15 * 60 * 1000;
    const meta = getSessionMeta(sessionId);
    const baseTimeout = meta?.kind === 'agent' ? AGENT_TIMEOUT_MS : DISPATCH_TIMEOUT_MS;

    let retried = false;
    let unsubscribe: () => void = () => {};

    watchdog = createWatchdog({
      initialTimeoutMs: 45_000,
      betweenEventTimeoutMs: baseTimeout,
      longRunningTimeoutMs: AGENT_TIMEOUT_MS,
      onTimeout: (reason) => {
        if (dispatchCompleted) return;

        if (reason.kind === 'no-first-event' && !retried) {
          retried = true;
          console.warn(`[DISPATCH:${rid}] No first event after ${reason.timeoutMs / 1000}s, retrying with fresh client`);
          onEvent({ type: 'session.info', data: { message: 'Reconnecting...' } });
          void retryWithFreshClient({
            sessionId,
            messageOptions,
            handleEvent,
            abortOriginal: () => sessionManager.abortStaleGeneration(sessionId),
            isCompleted: () => dispatchCompleted,
            dropStaleSession: (id) => sessionManager.dropStaleSession(id),
            ensureClientHealthy: () => sessionManager.ensureClientHealthy(),
            resume: () => sessionManager.resume(sessionId, automationConfig()).then(() => {}),
            getSession: (id) => sessionManager.getSession(id),
            beforeSend,
            admit: () => {
              const a = admitDispatch(sessionId, 'auto');
              if (!a.ok) resendRefusal = a.message;
              return a.ok;
            },
            resetWatchdog: () => watchdog?.reset(),
            unsubscribe,
          }).then((newUnsubscribe) => {
            if (newUnsubscribe) {
              unsubscribe = newUnsubscribe;
              settleAcceptance(true);
            } else if (!dispatchCompleted) {
              // A null result means we did NOT resend. If the dispatch already
              // completed, the original finished on its own — nothing to report.
              console.error(`[DISPATCH:${rid}] Retry failed`);
              onEvent({ type: 'session.error', data: { message: resendRefusal ?? 'Session not responding after retry', restorePrompt: true } });
              void completeDispatch('retry-failed');
            }
          });
          return;
        }

        const label = reason.kind === 'between-events'
          ? `${reason.timeoutMs / 1000}s between events`
          : `${reason.timeoutMs / 1000}s waiting for first event`;
        console.warn(`[DISPATCH:${rid}] Watchdog: ${label}, timing out session ${sessionId}`);
        onEvent({
          type: 'session.error',
          data: {
            message: reason.kind === 'between-events'
              ? `No response for ${reason.timeoutMs / 1000 / 60} minutes`
              : 'Session not responding (connection may be stale)',
            restorePrompt: true,
          },
        });
        void completeDispatch('timeout');
        unsubscribe();
      },
    });
    
    const handleEvent = (event: SessionEvent) => {
      if (dispatchCompleted) return;
      watchdog?.notifyEvent(event.type);
      dispatchState.notifyActivity(sessionId, event.type);
      if (isModelOutputEvent(event.type)) sawModelOutput = true;
      if (isModelOutputEvent(event.type) || ACCEPTANCE_EVENTS.has(event.type)) settleAcceptance(true);
      if (event.type === 'assistant.usage') {
        // Usage with no token counts and no SDK billing figure is not accounting:
        // the dispatch is then charged an estimate at its end.
        if (recordUsageEvent(sessionId, event, priceCtx.pricedModels)) sawUsage = true;
      }
      const attempt = (transientAttempt ?? 0) + 1;
      if (event.type === 'session.error' && !sawModelOutput && attempt <= TRANSIENT_RETRY_MAX
        && isTransientTurnError((event.data as { message?: unknown } | undefined)?.message)) {
        retryScheduled = true;
      }
      if (event.type === 'session.error' && isClientAuthError((event.data as { message?: unknown } | undefined)?.message)) {
        sessionManager.markClientAuthFailed();
      }

      // Forward the SDK event to the client (no transformation — caco.* events
      // are emitted directly by their tool handlers). One exception: annotate a
      // session.idle that is about to be superseded by an auto-continuation with
      // `willAutoContinue` so the client suppresses the "session complete" browser
      // notification for this spurious idle (the server immediately re-dispatches).
      if (event.type === 'session.idle' && sessionManager.hasPendingAutoContinue(sessionId)) {
        onEvent({
          ...event,
          data: { ...(event.data ?? {}), willAutoContinue: true },
        } as SessionEvent);
      } else if (event.type === 'session.error' && !sawModelOutput && !retryScheduled && humanRooted === true) {
        // An SDK error before any output (e.g. lost credentials): the client
        // cleared the well on send, so tell it to put the user's text back.
        onEvent({ ...event, data: { ...(event.data ?? {}), restorePrompt: true } } as SessionEvent);
      } else {
        onEvent(event);
      }
      // reload signal. Extracted so each event hook stays inspectable.
      applyDispatchEventEffects(sessionId, event, {
        autoAddFileContext,
        onEvent,
        cacoToolNames: () => new Set(sessionManager.getCacoToolCatalog().map(t => t.name)),
        onTurnUsage: turn => { perTurn.push(turn); },
        onModelSwitch: change => { switchedDuringRequest = change; },
        resolveRates: modelId => resolveUsageRates(priceCtx.pricedModels, modelId).rates,
      });

      if (event.type === 'session.idle' || event.type === 'session.error') {
        const wasIdle = event.type === 'session.idle';
        void completeDispatch(event.type).then(() => {
          // After the dispatch is fully torn down (session no longer busy), route
          // the idle through the single idle authority (spec-idle-authority): it
          // classifies false idle (reveal → auto-continue, suppress completion
          // signals) vs real idle (mark unobserved + herd wake + quota). An
          // errored dispatch is never an idle, so nothing propagates.
          if (wasIdle) handleIdle(sessionId, { needsObservation: needsObservation ?? false, ...(offerBaseline && { offerBaseline }), humanRooted: humanRooted === true }, effectiveCorrelationId);
          else if (retryScheduled) {
            scheduleNetworkRetry(sessionId, (transientAttempt ?? 0) + 1, {
              needsObservation, offerBaseline, humanRooted: humanRooted === true, lineage: startedLineage,
            });
          } else {
            // A failed turn never reaches the idle authority, so a reveal it made
            // would stay pending forever (and hold the restart gate). Drop it.
            sessionManager.clearPendingTools(sessionId);
          }
        });
        unsubscribe();
      }
    };

    unsubscribe = (session as unknown as { on: (cb: SDKEventCallback) => () => void }).on(handleEvent);
    watchdog?.reset();
    
    // Send message — fire-and-forget. The send RPC may outlive the actual
    // session processing (SDK can be slow to ack), so we don't await it.
    // Events stream via session.on(handleEvent) regardless.
    // Note: startDispatch is already done at the top of this function.
    broadcastGlobalEvent({ type: 'session.busy', data: { sessionId, isBusy: true } });

    console.log(`[DISPATCH:${rid}] Sending to SDK for session ${sessionId}`);
    try {
      if (beforeSend) await beforeSend();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DISPATCH:${rid}] Send error:`, message);
      onEvent({ type: 'session.error', data: { message, restorePrompt: true } });
      void completeDispatch('send error');
      unsubscribe();
      throw err;
    }

    // Commit admission at the SDK handoff (spec-runaway-safety): every fallible
    // preparation is behind us and nothing awaits between here and sendStream, so
    // a refusal here, or any earlier failure, has spent no budget, reset no window
    // and cleared no notice or offer.
    const final = admitDispatch(sessionId, kind);
    if (!final.ok) {
      unsubscribe();
      throw new DispatchHttpError(final.status, final.message, final.code);
    }
    try { onAdmitted?.(); } catch (err) {
      console.warn(`[DISPATCH:${rid}] onAdmitted failed: ${(err as Error)?.name ?? 'error'}`);
    }

    try {
      const sendPromise = sessionManager.sendStream(sessionId, modelPrompt, messageOptions);
      sendStarted = true;
      sendPromise.then(() => settleAcceptance(true), () => {});
      // The message (with any reminder) is now handed to the SDK, so it is safe to
      // advance the reminder signature. A send rejection retries with the same
      // messageOptions (reminder preserved); a pre-send throw skips this, so an
      // unchanged deferred set re-emits on the next dispatch.
      reminder.commit();

      sendPromise.catch((err: unknown) => {
        if (dispatchCompleted) return;
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[DISPATCH:${rid}] Async send error:`, message);

        const isSessionLost = message.includes('Session not found') || message.includes('session.send failed');
        if (isSessionLost && !retried) {
          retried = true;
          console.log(`[DISPATCH:${rid}] Session lost by SDK, retrying with fresh resume`);
          onEvent({ type: 'session.info', data: { message: 'Reconnecting...' } });
          void retryWithFreshClient({
            sessionId,
            messageOptions,
            handleEvent,
            abortOriginal: () => sessionManager.abortStaleGeneration(sessionId),
            isCompleted: () => dispatchCompleted,
            dropStaleSession: (id) => sessionManager.dropStaleSession(id),
            ensureClientHealthy: () => sessionManager.ensureClientHealthy(),
            resume: () => sessionManager.resume(sessionId, automationConfig()).then(() => {}),
            getSession: (id) => sessionManager.getSession(id),
            beforeSend,
            admit: () => {
              const a = admitDispatch(sessionId, 'auto');
              if (!a.ok) resendRefusal = a.message;
              return a.ok;
            },
            resetWatchdog: () => watchdog?.reset(),
            unsubscribe,
          }).then((newUnsubscribe) => {
            if (newUnsubscribe) {
              unsubscribe = newUnsubscribe;
              settleAcceptance(true);
            } else if (!dispatchCompleted) {
              // A null result means we did NOT resend. If the dispatch already
              // completed, the original finished on its own — nothing to report.
              console.error(`[DISPATCH:${rid}] Retry failed`);
              onEvent({ type: 'session.error', data: { message: resendRefusal ?? 'Session not responding after retry', restorePrompt: true } });
              void completeDispatch('retry-failed');
            }
          });
          return;
        }

        if (isSessionLost) {
          onEvent({ type: 'session.error', data: { message: 'Session expired - please start a new session', restorePrompt: true } });
        } else {
          onEvent({ type: 'session.error', data: { message, restorePrompt: true } });
        }

        void completeDispatch('send error');
        unsubscribe();
      });
    } catch (err) {
      // sendStream threw before anything reached the SDK: return the reservation.
      if (!sendStarted) releaseAdmission(sessionId, kind);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DISPATCH:${rid}] Send error:`, message);
      onEvent({ type: 'session.error', data: { message, restorePrompt: true } });
      void completeDispatch('send error');
      unsubscribe();
      throw err;
    }
    
    // Send succeeded — function resolves. Event streaming continues in background.
    
  } catch (error) {
    if (!dispatchCompleted) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[DISPATCH:${rid}] Outer error:`, message);
      onEvent({
        type: 'session.error',
        data: {
          message, restorePrompt: true,
          ...(error instanceof SessionInUseError && { code: 'SESSION_IN_USE' }),
          ...(error instanceof DispatchHttpError && error.code && { code: error.code }),
        },
      });
      await completeDispatch('outer-error');
      if (!sendStarted) throw error;
    }
  }

  // An automated caller that counts deliveries (herd wakes) waits for the SDK to
  // accept this logical send, bounded; a rejected or silent send is reported.
  if (awaitAcceptanceMs && sendStarted) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const accepted = await Promise.race([
      acceptance,
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), awaitAcceptanceMs); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!accepted) throw new DispatchHttpError(502, 'The message was not accepted by the session', 'SEND_REJECTED');
  }
}

/**
 * POST /api/sessions/:sessionId/cancel - Cancel current streaming
 */
router.post('/sessions/:sessionId/cancel', async (req: Request, res: Response) => {
  const sessionId = req.params.sessionId as string;
  
  updateSessionMeta(sessionId, meta => {
    if (meta.responseOptions) meta.responseOptions = undefined;
  }, { createIfMissing: false });

  // A user Stop is not a failure. Emitted before the abort so it settles a
  // running wake or slug run first; the abort's idle/error then finds it settled.
  if (sessionManager.isBusy(sessionId)) emitTurnOutcome(sessionId, 'cancelled', 'stopped by user');
  // Stop also cancels a pending network retry (spec-transient-retry).
  else if (cancelTransientRetry(sessionId)) {
    emitTurnOutcome(sessionId, 'cancelled', 'stopped by user');
    broadcastEvent(sessionId, { type: 'session.info', data: { message: 'Retry cancelled.' } });
  }
  
  const { forced } = await sessionManager.cancelSession(sessionId);
  if (forced) {
    broadcastGlobalEvent({ type: 'session.busy', data: { sessionId, isBusy: false } });
  }
  
  res.json({ ok: true, forced });
});

export { router };

const MAX_CONTEXT_FILES = 10;

/**
 * Auto-add file paths to session context when agent uses edit/create tools.
 * Keeps the last 3 files in the context footer. Newest at end, oldest evicted.
 */
function autoAddFileContext(
  sessionId: string,
  path: string
): void {
  let broadcastContext: Record<string, string[]> | undefined;
  const persisted = updateSessionMeta(sessionId, meta => {
    const context = { ...((meta.context as Record<string, string[]> | undefined) ?? {}) };
    let files = context.files ?? [];

    // Move to end if already present, otherwise append
    files = files.filter(f => f !== path);
    files.push(path);

    // Keep only the last N files
    if (files.length > MAX_CONTEXT_FILES) {
      files = files.slice(-MAX_CONTEXT_FILES);
    }

    context.files = files;
    broadcastContext = context;
    meta.context = context;
  }, { createIfMissing: false });
  if (!persisted || !broadcastContext) return;

  broadcastEvent(sessionId, {
    type: 'caco.context',
    data: { reason: 'changed', context: broadcastContext, setName: 'files' }
  } as unknown as SessionEvent);
}
