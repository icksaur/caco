// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Usage applet view toggle (spec-usage-month U7): runs the real script in jsdom
 *  with a stubbed fetch. */

const dir = join(__dirname, '../../applets/usage');
const html = readFileSync(join(dir, 'content.html'), 'utf8');
const script = readFileSync(join(dir, 'script.js'), 'utf8');

const hourly = { buckets: [{ hour: '2026-11-30T10:00:00.000Z', credits: 2, pricedRequests: 1, unpricedRequests: 0, inputTokens: 1, cachedTokens: 0, outputTokens: 1 }] };
const daily = { buckets: [
  { day: '2026-11-29', credits: 5, pricedRequests: 2, unpricedRequests: 0, inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
  { day: '2026-11-30', credits: 1, pricedRequests: 1, unpricedRequests: 0, inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
] };

let fetchMock: ReturnType<typeof vi.fn>;

const store = new Map<string, string>();
const memoryStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
};

async function boot(saved?: string) {
  document.body.innerHTML = html;
  vi.stubGlobal('localStorage', memoryStorage);
  memoryStorage.clear();
  if (saved !== undefined) memoryStorage.setItem('caco:usage:view', saved);
  fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => (url.includes('daily') ? daily : hourly) }));
  vi.stubGlobal('fetch', fetchMock);
  new Function(script)();
  await new Promise(r => setTimeout(r, 0));
}

const text = (id: string) => document.getElementById(id)!.textContent;
const bars = () => [...document.querySelectorAll<HTMLElement>('.usage-bar-col')];

describe('usage applet views', () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it('defaults to 7 days hourly', async () => {
    await boot();
    expect(fetchMock).toHaveBeenCalledWith('api/usage/hourly?days=7');
    expect(text('usage-chart-caption')).toBe('Credits per hour · past 7 days');
    expect(text('usage-summary')).toBe('2.0 cr over 7d');
  });

  it('switches to 30 days daily, labels UTC days, and remembers the choice', async () => {
    await boot();
    document.getElementById('usage-view-30d')!.click();
    await new Promise(r => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenLastCalledWith('api/usage/daily?days=30');
    expect(text('usage-chart-caption')).toBe('Credits per UTC day · past 30 days');
    expect(text('usage-summary')).toBe('6.0 cr over 30d');
    expect(bars()).toHaveLength(2);
    expect(bars()[0].title.startsWith('2026-11-29 (UTC day)')).toBe(true);
    expect(memoryStorage.getItem('caco:usage:view')).toBe('30d');
    expect(document.getElementById('usage-view-30d')!.classList.contains('active')).toBe(true);
  });

  it('restores the saved view on load, and ignores an invalid one', async () => {
    await boot('30d');
    expect(fetchMock).toHaveBeenCalledWith('api/usage/daily?days=30');
    await boot('bogus');
    expect(fetchMock).toHaveBeenCalledWith('api/usage/hourly?days=7');
  });

  it('ignores a late response for the view it left', async () => {
    let releaseHourly!: () => void;
    await boot();
    const impl = (url: string): Promise<unknown> => (url.includes('hourly')
      ? new Promise(res => { releaseHourly = () => { res({ ok: true, json: () => Promise.resolve(hourly) }); }; })
      : Promise.resolve({ ok: true, json: () => Promise.resolve(daily) }));
    fetchMock.mockImplementation(impl as never);
    document.getElementById('usage-refresh')!.click();
    document.getElementById('usage-view-30d')!.click();
    await new Promise(r => setTimeout(r, 0));
    releaseHourly();
    await new Promise(r => setTimeout(r, 0));
    expect(text('usage-summary')).toBe('6.0 cr over 30d');
    expect(bars()).toHaveLength(2);
  });

  it('refresh reloads the current view', async () => {
    await boot('30d');
    document.getElementById('usage-refresh')!.click();
    await new Promise(r => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('api/usage/daily?days=30');
  });
});
