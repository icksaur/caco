/**
 * Context Footer
 * 
 * Left side: recently edited files as clickable links.
 * Center: token usage percentage.
 * Right side: model name + clickable cwd.
 * Description row: session name, git, applet links.
 * Updated via WebSocket events or on session load.
 */

import { withBase } from './base-path.js';
import { regions } from './dom-regions.js';
import { formatContextFiles, formatStatusParts, escapeHtml } from './ui-utils.js';
import { getActiveSessionId, getAvailableModels } from './app-state.js';
import { computeNetCreditsSaved, resolveModelRates, cacheMissCredits } from './saved-pricing.js';
export interface SessionContext {
  files?: string[];
  [key: string]: string[] | undefined;
}

let ownerSessionId: string | null = null;

/** The session that currently owns the footer. Usage / throughput / context-file
 *  updates for any other session are silently dropped. Set early on resume
 *  (before history loads, via setFooterOwner) so in-flight updates for the
 *  incoming session are accepted, and re-affirmed by the status renderers. This
 *  is the single footer-ownership pointer (formerly split between this module
 *  and ChatViewController.footerSessionId). */
export function setFooterOwner(sessionId: string | null): void {
  ownerSessionId = sessionId;
}

export function isFooterOwner(sessionId: string): boolean {
  return ownerSessionId === sessionId;
}

/** Active session's per-session context-window budget (absolute tokens), or
 *  null for the SDK default. Drives the usage pie's compaction denominator and
 *  the model-name tooltip's effective window. */
let activeBudgetTokens: number | null = null;

/** Active session's reasoning effort level, or null for the model default. */
let activeReasoningEffort: string | null = null;

const EFFORT_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xHigh' };

/** Last-rendered model display name, kept so setActiveContextBudget can refresh
 *  the model-name tooltip without a full status re-render. */
let currentModelDisplayName = '';

/** SDK default background-compaction threshold (fraction of the window). */
const DEFAULT_BG_THRESHOLD = 0.80;

