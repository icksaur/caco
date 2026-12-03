/**
 * spec-runaway-safety A5/A6: the client breaker toast and its two actions.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const toast = vi.hoisted(() => ({ showToast: vi.fn(), hideToast: vi.fn() }));
const ws = vi.hoisted(() => ({ global: [] as Array<(e: { type: string; data: unknown }) => void>, reconnect: [] as Array<() => void> }));

vi.mock('../../public/ts/toast.js', () => toast);
vi.mock('../../public/ts/websocket.js', () => ({
  onGlobalEvent: (h: (e: { type: string; data: unknown }) => void) => { ws.global.push(h); return () => {}; },
  onReconnect: (h: () => void) => { ws.reconnect.push(h); return () => {}; },
}));

import { applyBreakerState, initCostBreakerUi, _resetCostBreakerUi, type BreakerState } from '../../public/ts/cost-breaker-ui.js';

const latched: BreakerState = { latched: true, humanAllowed: false, trip: 1, window: 'hour', hourCredits: 5100, dayCredits: 5100, limits: { perHour: 5000, perDay: 30000 } };
type Action = { label: string; onClick: () => void };
const lastActions = (): Action[] => (toast.showToast.mock.calls.at(-1)![1] as { actions: Action[] }).actions;

beforeEach(() => {
  vi.clearAllMocks();
  _resetCostBreakerUi();
});

describe('cost breaker toast', () => {
  it('shows a latched breaker once per trip with both actions, and hides when cleared', () => {
    applyBreakerState(latched);
    applyBreakerState(latched);
    expect(toast.showToast).toHaveBeenCalledTimes(1);
    expect(lastActions().map(a => a.label)).toEqual(['Allow my messages', 'Resume automation']);
    applyBreakerState({ ...latched, humanAllowed: true });
    expect(lastActions().map(a => a.label)).toEqual(['Resume automation']);
    applyBreakerState({ ...latched, latched: false });
    expect(toast.hideToast).toHaveBeenCalled();
  });

  it('the actions POST the breaker routes and show a refusal', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, state: { ...latched, humanAllowed: true } }) })
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'still over the hourly limit', code: 'COST_BREAKER_OVER_LIMIT' }) });
    vi.stubGlobal('fetch', fetchMock);
    applyBreakerState(latched);
    lastActions()[0].onClick();
    await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledWith('/api/cost-breaker/allow-human', expect.objectContaining({ method: 'POST' })); });
    await vi.waitFor(() => { expect(lastActions().map(a => a.label)).toEqual(['Resume automation']); });
    lastActions()[0].onClick();
    await vi.waitFor(() => { expect(toast.showToast).toHaveBeenLastCalledWith('still over the hourly limit'); });
    vi.unstubAllGlobals();
  });

  it('reads the state on load and reconnect, and follows the live event', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => latched });
    vi.stubGlobal('fetch', fetchMock);
    initCostBreakerUi();
    await vi.waitFor(() => { expect(toast.showToast).toHaveBeenCalledTimes(1); });
    ws.global[0]({ type: 'caco.costBreaker', data: { ...latched, latched: false } });
    expect(toast.hideToast).toHaveBeenCalled();
    ws.reconnect[0]();
    await vi.waitFor(() => { expect(toast.showToast).toHaveBeenCalledTimes(2); });
    vi.unstubAllGlobals();
  });
});
