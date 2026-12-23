/**
 * Context-budget math for the /session-context-window feature.
 *
 * A per-session budget is stored as an ABSOLUTE token count. The SDK's
 * infiniteSessions.backgroundCompactionThreshold is a FRACTION (0-1) of the
 * model's prompt-token limit. This module converts between them, matching the
 * runtime's denominator choice (max_prompt_tokens ?? max_context_window_tokens
 * ?? 128_000, per @github/copilot/app.js).
 */

export const DEFAULT_PROMPT_TOKEN_LIMIT = 128_000;

/** SDK default background-compaction threshold; clearing the override = this. */
export const SDK_DEFAULT_BACKGROUND_THRESHOLD = 0.80;

/** Strictly below the SDK's default bufferExhaustionThreshold (0.95) so the two
 *  never invert (which would disable background compaction). */
const MAX_BACKGROUND_THRESHOLD = 0.94;
const MIN_BACKGROUND_THRESHOLD = 0.05;

/** At or above this T/W ratio there is no meaningful cap → clear the override. */
const CLEAR_AT_RATIO = 0.95;

export interface ModelTokenLimits {
  maxPromptTokens?: number;
  maxContextWindowTokens?: number;
}

/**
 * The denominator the runtime uses for utilization. Returns 0 when unknown
 * (caller must reject — the fraction is undefined).
 */
export function promptTokenDenominator(limits: ModelTokenLimits | undefined): number {
  if (!limits) return 0;
  const w = limits.maxPromptTokens ?? limits.maxContextWindowTokens ?? 0;
  return w > 0 ? w : 0;
}

/**
 * Convert an absolute token budget to a backgroundCompactionThreshold fraction.
 *
 * Returns null when the budget should NOT be applied:
 *  - no budget (undefined/<=0),
 *  - W unknown (0),
 *  - T/W >= 0.95 (no meaningful cap — let the SDK default stand).
 *
 * Otherwise returns the fraction clamped to [0.05, 0.94].
 */
export function thresholdForBudget(
  budgetTokens: number | undefined,
  limits: ModelTokenLimits | undefined,
): number | null {
  if (!budgetTokens || !Number.isFinite(budgetTokens) || budgetTokens <= 0) return null;
  const w = promptTokenDenominator(limits);
  if (w === 0) return null;
  const ratio = budgetTokens / w;
  if (ratio >= CLEAR_AT_RATIO) return null;
  return Math.min(MAX_BACKGROUND_THRESHOLD, Math.max(MIN_BACKGROUND_THRESHOLD, ratio));
}

// New-session context cap (spec-new-session-context-cap).

/** Default cap for a new session on an expensive-to-rebuild model: this share of the window. */
export const DEFAULT_NEW_SESSION_CAP_FRACTION = 0.4;
/** A model qualifies when one full-window cache rebuild costs at least this many credits. */
export const CAP_FULL_REBUILD_CREDITS = 150;
/** A default cap that would land below this many tokens is not applied: the
 *  session starts uncapped, and its user owns the cost of that model. */
export const MIN_NEW_SESSION_CAP_TOKENS = 200_000;
/** A cache write costs this multiple of the input price (observed on Anthropic models). */
export const CACHE_WRITE_INPUT_MULTIPLIER = 1.25;
/** Valid default fractions; 0 turns the default off. */
export const MIN_CAP_FRACTION = 0.05;
export const MAX_CAP_FRACTION = 0.9;

/** Credits to rewrite the whole cache at a full window. */
export function fullRebuildCredits(windowTokens: number, inputPerMtok: number): number {
  return (windowTokens / 1_000_000) * inputPerMtok * CACHE_WRITE_INPUT_MULTIPLIER;
}

/**
 * The context budget a NEW session starts with, or undefined when it should start
 * uncapped: unknown window or price, fraction off, a model cheap enough to
 * rebuild at full size, or a cap that would fall below 200k tokens. Rounded to
 * the nearest 1,000 tokens.
 */
export function newSessionBudget(windowTokens: number, inputPerMtok: number | undefined, fraction: number): number | undefined {
  if (!(windowTokens > 0) || !(inputPerMtok !== undefined && inputPerMtok > 0)) return undefined;
  if (!(fraction >= MIN_CAP_FRACTION && fraction <= MAX_CAP_FRACTION)) return undefined;
  if (fullRebuildCredits(windowTokens, inputPerMtok) < CAP_FULL_REBUILD_CREDITS) return undefined;
  const budget = Math.round((fraction * windowTokens) / 1000) * 1000;
  return budget >= MIN_NEW_SESSION_CAP_TOKENS ? budget : undefined;
}

/** A stored `contextWindowDefault` preference value, or null when invalid. */
export function validCapFraction(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v === 0) return 0;
  return v >= MIN_CAP_FRACTION && v <= MAX_CAP_FRACTION ? v : null;
}
