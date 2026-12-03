/**
 * Cost breaker toast (spec-runaway-safety Layer 4).
 *
 * Shows the instance breaker state with its two actions: "Allow my messages"
 * (human turns only) and "Resume automation" (clears the latch once the hourly
 * window is under its limit). State arrives in the session resume payload, on
 * page load and WebSocket reconnect (GET /api/cost-breaker), and live through
 * the `caco.costBreaker` global event, so a reloaded page shows it.
 */

import { onGlobalEvent, onReconnect } from './websocket.js';
import { showToast, hideToast } from './toast.js';

export interface BreakerState {
  latched: boolean;
  humanAllowed: boolean;
  trip?: number;
  window?: 'hour' | 'day';
  hourCredits: number;
  dayCredits: number;
  limits: { perHour: number; perDay: number };
}

let shown: string | null = null;

async function act(path: 'allow-human' | 'reset'): Promise<void> {
  try {
    const res = await fetch(`/api/cost-breaker/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    const data = await res.json().catch(() => ({})) as { error?: string; state?: BreakerState };
    if (!res.ok) {
      showToast(data.error || `HTTP ${res.status}`);
      shown = null;
      return;
    }
    if (data.state) applyBreakerState(data.state);
  } catch (e) {
    showToast(`Cost breaker action failed: ${e instanceof Error ? e.message : String(e)}`);
    shown = null;
  }
}

/** Render a breaker state. Idempotent: the same trip and permission is shown once. */
export function applyBreakerState(state: BreakerState | null | undefined): void {
  if (!state) return;
  if (!state.latched) {
    if (shown) hideToast();
    shown = null;
    return;
  }
  const key = `${state.trip ?? 0}:${state.humanAllowed}`;
  if (shown === key) return;
  shown = key;
  const spent = `${Math.round(state.hourCredits)} credits in the last hour, ${Math.round(state.dayCredits)} today`;
  const message = state.humanAllowed
    ? `Cost breaker: automation is stopped (${spent}). Your messages are allowed.`
    : `Cost breaker tripped: Caco stopped all turns (${spent}).`;
  showToast(message, {
    type: 'error',
    actions: [
      ...(state.humanAllowed ? [] : [{ label: 'Allow my messages', onClick: () => { void act('allow-human'); } }]),
      { label: 'Resume automation', onClick: () => { void act('reset'); } },
    ],
  });
}

async function refresh(): Promise<void> {
  try {
    const res = await fetch('/api/cost-breaker');
    if (res.ok) applyBreakerState(await res.json() as BreakerState);
  } catch { /* the next reconnect or event retries */ }
}

let inited = false;

export function initCostBreakerUi(): void {
  if (inited) return;
  inited = true;
  onGlobalEvent(event => {
    if (event.type === 'caco.costBreaker') applyBreakerState(event.data as unknown as BreakerState);
  });
  onReconnect(() => { void refresh(); });
  void refresh();
}

/** Test seam. */
export function _resetCostBreakerUi(): void {
  shown = null;
}
