import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  recordEnables, monthCounts, topEnabled, weekKey, flushToolEnableStats, parseEnabledKeys,
  backfillIfAbsent, _resetToolEnableStatsForTest,
} from '../../src/tool-enable-stats.js';
import { setToolPinned, getPinnedTools, withoutPinned, _resetToolPinsForTest } from '../../src/tool-pin-store.js';
import { buildContinuationPrompt, pinHint } from '../../src/auto-continue-runtime.js';
import { resolvePinTarget } from '../../src/routes/tool-pins.js';
import express from 'express';
import type { AddressInfo } from 'net';

vi.mock('../../src/tool-key-registry.js', async (orig) => ({
  ...(await orig<typeof import('../../src/tool-key-registry.js')>()),
  allLearnedKeys: () => ['workiq-ask', 'mail-SearchMessages'],
}));

const DAY = 24 * 60 * 60 * 1000;
const MON = Date.parse('2026-12-07T12:00:00Z'); // a Monday
let dir: string;
let clock = MON;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tool-pins-'));
  clock = MON;
  _resetToolEnableStatsForTest({ file: join(dir, 'stats.json'), now: () => clock });
  _resetToolPinsForTest(join(dir, 'pins.json'));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('re-enable counts (A1)', () => {
  it('buckets by UTC Monday', () => {
    expect(weekKey(MON)).toBe('2026-12-07');
    expect(weekKey(MON + 6 * DAY)).toBe('2026-12-07');
    expect(weekKey(MON - DAY)).toBe('2026-11-30');
  });

  it('sums the kept weeks and drops a fifth, even with no new enable', () => {
    recordEnables(['workiq-ask']);
    clock += 7 * DAY; recordEnables(['workiq-ask', 'mail-SearchMessages']);
    expect(monthCounts().get('workiq-ask')).toBe(2);
    clock += 21 * DAY; // the first week is now the fifth
    expect(monthCounts().get('workiq-ask')).toBe(1);
    clock += 7 * DAY; // everything expired, nothing recorded
    expect(monthCounts().size).toBe(0);
  });

  it('persists on flush and reloads', () => {
    recordEnables(['a-x', 'a-x']);
    flushToolEnableStats();
    _resetToolEnableStatsForTest({ file: join(dir, 'stats.json'), now: () => clock });
    expect(monthCounts().get('a-x')).toBe(2);
  });

  it('topEnabled sorts by count, then key, with min and exclude', () => {
    for (let i = 0; i < 3; i++) recordEnables(['b-y']);
    for (let i = 0; i < 3; i++) recordEnables(['a-x']);
    recordEnables(['c-z']);
    expect(topEnabled(2).map(t => t.key)).toEqual(['a-x', 'b-y']);
    expect(topEnabled(5, { min: 1, exclude: new Set(['a-x']) }).map(t => t.key)).toEqual(['b-y']);
  });
});

describe('backfill from session history (A2)', () => {
  const ev = (o: unknown) => JSON.stringify(o);
  const start = (id: string, at: string, names: string[]) => ev({ type: 'tool.execution_start', timestamp: at, data: { toolCallId: id, toolName: 'caco_enable_tools', arguments: { names } } });
  const done = (id: string, success: boolean, text: string) => ev({ type: 'tool.execution_complete', data: { toolCallId: id, success, result: { content: JSON.stringify({ textResultForLlm: text }) } } });
  const ok = (keys: string) => `Enabled 2 tool(s): ${keys}. They are NOT callable later in this response.`;

  it('counts only proven enables by their canonical keys, inside 28 days', async () => {
    const state = join(dir, 'state');
    mkdirSync(join(state, 's1'), { recursive: true });
    writeFileSync(join(state, 's1', 'events.jsonl'), [
      start('t1', '2026-12-06T10:00:00Z', ['ask', 'builtin:task']), done('t1', true, ok('workiq-ask, builtin:task')),
      start('t2', '2026-12-06T11:00:00Z', ['ask']), done('t2', false, 'caco_enable_tools failed'),
      start('t3', '2026-12-06T12:00:00Z', ['ask']),
      start('t4', '2026-10-01T12:00:00Z', ['ask']), done('t4', true, ok('workiq-ask, x-y')),
      start('t5', '2026-12-06T13:00:00Z', []), done('t5', true, '# Deferred Tools'),
    ].join('\n'));
    const n = await backfillIfAbsent(state);
    expect(n).toBe(1);
    expect(Object.fromEntries(monthCounts())).toEqual({ 'workiq-ask': 1, 'builtin:task': 1 });
    expect(existsSync(join(dir, 'stats.json'))).toBe(true);
  });

  it('keeps a live enable recorded during the scan, and never rescans', async () => {
    const state = join(dir, 'state2');
    mkdirSync(join(state, 's1'), { recursive: true });
    writeFileSync(join(state, 's1', 'events.jsonl'), start('t1', '2026-12-06T10:00:00Z', ['ask']) + '\n' + done('t1', true, ok('workiq-ask, b-c')));
    const p = backfillIfAbsent(state);
    recordEnables(['live-tool']);
    await p;
    expect(monthCounts().get('live-tool')).toBe(1);
    expect(monthCounts().get('workiq-ask')).toBe(1);
    expect(await backfillIfAbsent(state)).toBe(0);
    flushToolEnableStats();
    expect(JSON.parse(readFileSync(join(dir, 'stats.json'), 'utf8')).weeks['2026-12-07']['live-tool']).toBe(1);
  });

  it('parses the enabled keys from a result', () => {
    expect(parseEnabledKeys(ok('a-b, builtin:c'))).toEqual(['a-b', 'builtin:c']);
    expect(parseEnabledKeys('Already enabled (no change): a-b.')).toBeNull();
  });
});