function formatWindowTokens(n: number): string {
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v % 1 === 0 ? v.toFixed(0) : v.toFixed(1)}M`;
  }
  return `${Math.round(n / 1000)}K`;
}

/** Build the model-name tooltip: "Claude Opus 4.8 · 400K context window · High effort".
 *  Window is the override budget when set, else the model's full window.
 *  Effort label is omitted when null or equals the model default. */
function modelTitleFor(displayName: string): string {
  const model = getAvailableModels().find(m => m.id === activeModelId);
  const fullWindow = model?.contextWindow ?? 0;
  const effective = activeBudgetTokens && activeBudgetTokens > 0 ? activeBudgetTokens : fullWindow;
  const parts = [displayName];
  if (effective > 0) parts.push(`${formatWindowTokens(effective)} context window`);
  if (activeReasoningEffort) {
    const label = EFFORT_LABELS[activeReasoningEffort] ?? activeReasoningEffort;
    parts.push(`${label} effort`);
  }
  return parts.join(' · ');
}

/** The absolute token count at which background compaction starts, honoring the
 *  override. Mirrors the server's thresholdForBudget clamp. */
function backgroundCompactSize(tokenLimit: number): number {
  if (activeBudgetTokens && activeBudgetTokens > 0) {
    const ratio = activeBudgetTokens / tokenLimit;
    if (ratio < 0.95) {
      const clamped = Math.min(0.94, Math.max(0.05, ratio));
      return Math.round(clamped * tokenLimit);
    }
  }
  return Math.round(DEFAULT_BG_THRESHOLD * tokenLimit);
}

/** Set (or clear) the active session's context budget and refresh the pie + the
 *  model-name tooltip immediately. */
export function setActiveContextBudget(tokens: number | null): void {
  activeBudgetTokens = tokens && tokens > 0 ? tokens : null;
  refreshModelTooltip();
  // Re-render the cached usage pie against the new compaction denominator.
  const cached = ownerSessionId ? usageCache.get(ownerSessionId) : undefined;
  if (cached) renderUsage(cached.tokenLimit, cached.currentTokens);
}

/** Set (or clear) the active session's reasoning effort and refresh the model tooltip. */
export function setActiveReasoningEffort(effort: string | null): void {
  activeReasoningEffort = effort;
  refreshModelTooltip();
}

function refreshModelTooltip(): void {
  const modelEl = regions.footer.el.querySelector('.context-model span') as HTMLElement | null;
  if (modelEl && currentModelDisplayName) modelEl.title = modelTitleFor(currentModelDisplayName);
}

/**
 * Render file links in the context footer.
 */
export function renderContextFooter(context: SessionContext): void {
  const footer = regions.footer.el;
  
  const linksContainer = footer.querySelector('.context-links');
  if (!linksContainer) return;
  
  const allFiles = context.files ?? [];
  const recentFiles = allFiles.length > 3 ? allFiles.slice(-3) : allFiles;
  const files = formatContextFiles(recentFiles);
  // Read current active session at render time so session switches don't leave
  // stale IDs baked into file links. Falls back to the captured ID for callers
  // that render outside an active-session context (transitional states).
  const sid = getActiveSessionId() ?? ownerSessionId;
  const sessionPart = sid ? `session=${encodeURIComponent(sid)}&` : '';
  const links = files.map(({ name, path }) => {
    const encodedPath = encodeURIComponent(path);
    return `<a href="${withBase('/')}?${sessionPart}applet=files&openPath=${encodedPath}" title="${path}">${name}</a>`;
  });
  
  linksContainer.innerHTML = links.length
    ? links.join('<span class="context-sep">·</span>')
    : '';
  
  updateFooterVisibility();
}

/**
 * Render status for the new-chat view (model + cwd only, no session data).
 */
export function renderNewChatStatus(modelName: string, cwd: string): void {
  ownerSessionId = null;
  const footer = regions.footer.el;
  const { model, dirName, fullCwd } = formatStatusParts(modelName, cwd);

  // Row 1 right: (no session yet) — clear.
  const sessionEl = footer.querySelector('.context-session') as HTMLElement | null;
  if (sessionEl) sessionEl.innerHTML = '';

  // Row 2 left: model name.
  const modelEl = footer.querySelector('.context-model') as HTMLElement | null;
  if (modelEl) {
    currentModelDisplayName = model || '';
    modelEl.innerHTML = model ? `<span title="${escapeHtml(modelTitleFor(model))}">${escapeHtml(model)}</span>` : '';
  }

  // Row 2 right: cwd (no links without a session).
  const descEl = footer.querySelector('.context-description') as HTMLElement | null;
  if (descEl) descEl.innerHTML = dirName ? `<span title="${escapeHtml(fullCwd || '')}">${escapeHtml(dirName)}</span>` : '';

  updateFooterVisibility();
}

interface SessionStatusParams {
  modelName: string;
  cwd: string;
  hasGit?: boolean;
  sessionName?: string;
  sessionId: string;
  hasIcon?: boolean;
  gitBranch?: string | null;
}

/**
 * Render status for an active session (full metadata).
 */
export function renderSessionStatus(params: SessionStatusParams): void {
  const { modelName, cwd, hasGit = false, sessionName, sessionId, hasIcon, gitBranch } = params;
  ownerSessionId = sessionId;

  const footer = regions.footer.el;
  const { model, dirName, fullCwd } = formatStatusParts(modelName, cwd);

  // Row 1 right: gif icon + session name.
  const sessionEl = footer.querySelector('.context-session') as HTMLElement | null;
  if (sessionEl) {
    const sParts: string[] = [];
    if (hasIcon && sessionId) {
      sParts.push(`<img class="context-icon" src="${withBase(`/api/sessions/${encodeURIComponent(sessionId)}/icon`)}" alt="">`);
    }
    if (sessionName) sParts.push(`<span class="context-session-name">${escapeHtml(sessionName)}</span>`);
    sessionEl.innerHTML = sParts.join(' ');
  }

  // Row 2 left: model name.
  const modelEl = footer.querySelector('.context-model') as HTMLElement | null;
  if (modelEl) {
    currentModelDisplayName = model || '';
    modelEl.innerHTML = model ? `<span title="${escapeHtml(modelTitleFor(model))}">${escapeHtml(model)}</span>` : '';
  }

  // Row 2 right: dashboard + git + cwd-as-files-link.
  renderDescription(sessionId, hasGit, gitBranch, fullCwd, dirName);
  updateFooterVisibility();
}

function renderDescription(sessionId: string, hasGit = false, gitBranch?: string | null, fullCwd?: string, dirName?: string): void {
  const footer = regions.footer.el;
  const descEl = footer.querySelector('.context-description') as HTMLElement | null;
  if (!descEl) return;

  const encodedCwd = fullCwd ? encodeURIComponent(fullCwd) : '';
  const encodedSession = encodeURIComponent(sessionId);
  const appletLinks: string[] = [];
  if (hasGit && encodedCwd) {
    const gitLabel = gitBranch ? `⎇ ${escapeHtml(gitBranch)}` : 'git';
    appletLinks.push(`<a href="${withBase('/')}?session=${encodedSession}&applet=git-status&path=${encodedCwd}" class="footer-applet-link">${gitLabel}</a>`);
  }
  if (encodedCwd) {
    // Files link labeled with the cwd basename (per layout: "cwd string as files link").
    const label = dirName ? escapeHtml(dirName) : 'files';
    appletLinks.push(`<a href="${withBase('/')}?session=${encodedSession}&applet=files&openFinder=1&openFinderRoot=${encodedCwd}" class="footer-applet-link" title="${escapeHtml(fullCwd || '')}">${label}</a>`);
  }

  descEl.innerHTML = appletLinks.join(' ');
}

/**
 * Clear status from the footer.
 */
export function clearStatus(): void {
  ownerSessionId = null;
  const footer = regions.footer.el;
  for (const sel of ['.context-session', '.context-model', '.context-description']) {
    const el = footer.querySelector(sel);
    if (el) el.innerHTML = '';
  }
  updateFooterVisibility();
}

/**
 * Show footer if either side has content, hide if both empty.
 */
function updateFooterVisibility(): void {
  const footer = regions.footer.el;
  const links = footer.querySelector('.context-links');
  const session = footer.querySelector('.context-session');
  const model = footer.querySelector('.context-model');
  const hasContent =
    (links?.innerHTML || '') !== '' ||
    (session?.innerHTML || '') !== '' ||
    (model?.innerHTML || '') !== '';
  footer.classList.toggle('has-context', hasContent);
}

/**
 * Clear the context footer (files only — status is independent).
 */
export function clearContextFooter(): void {
  renderContextFooter({});
}

/**
 * Handle caco.context WebSocket event.
 */
export function handleContextEvent(data: { context: SessionContext }): void {
  renderContextFooter(data.context ?? {});
}

const PIE_GLYPHS = ['○', '◔', '◑', '◕', '●'];

const usageCache = new Map<string, { tokenLimit: number; currentTokens: number }>();

/**
 * Update context window usage display in footer.
 * Caches per session so it restores when switching back.
 */
export function updateContextUsage(data: { tokenLimit?: number; currentTokens?: number }, sessionId?: string): void {
  if (data.tokenLimit === null || data.tokenLimit === undefined || data.currentTokens === null || data.currentTokens === undefined) return;
  
  if (sessionId) {
    usageCache.set(sessionId, { tokenLimit: data.tokenLimit, currentTokens: data.currentTokens });
  }
  
  renderUsage(data.tokenLimit, data.currentTokens);
}

/**
 * Restore cached usage for a session, or clear if none cached.
 */
export function restoreContextUsage(sessionId: string): void {
  const cached = usageCache.get(sessionId);
  if (cached) {
    renderUsage(cached.tokenLimit, cached.currentTokens);
  } else {
    clearContextUsage();
  }
}

/**
 * Clear the usage display from the footer.
 */
export function clearContextUsage(): void {
  const footer = regions.footer.el;
  const usageEl = footer.querySelector('.context-usage');
  if (usageEl) usageEl.textContent = '';
  updateFooterVisibility();
}

function renderUsage(tokenLimit: number, currentTokens: number): void {
  const footer = regions.footer.el;
  const usageEl = footer.querySelector('.context-usage') as HTMLElement | null;
  if (!usageEl) return;
  
  // Denominator is the background-compaction point (honoring any override), not
  // the full window — that's where context actually gets summarized.
  const compactSize = backgroundCompactSize(tokenLimit);
  const pct = Math.round((currentTokens / compactSize) * 100);
  const glyphIdx = Math.min(Math.floor(pct / 25), 4);
  const glyph = PIE_GLYPHS[glyphIdx];
  const tooltip =
    `${currentTokens.toLocaleString()} / ${compactSize.toLocaleString()} before compaction (${pct}%)` +
    `\nfull window: ${tokenLimit.toLocaleString()} tokens`;
  
  usageEl.textContent = `${glyph} ${Math.min(pct, 100)}%`;
  usageEl.title = tooltip;
  updateFooterVisibility();
}

export interface ThroughputData {
  requestIn: number;
  requestCache: number;
  requestOut: number;
  totalIn: number;
  totalCache: number;
  totalOut: number;
  rateLimitCount: number;
  lastRateLimitAt?: string;
  workflowSavedTokens?: number;
  workflowRuns?: number;
  workflowVirtualCallsAvoided?: number;
  workflowRoundTripsSaved?: number;
  workflowCacheReplaySaved?: number;
  workflowCacheCompoundSaved?: number;
  workflowOutputDelta?: number;
  workflowTimeSavedMs?: number;
  totalWallMs?: number;
  shapingSavedTokens?: number;
  shapingShapeCount?: number;
  requestTurns?: number;
  requestReasoning?: number;
  requestToolCalls?: number;
  requestToolFailures?: number;
  requestWallMs?: number;
  totalTurns?: number;
  totalReasoning?: number;
  totalToolCalls?: number;
  totalToolFailures?: number;
  /** Session-lifetime credits, priced by the SERVER per turn at the model that
   *  ran it. Authoritative over any client re-price (the client knows only one
   *  active model). Absent on snapshots predating per-turn attribution. */
  totalCreditsPriced?: number;
  /** Turns the server could not price. > 0 means totalCreditsPriced under-reports. */
  totalTurnsUnpriced?: number;
  /** Net credits saved, priced by the server per turn at the model that ran it.
   *  Excludes the optimistic window replay. Absent on older servers. */
  savedCreditsPriced?: number;
  /** "If sequential" window-replay credits, priced the same way. Display only. */
  replayCreditsPriced?: number;
  /** Gross per-turn definition tokens currently omitted by dynamic deferral (spec
   *  -deferred-savings). An ESTIMATE of omitted known definitions, shown as a
   *  current-turn rate line in the tooltip. */
  deferredDefsTokens?: number;
  deferredDefsCount?: number;
  deferredDefsUnknown?: number;
  /** Session-lifetime SUM of the per-turn omitted-definition estimate (Slice C).
   *  Priced at the cache rate and folded into the credit headline; also shown as an
   *  accrued tooltip line. */
  deferredDefsTokensAccrued?: number;
  /** Session-lifetime fresh input tokens on cache-miss turns (zero cache read) and
   *  the miss-turn count (spec-footer-cache-miss). Priced at the input rate as the
   *  footer's red figure — a subset of totalIn. */
  coldMissInputTokens?: number;
  coldMissTurns?: number;
  updatedAt: string;
  known?: boolean;
}

function kAbbrev(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** Format a credit cost for the footer figures: two decimals under 10 credits,
 *  else a rounded, comma-grouped integer. Shared by the yellow spend and red
 *  cache-miss figures so they read identically. */
function fmtCostCr(c: number): string {
  return c < 10 ? c.toFixed(2) : Math.round(c).toLocaleString();
}

/** Active session's model id, stashed by updateStatus so renderThroughput
 *  can price the in/cache/out token classes. */
let activeModelId: string | null = null;
export function setActiveThroughputModel(modelId: string | null): void {
  activeModelId = modelId;
}

/** Compute the session's accumulated spend in AI credits.
 *
 *  Prefers `totalCreditsPriced`, which the SERVER accumulates by pricing each
 *  turn at the model that actually ran it. The client cannot reproduce that: it
 *  knows only one active model, so re-pricing the session totals is wrong for
 *  any multi-model session and impossible under Auto (no rates at all), which is
 *  why the figure used to disappear there.
 *
 *  Falls back to client-side pricing only for a snapshot that predates the
 *  server field. Returns null when neither source can price. */
function estimateCost(d: ThroughputData): number | null {
  if (typeof d.totalCreditsPriced === 'number') {
    // A server that priced nothing and has nothing unpriced has simply not run a
    // billable turn — fall through so an idle session shows no figure.
    if (d.totalCreditsPriced > 0 || (d.totalTurnsUnpriced ?? 0) > 0) return d.totalCreditsPriced;
    return null;
  }
  const rates = resolveModelRates(getAvailableModels(), activeModelId);
  if (!rates) return null;
  return (d.totalIn * rates.input + d.totalCache * rates.cache + d.totalOut * rates.output) / 1_000_000;
}


interface SavedPricing {
  /** Net credits saved — context savings that survive parallel tool calls, minus output cost. May be negative. */
  netCredits: number | null;
  /** Active model's per-MTOK rates, or null when unknown (e.g. Auto). */
  rates: { input: number; cache: number; output: number } | null;
}

/** Net credits saved. Prefers the server figure, priced per turn at the model
 *  that ran it (works under Auto). Falls back to pricing at the active model only
 *  for an older server. Window replay is never in it (spec-workflow-savings-model). */
function priceSaved(d: ThroughputData): SavedPricing {
  const rates = resolveModelRates(getAvailableModels(), activeModelId);
  if (typeof d.savedCreditsPriced === 'number') return { netCredits: d.savedCreditsPriced, rates };
  if (!rates) return { netCredits: null, rates: null };

  const fresh = d.workflowSavedTokens ?? 0;
  const compound = d.workflowCacheCompoundSaved ?? 0;
  const outputDelta = d.workflowOutputDelta ?? 0;
  const shaping = d.shapingSavedTokens ?? 0;
  const deferredDefs = d.deferredDefsTokensAccrued ?? 0;

  const netCredits = computeNetCreditsSaved(rates, { fresh, shaping, compound, outputDelta, deferredDefs });
  return { netCredits, rates };
}

function fmtCredits(c: number): string {
  const a = Math.abs(c);
  return a < 10 ? a.toFixed(2) : Math.round(a).toLocaleString();
}

/** Precise credit formatter for the math breakdown — keeps small per-class
 *  components legible (a component can be a tiny fraction of a credit). */
function fmtCr(c: number): string {
  const a = Math.abs(c);
  if (a >= 10) return Math.round(a).toLocaleString();
  if (a >= 0.01) return a.toFixed(2);
  if (a === 0) return '0';
  return a.toPrecision(2);
}

function fmtDuration(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const throughputCache = new Map<string, ThroughputData>();

export function updateThroughput(data: ThroughputData, sessionId?: string): void {
  if (sessionId) {
    throughputCache.set(sessionId, data);
  }
  renderThroughput(data);
}

export function restoreThroughput(sessionId: string): void {
  const cached = throughputCache.get(sessionId);
  if (cached) {
    renderThroughput(cached);
  } else {
    clearThroughput();
  }
  fetch(`/api/sessions/${sessionId}/throughput`)
    .then(r => r.json())
    .then((data: ThroughputData) => {
      if (getActiveSessionId() !== sessionId) return;
      throughputCache.set(sessionId, data);
      renderThroughput(data);
    })
    .catch(() => {});
}

/** Seed throughput from a bundled payload (the /resume response) instead of a
 *  separate GET /throughput round trip. Falls back to a fetch when the payload
 *  is absent (e.g. an older server during a rolling deploy). */
export function seedThroughput(sessionId: string, data: ThroughputData | null | undefined): void {
  if (!data) {
    restoreThroughput(sessionId);
    return;
  }
  throughputCache.set(sessionId, data);
  renderThroughput(data);
}

export function clearThroughput(): void {
  const footer = regions.footer.el;
  const el = footer.querySelector('.context-throughput');
  if (el) el.innerHTML = '';
  renderSaved({} as ThroughputData);
}

function renderThroughput(data: ThroughputData): void {
  const footer = regions.footer.el;
  const el = footer.querySelector('.context-throughput') as HTMLElement | null;
  if (!el) return;

  const turns = data.totalTurns ?? 0;
  const reasoning = data.totalReasoning ?? 0;
  const toolCalls = data.totalToolCalls ?? 0;
  const toolFails = data.totalToolFailures ?? 0;
  const wallMs = data.totalWallMs ?? 0;
  const wallNote = wallMs > 0 ? ` in ${(wallMs / 1000).toFixed(1)}s` : '';
  const failNote = toolFails > 0 ? ` (${toolFails} failed)` : '';
  const tooltip =
    `session: ${data.totalIn.toLocaleString()} in · ${data.totalCache.toLocaleString()} cache · ${data.totalOut.toLocaleString()} out` +
    `\nlast request: ${data.requestIn.toLocaleString()} in · ${data.requestCache.toLocaleString()} cache · ${data.requestOut.toLocaleString()} out` +
    `\nround trips: ${turns} turn${turns !== 1 ? 's' : ''}${wallNote} · ${reasoning.toLocaleString()} reasoning · ${toolCalls} tool call${toolCalls !== 1 ? 's' : ''}${failNote}`;

  // Token counts live in the tooltip only: the credit figure is the headline the
  // footer is for, and the in/cache/out breakdown restates what pricing already
  // summarizes. Keep them in `tooltip` — this is their only remaining surface.
  const cost = estimateCost(data);
  // A server figure that omits unpriceable turns is an under-report; say so
  // rather than presenting it as the full spend.
  const unpricedTurns = data.totalTurnsUnpriced ?? 0;
  const partial = unpricedTurns > 0 && typeof data.totalCreditsPriced === 'number';
  const costHtml = cost !== null
    ? ` <span class="tp-cost${partial ? ' partial' : ''}"${partial
        ? ` title="${escapeHtml(`excludes ${unpricedTurns} turn${unpricedTurns !== 1 ? 's' : ''} whose model could not be priced`)}"`
        : ''}>≈${fmtCostCr(cost)}cr</span>`
    : '';

  // Cache-miss slice: the portion of the yellow input spend billed fresh because those
  // turns read zero cache. Priced through the same resolveModelRates path, so the red
  // figure hides in lockstep with the yellow cost (Auto) and when there is no miss.
  // Deliberately NOT rewired to the server's per-turn figure: a cache miss is a
  // property of the prompt cache, orthogonal to which model ran, and it stays hidden
  // under Auto rather than being priced at an arbitrary model's rate.
  const missTok = data.coldMissInputTokens ?? 0;
  const missTurns = data.coldMissTurns ?? 0;
  const missCredits = cacheMissCredits(resolveModelRates(getAvailableModels(), activeModelId), missTok);
  const missHtml = missCredits !== null
    ? ` <span class="tp-cache-miss">×≈${fmtCostCr(missCredits)}cr</span>`
    : '';
  const missLine = missCredits !== null
    ? `\ncache misses: ${missTurns} turn${missTurns !== 1 ? 's' : ''} · ${missTok.toLocaleString()} tok re-encoded (≈${fmtCostCr(missCredits)}cr)`
    : '';

  const turnHtml = turns > 0 ? ` <span class="tp-turns">⟲${turns}</span>` : '';

  const tokenHtml = `<span title="${escapeHtml(tooltip + missLine)}">${costHtml}${missHtml}${turnHtml}</span>`;

  let rateLimitHtml = '';
  if (data.rateLimitCount > 0) {
    const lastAt = data.lastRateLimitAt ? ` (last ${new Date(data.lastRateLimitAt).toLocaleTimeString()})` : '';
    const rlTooltip = `${data.rateLimitCount} rate-limited call${data.rateLimitCount !== 1 ? 's' : ''}${lastAt}`;
    rateLimitHtml = ` <span class="ratelimit" title="${escapeHtml(rlTooltip)}">⚠${data.rateLimitCount}</span>`;
  }

  el.innerHTML = tokenHtml + rateLimitHtml;
  renderSaved(data);
}

/** Render the accumulated savings indicator next to the context usage pie.
 *  Glyph is net credits saved; the tooltip shows the token quantities and the
 *  exact credit arithmetic (rates expanded as perMtok/1000000). */
function renderSaved(data: ThroughputData): void {
  const footer = regions.footer.el;
  const el = footer.querySelector('.context-saved') as HTMLElement | null;
  if (!el) return;

  const fresh = data.workflowSavedTokens ?? 0;
  const compound = data.workflowCacheCompoundSaved ?? 0;
  const replay = data.workflowCacheReplaySaved ?? 0;
  const virtualCalls = data.workflowVirtualCallsAvoided ?? 0;
  const roundTrips = data.workflowRoundTripsSaved ?? 0;
  const outputDelta = data.workflowOutputDelta ?? 0;
  const shaping = data.shapingSavedTokens ?? 0;
  const deferredAccrued = data.deferredDefsTokensAccrued ?? 0;
  const inputSaved = fresh + shaping;
  // Cache class in the headline = compounding + accrued deferral (both sit in the
  // cacheable prefix). The window replay is shown apart: it assumes the collapsed
  // calls would have run sequentially, which parallel tool calls could avoid.
  const cacheClass = compound + deferredAccrued;
  const totalTokens = inputSaved + cacheClass;
  const timeSavedMs = data.workflowTimeSavedMs ?? 0;

  const { netCredits, rates } = priceSaved(data);

  let glyph: string;
  if (netCredits === null) glyph = `↯${kAbbrev(totalTokens)}`;
  else if (netCredits < 0) glyph = `↯−${fmtCredits(netCredits)}cr`;
  else glyph = `↯≈${fmtCredits(netCredits)}cr`;
  el.textContent = glyph;

  const n = (v: number) => v.toLocaleString();
  const turns = data.totalTurns ?? 0;
  const calls = data.totalToolCalls ?? 0;
  const batch = turns >= 3 && calls / turns > 1 ? calls / turns : 1;
  const lines: string[] = [
    `${n(virtualCalls)} virtual tool calls → ${n(roundTrips)} round trips saved (batching ×${batch.toFixed(1)})`,
  ];
  if (timeSavedMs > 0) lines.push(`~${fmtDuration(timeSavedMs)} round-trip time saved (accum)`);
  lines.push(
    `cache saved (accum est): lean ${n(compound)} tok`,
    `input saved (exact): shaping ${n(shaping)} + workflow ${n(fresh)} = ${n(inputSaved)} tok`,
    `output spent (script est): ${n(outputDelta)} tok`,
  );

  // Deferred tool definitions omitted from each sent tool block — a GROSS estimate of
  // omitted known definitions (see spec-deferred-savings). The per-turn rate line is
  // informational; the accrued sum (Slice C) is priced at the cache rate and folded
  // into the headline. The estimate is optimistic: "ever observed" ≠ "would be sent
  // this turn", and a warm defer/reveal cache-bust is billed separately, not netted.
  const deferredDefs = data.deferredDefsTokens ?? 0;
  const deferredCount = data.deferredDefsCount ?? 0;
  if (deferredCount > 0) {
    const unknown = data.deferredDefsUnknown ?? 0;
    const unknownNote = unknown > 0 ? ` · ${n(unknown)} unknown` : '';
    lines.push(`deferred defs (est): ~${n(deferredDefs)} tok/turn omitted (${n(deferredCount)} tool${deferredCount === 1 ? '' : 's'}${unknownNote})`);
  }
  if (deferredAccrued > 0) {
    lines.push(`deferred defs saved (accum est): ${n(deferredAccrued)} tok @ cache rate`);
  }

  if (typeof data.savedCreditsPriced === 'number') {
    lines.push(`net saved: ${netCredits! < 0 ? '−' : ''}${fmtCr(netCredits!)} cr (priced per turn at the model that ran it)`);
    if (replay > 0) {
      const rc = data.replayCreditsPriced ?? 0;
      lines.push(`if sequential (not in headline): +${n(replay)} replay tok ≈ ${fmtCr(rc)} cr`);
    }
  } else if (rates) {
    const PER = 1_000_000;
    const cacheCr = cacheClass * rates.cache / PER;
    const inputCr = inputSaved * rates.input / PER;
    const outputCr = outputDelta * rates.output / PER;
    const net = cacheCr + inputCr - outputCr;
    // Sign-fold the output term so the formula never prints "− −".
    const outSymOp = outputDelta >= 0 ? '−' : '+';
    const outCrOp = outputCr >= 0 ? '−' : '+';
    lines.push(
      `${n(cacheClass)}×${rates.cache}/${PER} + ${n(inputSaved)}×${rates.input}/${PER} ${outSymOp} ${n(Math.abs(outputDelta))}×${rates.output}/${PER}`,
      `= ${fmtCr(cacheCr)} + ${fmtCr(inputCr)} ${outCrOp} ${fmtCr(outputCr)} = ${net < 0 ? '−' : ''}${fmtCr(net)} cr`,
    );
  } else {
    lines.push(`rates unknown (Auto): ${n(totalTokens)} tok saved`);
  }

  el.title = lines.join('\n');
}
