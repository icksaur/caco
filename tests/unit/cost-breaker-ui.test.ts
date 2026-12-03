// @vitest-environment jsdom
/**
 * spec-runaway-safety A5/A6 (review 7): the persistent cost breaker banner and
 * its two actions. Separate from the toast: a failed action shows its error
 * inline and keeps both buttons, and it leaves only when the state clears.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const ws = vi.hoisted(() => ({ global: [] as Array<(e: { type: string; data: unknown }) => void>, reconnect: [] as Array<() => void> }));

vi.mock('../../public/ts/websocket.js', () => ({
  onGlobalEvent: (h: (e: { type: string; data: unknown }) => void) => { ws.global.push(h); return () => {}; },
  onReconnect: (h: () => void) => { ws.reconnect.push(h); return () => {}; },
}));
vi.mock('../../public/ts/human-token.js', () => ({ humanHeaders: () => ({ 'X-Caco-Human': 'page-token' }) }));

import { applyBreakerState, initCostBreakerUi, _resetCostBreakerUi, type BreakerState } from '../../public/ts/cost-breaker-ui.js';
import { showToast } from '../../public/ts/toast.js';

const latched: BreakerState = { latched: true, humanAllowed: false, trip: 1, window: 'hour', hourCredits: 5100, dayCredits: 5100, limits: { perHour: 5000, perDay: 30000 } };
const bannerEl = () => document.getElementById('costBreakerBanner');
const labels = () => [...(bannerEl()?.querySelectorAll('button') ?? [])].map(b => b.textContent);
const click = (label: string) => [...bannerEl()!.querySelectorAll('button')].find(b => b.textContent === label)!.click();
const errorText = () => bannerEl()?.querySelector('.cost-breaker-error')?.textContent ?? '';

beforeEach(() => {
  _resetCostBreakerUi();
  document.body.innerHTML = '<div id="toast" class="toast hidden"><span class="toast-message"></span></div>';
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('cost breaker banner', () => {
  it('shows a latched breaker with both actions, drops "Allow" once allowed, and hides when cleared', () => {
    applyBreakerState(latched);
    expect(bannerEl()!.hidden).toBe(false);
    expect(labels()).toEqual(['Allow my messages', 'Resume automation']);
    applyBreakerState({ ...latched, humanAllowed: true });
    expect(labels()).toEqual(['Resume automation']);
    applyBreakerState({ ...latched, latched: false });
    expect(bannerEl()!.hidden).toBe(true);
  });

  it('a failed action shows its error inline and keeps both buttons; the actions carry the UI token', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'still over the hourly limit', code: 'COST_BREAKER_OVER_LIMIT' }) });
    vi.stubGlobal('fetch', fetchMock);
    applyBreakerState(latched);
    click('Resume automation');
    await vi.waitFor(() => { expect(errorText()).toBe('still over the hourly limit'); });
    expect(labels()).toEqual(['Allow my messages', 'Resume automation']);
    expect(bannerEl()!.hidden).toBe(false);
    expect(fetchMock).toHaveBeenCalledWith('/api/cost-breaker/reset', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-Caco-Human': 'page-token' }) }));
  });

  it('a network failure is shown inline too, and a later success applies the returned state', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, state: { ...latched, humanAllowed: true } }) });
    vi.stubGlobal('fetch', fetchMock);
    applyBreakerState(latched);
    click('Allow my messages');
    await vi.waitFor(() => { expect(errorText()).toContain('offline'); });
    click('Allow my messages');
    await vi.waitFor(() => { expect(labels()).toEqual(['Resume automation']); });
    expect(errorText()).toBe('');
  });

  it('an unrelated toast does not replace or hide the banner', () => {
    applyBreakerState(latched);
    showToast('Something else failed');
    showToast('Session force-stopped', { type: 'info', autoHideMs: 3000 });
    expect(bannerEl()!.hidden).toBe(false);
    expect(labels()).toEqual(['Allow my messages', 'Resume automation']);
  });

  it('reads the state on load and reconnect, and follows the live event', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => latched });
    vi.stubGlobal('fetch', fetchMock);
    initCostBreakerUi();
    await vi.waitFor(() => { expect(bannerEl()?.hidden).toBe(false); });
    ws.global[0]({ type: 'caco.costBreaker', data: { ...latched, latched: false } });
    expect(bannerEl()!.hidden).toBe(true);
    ws.reconnect[0]();
    await vi.waitFor(() => { expect(bannerEl()!.hidden).toBe(false); });
  });
});