describe('pins (A3, A4)', () => {
  it('round-trips and filters exclusions, keeping policy keys', () => {
    expect(setToolPinned('workiq-ask', true)).toBe(true);
    expect(setToolPinned('workiq-ask', true)).toBe(false);
    _resetToolPinsForTest(join(dir, 'pins.json'));
    expect([...getPinnedTools()]).toEqual(['workiq-ask']);
    expect(withoutPinned(['workiq-ask', 'mail-x'])).toEqual(['mail-x']);
    setToolPinned('builtin:bash', true);
    expect(withoutPinned(['builtin:bash'], new Set(['builtin:bash']))).toEqual(['builtin:bash']);
    expect(setToolPinned('workiq-ask', false)).toBe(true);
  });

  it('resolves full keys and unique bare names, refusing unknown and ambiguous ones', () => {
    const known = ['workiq-ask', 'ADO-repo_pull_request', 'github-search_code', 'ADO-search_code'];
    expect(resolvePinTarget('workiq-ask', known)).toEqual({ ok: true, key: 'workiq-ask' });
    expect(resolvePinTarget('ask', known)).toEqual({ ok: true, key: 'workiq-ask' });
    expect(resolvePinTarget('search_code', known)).toMatchObject({ ok: false, error: expect.stringContaining('use the full name') });
    expect(resolvePinTarget('repo_pull', known)).toMatchObject({ ok: false, error: expect.stringContaining('ADO-repo_pull_request') });
    expect(resolvePinTarget('nope', known)).toMatchObject({ ok: false, error: 'Unknown MCP tool "nope"' });
  });
});

describe('the pin hint in the continuation message (A5)', () => {
  const many = (key: string, n: number) => { for (let i = 0; i < n; i++) recordEnables([key]); };

  it('lists at most 3 unpinned tools over 20, by count', () => {
    many('mail-SearchMessages', 135); many('workiq-ask', 102); many('ADO-repo_pull_request', 98);
    many('teams-x', 75); many('rare-y', 20);
    setToolPinned('teams-x', true);
    const p = buildContinuationPrompt(['workiq-ask']);
    expect(p.startsWith('Enabled tools are now available for this request: workiq-ask.')).toBe(true);
    expect(p).toContain('For the user, no action needed by you');
    const lines = p.split('\n').filter(l => l.startsWith('/caco.pin-mcp-tool'));
    expect(lines).toEqual([
      '/caco.pin-mcp-tool mail-SearchMessages (re-enabled 135 times)',
      '/caco.pin-mcp-tool workiq-ask (re-enabled 102 times)',
      '/caco.pin-mcp-tool ADO-repo_pull_request (re-enabled 98 times)',
    ]);
  });

  it('adds nothing when no tool is over the threshold', () => {
    many('rare-y', 20);
    expect(pinHint()).toBe('');
    expect(buildContinuationPrompt(['x'])).not.toContain('\n');
  });
});

describe('pin routes (A4)', () => {
  it('only a same-origin page with the human token can pin; GET lists pins and counts', async () => {
    const { router } = await import('../../src/routes/tool-pins.js');
    const { _humanTokenForTests } = await import('../../src/human-token.js');
    const app = express();
    app.use(express.json());
    app.use('/api', router);
    const server = await new Promise<import('http').Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/tool-pins`;
    const json = { 'Content-Type': 'application/json' };
    const human = { ...json, Origin: `http://127.0.0.1:${port}`, 'X-Caco-Human': _humanTokenForTests() };
    const post = (headers: Record<string, string>, body: unknown) => fetch(base, { method: 'POST', headers, body: JSON.stringify(body) });
    try {
      expect((await post(json, { action: 'pin', tool: 'ask' })).status).toBe(403);
      expect((await post({ ...json, Origin: `http://127.0.0.1:${port}` }, { action: 'pin', tool: 'ask' })).status).toBe(403);
      expect((await post(human, { action: 'pin', tool: 'nope' })).status).toBe(400);
      expect(await (await post(human, { action: 'pin', tool: 'ask' })).json()).toMatchObject({ ok: true, key: 'workiq-ask', changed: true });
      recordEnables(['mail-SearchMessages']);
      const got = await (await fetch(base)).json() as { pinned: unknown[]; top: unknown[] };
      expect(got.pinned).toEqual([{ key: 'workiq-ask', available: true, count: 0 }]);
      expect(got.top).toEqual([{ key: 'mail-SearchMessages', count: 1, pinned: false }]);
      expect(await (await post(human, { action: 'unpin', tool: 'workiq-ask' })).json()).toMatchObject({ changed: true });
      expect(getPinnedTools().size).toBe(0);
    } finally {
      server.close();
    }
  });
});
