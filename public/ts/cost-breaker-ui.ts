/**
 * Cost breaker banner (spec-runaway-safety Layer 4).
 *
 * A persistent banner, separate from the toast, that shows the instance
 * breaker state with its two actions: "Allow my messages" (human turns only)
 * and "Resume automation" (clears the latch once the hourly window is under its
 * limit). A failed action shows its error inline and keeps the buttons; other
 * toasts never replace it. It disappears only when the state clears. State
 * arrives in the session resume payload, on page load and WebSocket reconnect
 * (GET /api/cost-breaker), and live through the `caco.costBreaker` global event.
 */

import { onGlobalEvent, onReconnect } from './websocket.js';
import { humanHeaders } from './human-token.js';
import { clearBreakerNotices } from './safety-notice-ui.js';

export interface BreakerState {
  latched: boolean;
  humanAllowed: boolean;
  trip?: number;
  window?: 'hour' | 'day';
  hourCredits: number;
  dayCredits: number;
  limits: { perHour: number; perDay: number };
}

let current: BreakerState | null = null;
let errorText = '';
let pending = false;

function banner(): HTMLElement {
  let el = document.getElementById('costBreakerBanner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'costBreakerBanner';
    el.className = 'cost-breaker-banner';
    el.setAttribute('role', 'alert');
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

function button(label: string, path: 'allow-human' | 'reset'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'cost-breaker-action';
  b.textContent = label;
  b.disabled = pending;
  b.addEventListener('click', () => { void act(path); });
  return b;
}

function render(): void {
  const el = banner();
  const state = current;
  if (!state?.latched) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  const spent = `${Math.round(state.hourCredits)} credits in the last hour, ${Math.round(state.dayCredits)} today`;
  const text = document.createElement('span');
  text.className = 'cost-breaker-message';
  text.textContent = state.humanAllowed
    ? `Cost breaker: automation is stopped (${spent}). Your messages are allowed.`
    : `Cost breaker tripped: Caco stopped all turns (${spent}).`;
  const actions = document.createElement('span');
  actions.className = 'cost-breaker-actions';
  if (!state.humanAllowed) actions.appendChild(button('Allow my messages', 'allow-human'));
  actions.appendChild(button('Resume automation', 'reset'));
  const error = document.createElement('span');
  error.className = 'cost-breaker-error';
  error.textContent = errorText;
  error.hidden = !errorText;
  el.replaceChildren(text, actions, error);
  el.hidden = false;
}

async function act(path: 'allow-human' | 'reset'): Promise<void> {
  pending = true;
  errorText = '';
  render();
  try {
    const res = await fetch(`/api/cost-breaker/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...humanHeaders() } });
    const data = await res.json().catch(() => ({})) as { error?: string; state?: BreakerState };
    if (!res.ok) errorText = data.error || `HTTP ${res.status}`;
    else if (data.state) current = data.state;
  } catch (e) {
    errorText = `Cost breaker action failed: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    pending = false;
    render();
  }
}

/** Render a breaker state. A new trip or permission clears a stale error. */
export function applyBreakerState(state: BreakerState | null | undefined): void {
  if (!state) return;
  const changed = !current || current.latched !== state.latched || current.trip !== state.trip || current.humanAllowed !== state.humanAllowed;
  current = state;
  if (changed) errorText = '';
  if (!state.latched) clearBreakerNotices();
  render();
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
  current = null;
  errorText = '';
  pending = false;
  document.getElementById('costBreakerBanner')?.remove();
}
