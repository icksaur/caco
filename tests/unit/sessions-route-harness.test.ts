/**
 * sessions route harness (Mechanism B, docs/spec-backend-coverage-80.md). Mounts
 * the real sessions router on a bare Express app with imported singletons mocked,
 * then drives real HTTP so tractable handler bodies execute without SDK access.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

type SessionRecord = { sessionId: string; name?: string; cwd: string | null; kind?: string };
type SessionMeta = {
  name?: string;
  model?: string;
  kind?: string;
  currentIntent?: string | null;
  responseOptions?: unknown;
  contextBudgetTokens?: number | null;
  reasoningEffort?: string | null;
  pluginDirectories?: string[];
  folder?: string;
  envHint?: string;
  context?: Record<string, string[]>;
  lastUsedAt?: string;
  parentSessionId?: string;
  isSwarmSession?: boolean;
  activeApplet?: string;
  appletParams?: Record<string, string>;
  appletPanelVisible?: boolean;
};
type CommandResult = { kind: string; text?: string; prompt?: string };
type AgentResolution = { ok: boolean; agentId?: string; status?: number; error?: string };
type RotateResult = { ok: boolean; reason?: string };

type MutableTestState = {
  activeSessionId: string | null;
  peers: Array<{ url: string; hostname: string }>;
  sessions: SessionRecord[];
  cwdById: Map<string, string>;
  metaById: Map<string, SessionMeta>;
  dataBySession: Map<string, Map<string, unknown>>;
  drafts: Map<string, string>;
  busyIds: Set<string>;
  activeIds: Set<string>;
  setDataReserved: Set<string>;
  updateMetaResult: boolean;
  archiveReject?: Error;
};

const knownId = 'known';
const inactiveId = 'inactive';
const busyId = 'busy';

const state: MutableTestState = {
  activeSessionId: knownId,
  peers: [],
  sessions: [],
  cwdById: new Map(),
  metaById: new Map(),
  dataBySession: new Map(),
  drafts: new Map(),
  busyIds: new Set(),
  activeIds: new Set(),
  setDataReserved: new Set(),
  updateMetaResult: true,
};

const resetState = () => {
  state.activeSessionId = knownId;
  state.peers = [];
  state.sessions = [
    { sessionId: knownId, name: 'Known Session', cwd: process.cwd(), kind: 'interactive' },
    { sessionId: inactiveId, name: 'Inactive Session', cwd: process.cwd(), kind: 'interactive' },
    { sessionId: busyId, name: 'Busy Session', cwd: process.cwd(), kind: 'interactive' },
    { sessionId: 'swarm', name: 'Swarm Session', cwd: process.cwd(), kind: 'agent' },
  ];
  state.cwdById = new Map([
    [knownId, process.cwd()],
    [inactiveId, process.cwd()],
    [busyId, process.cwd()],
    ['created-id', process.cwd()],
    ['fork-id', process.cwd()],
  ]);
  state.metaById = new Map([
    [knownId, { name: 'Known Session', model: 'model-a', kind: 'interactive', lastUsedAt: '2026-01-02T00:00:00.000Z' }],
    [inactiveId, { name: 'Inactive Session', model: 'model-b', kind: 'interactive', lastUsedAt: '2026-01-01T00:00:00.000Z' }],
    [busyId, { name: 'Busy Session', model: 'model-c', kind: 'interactive' }],
  ]);
  state.dataBySession = new Map([[knownId, new Map([['note', { value: 1 }]])]]);
  state.drafts = new Map([[knownId, 'draft text']]);
  state.busyIds = new Set([busyId]);
  state.activeIds = new Set([knownId, busyId]);
  state.setDataReserved = new Set(['reserved']);
  state.updateMetaResult = true;
  state.archiveReject = undefined;
};

resetState();

const getPeers = vi.fn(() => state.peers);
const setPeers = vi.fn((peers: Array<{ url: string; hostname: string }>) => { state.peers = peers; });
const mergePeers = vi.fn((peers: Array<{ url: string; hostname: string }>) => {
  const before = state.peers.length;
  for (const p of peers) if (!state.peers.some(q => q.url === p.url)) state.peers.push(p);
  return { added: state.peers.length - before, updated: 0 };
});
const addPeer = vi.fn((url: string, name?: string) => (url.startsWith('http')
  ? { ok: true, added: true, peer: { url, hostname: name ?? 'h' } }
  : { ok: false, error: 'bad origin' }));
const removePeer = vi.fn((url: string) => {
  if (url.includes('config')) return { ok: false, status: 403, error: 'config' };
  if (!state.peers.some(p => p.url === url)) return { ok: false, status: 404, error: 'not found' };
  state.peers = state.peers.filter(p => p.url !== url);
  return { ok: true };
});
const getSessionOrder = vi.fn(() => [knownId, inactiveId]);
const getSessionMeta = vi.fn((id: string) => state.metaById.get(id) ?? null);
const setSessionMeta = vi.fn((id: string, meta: SessionMeta) => { state.metaById.set(id, meta); });
const updateSessionMeta = vi.fn((id: string, updater: (meta: SessionMeta) => void, options?: { createIfMissing?: boolean }) => {
  if (!state.updateMetaResult) return false;
  const existing = state.metaById.get(id);
  if (!existing && options?.createIfMissing === false) return false;
  const meta = existing ?? {};
  updater(meta);
  state.metaById.set(id, meta);
  return true;
});
const listSessionData = vi.fn((id: string) => Array.from(state.dataBySession.get(id)?.keys() ?? []));
const isValidDataName = vi.fn((name: string) => /^[a-z0-9_-]+$/i.test(name));
const getSessionData = vi.fn((id: string, name: string) => state.dataBySession.get(id)?.get(name) ?? null);
const setSessionData = vi.fn((id: string, name: string, data: unknown) => {
  if (state.setDataReserved.has(name)) return false;
  const sessionData = state.dataBySession.get(id) ?? new Map<string, unknown>();
  sessionData.set(name, data);
  state.dataBySession.set(id, sessionData);
  return true;
});

const sessionManager = {
  list: vi.fn(() => state.sessions.map(s => ({ ...s }))),
  getModels: vi.fn(() => [{ id: 'model-a', name: 'Model A', capabilities: { supports: { reasoningEffort: true } }, supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low' }]),
  isActive: vi.fn((id: string) => state.activeIds.has(id)),
  isBusy: vi.fn((id: string) => state.busyIds.has(id)),
  isUnderMaintenance: vi.fn((_id: string) => false),
  hasMessages: vi.fn((id: string) => id === knownId),
  getSessionCwd: vi.fn((id: string) => state.cwdById.get(id) ?? null),
  getSessionModel: vi.fn((id: string) => state.metaById.get(id)?.model ?? null),
  ensureSession: vi.fn(async () => 'created-id'),
  archive: vi.fn(async (id: string) => {
    if (state.archiveReject) throw state.archiveReject;
    return { archivePath: '/archive/' + id + '.tar.gz' };
  }),
  changeCwd: vi.fn(async (id: string, cwd: string) => { state.cwdById.set(id, cwd); }),
  setSessionModel: vi.fn(async (id: string, model: string) => {
    const meta = state.metaById.get(id) ?? {};
    meta.model = model;
    state.metaById.set(id, meta);
  }),
  modelTokenLimits: vi.fn(() => ({ maxPromptTokens: 1000, maxContextWindowTokens: 1200 })),
  setSessionContextBudget: vi.fn(async (id: string, tokens: number | null) => {
    const meta = state.metaById.get(id) ?? {};
    meta.contextBudgetTokens = tokens;
    state.metaById.set(id, meta);
  }),
  setSessionReasoningEffort: vi.fn(async (id: string, effort: string | null) => {
    const meta = state.metaById.get(id) ?? {};
    meta.reasoningEffort = effort;
    state.metaById.set(id, meta);
  }),
  setSessionPluginDirectories: vi.fn(async (id: string, dirs: string[]) => {
    const meta = state.metaById.get(id) ?? {};
    const changed = JSON.stringify(meta.pluginDirectories ?? []) !== JSON.stringify(dirs);
    meta.pluginDirectories = dirs.length ? dirs : undefined;
    state.metaById.set(id, meta);
    return { changed, recreated: changed && state.activeIds.has(id) };
  }),
  compactSession: vi.fn(async (id: string, customInstructions?: string) => ({ ok: true, sessionId: id, customInstructions: customInstructions ?? null })),
  resume: vi.fn(async (id: string) => { state.activeIds.add(id); return { sessionId: id }; }),
  listAgents: vi.fn(async () => [{ id: 'agent-a', name: 'agent-a', displayName: 'Agent A' }]),
  listCommands: vi.fn(async () => [{ name: 'skill-a', description: 'Skill A' }, { name: 'plain', description: 'Plain' }]),
  selectAgent: vi.fn(async (_id: string, agentId: string) => ({ id: agentId, displayName: 'Agent A' })),
  invokeCommand: vi.fn(async (): Promise<CommandResult> => ({ kind: 'text', text: 'skill ran' })),
  forkSession: vi.fn(async () => ({ sessionId: 'fork-id', cwd: process.cwd() })),
  refreshCache: vi.fn(),
};

const sessionState = {
  get activeSessionId() { return state.activeSessionId; },
  preferences: { lastCwd: process.cwd() },
  ensureSession: vi.fn(async (_model?: string, _forceNew?: boolean, cwd?: string) => {
    state.cwdById.set('created-id', cwd ?? process.cwd());
    return 'created-id';
  }),
  getActiveSessionId: vi.fn(() => state.activeSessionId),
  prepareNewChat: vi.fn(async () => undefined),
  getSessionConfig: vi.fn(() => ({ model: 'model-a' })),
  switchSession: vi.fn(async (id: string) => ({ sessionId: id, usedFallbackCwd: false })),
  deleteSession: vi.fn(async () => undefined),
};

const readSessionWorkspace = vi.fn((id: string) => ({ cwd: state.cwdById.get(id) ?? process.cwd() }));
const searchSessionEvents = vi.fn((id: string, query: string) => ({
  totalMatches: id === knownId && query === 'needle' ? 1 : 0,
  matches: id === knownId && query === 'needle'
    ? [{ snippet: 'hay needle stack', matchStart: 4, matchEnd: 10, eventType: 'assistant.message', timestamp: '2026-01-02T00:00:00.000Z' }]
    : [],
}));
const getEventVersion = vi.fn(() => 7);
const rotateSessionHistory = vi.fn(async (): Promise<RotateResult> => ({ ok: true }));
const normalizeFolder = vi.fn((folder: string) => (folder === '/' || folder.toLowerCase() === 'root' ? undefined : folder.trim()));
const isValidFolder = vi.fn((folder: string) => /^[\w -]+$/.test(folder));
const unobservedTracker = { getCount: vi.fn(() => 3), markObserved: vi.fn(() => true) };
const broadcastGlobalEvent = vi.fn();
const broadcastEvent = vi.fn();
const mergeContextSet = vi.fn((current: string[], items: string[], mode: string) => (mode === 'merge' ? [...current, ...items] : items));
const dispatchMessage = vi.fn(async () => undefined);
class DispatchHttpError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const prefixMessageSource = vi.fn((_source: string, _name: string, message: string) => message);
const getSessionDraft = vi.fn((id: string) => state.drafts.get(id) ?? null);
const setSessionDraft = vi.fn((id: string, text: string) => {
  if (!state.cwdById.has(id)) return 'missing-session';
  state.drafts.set(id, text);
  return 'ok';
});
const deleteSessionDraft = vi.fn((id: string) => {
  if (!state.cwdById.has(id)) return 'missing-session';
  state.drafts.delete(id);
  return 'ok';
});
const modelCostSummary = vi.fn(() => ({ multiplier: 1, priceCategory: 'standard', category: 'standard', inputPerMtok: 1, outputPerMtok: 2, cachePerMtok: 0.1, contextWindow: 1000 }));
const throughputSnapshot = vi.fn((id: string) => ({ sessionId: id, inputTokensPerSecond: 1, outputTokensPerSecond: 2 }));
const visibleAgents = vi.fn((agents: unknown[]) => agents);
const resolveAgentSelection = vi.fn((): AgentResolution => ({ ok: true, agentId: 'agent-a' }));
const filterSkillCommands = vi.fn((commands: Array<{ name: string; description?: string }>) => commands.filter(c => c.name.startsWith('skill-')));
const skillToolEnabled = vi.fn(() => true);

vi.mock('../../src/session-manager.js', () => {
  // The route tells a refusal apart with instanceof, so the mock must supply
  // the same class the route imports.
  class ForkRefusedError extends Error {
    constructor(readonly reason: string, message: string) { super(message); this.name = 'ForkRefusedError'; }
  }
  return { sessionManager, ForkRefusedError };
});
vi.mock('../../src/session-state.js', () => ({ sessionState }));
vi.mock('../../src/storage.js', () => ({
  getSessionMeta,
  setSessionMeta,
  updateSessionMeta,
  getSessionData,
  setSessionData,
  listSessionData,
  isValidDataName,
  getPeers,
  setPeers,
  mergePeers,
  addPeer,
  removePeer,
  getSessionOrder,
}));
vi.mock('../../src/sdk-session-store.js', () => ({ readSessionWorkspace, searchSessionEvents, getEventVersion }));
vi.mock('../../src/session-history-rotation.js', () => ({ rotateSessionHistory }));
const getLastAssistantMessageMock = vi.hoisted(() => vi.fn(async (_id: string) => ''));
vi.mock('../../src/session-history.js', () => ({ getLastAssistantMessage: getLastAssistantMessageMock }));
vi.mock('../../src/folder.js', () => ({ normalizeFolder, isValidFolder }));
vi.mock('../../src/unobserved-tracker.js', () => ({ unobservedTracker }));
vi.mock('../../src/routes/websocket.js', () => ({ broadcastGlobalEvent, broadcastEvent }));
vi.mock('../../src/context-tools.js', () => ({ mergeContextSet, KNOWN_SET_NAMES: new Set(['files', 'symbols']) }));
vi.mock('../../src/routes/session-messages.js', () => ({ dispatchMessage, DispatchHttpError }));
vi.mock('../../src/message-source.js', () => ({ prefixMessageSource }));
vi.mock('../../src/chat-draft-store.js', () => ({ getSessionDraft, setSessionDraft, deleteSessionDraft }));
vi.mock('../../src/model-billing.js', () => ({ modelCostSummary }));
vi.mock('../../src/session-throughput.js', () => ({ snapshot: throughputSnapshot }));
vi.mock('../../src/agent-command.js', () => ({ resolveAgentSelection, visibleAgents, filterSkillCommands }));
vi.mock('../../src/tool-registry.js', () => ({ skillToolEnabled }));
vi.mock('../../src/wake-runtime.js', () => ({
  wakeManager: {
    applyImport: vi.fn(),
    clear: vi.fn(),
    list: vi.fn(() => [{ sessionId: knownId, wake: { everyMinutes: 120, registeredAt: 'r', nextWakeAt: 'n', consecutiveFailures: 0, pausedReason: 'expired' } }]),
  },
}));

let server: Server;
let base: string;

beforeAll(async () => {
  const { router } = await import('../../src/routes/sessions.js');
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
});

afterAll(() => { server?.close(); });

beforeEach(() => {
  vi.clearAllMocks();
  resetState();
});

const request = (path: string, init?: RequestInit) => fetch(base + path, init);
const jsonRequest = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) => request(path, {
  method,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const postJson = (path: string, body: unknown, headers?: Record<string, string>) => jsonRequest('POST', path, body, headers);
const putJson = (path: string, body: unknown) => jsonRequest('PUT', path, body);
const patchJson = (path: string, body: unknown) => jsonRequest('PATCH', path, body);
const deleteRequest = (path: string, headers: Record<string, string> = {}) => request(path, { method: 'DELETE', headers });

describe('sessions route harness', () => {
  it('gets peers and merges only remote peers (the legacy POST never deletes)', async () => {
    state.peers = [{ url: 'http://remote:53000', hostname: 'remote' }];
    expect(await (await request('/peers')).json()).toEqual([{ url: 'http://remote:53000', hostname: 'remote' }]);
    expect((await postJson('/peers', { url: 'nope' })).status).toBe(400);
    const saved = await postJson('/peers', [
      { url: 'http://localhost:53000', hostname: 'self' },
      { url: 'http://other:53000', hostname: 'other' },
      { url: '', hostname: 'bad' },
    ]);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, count: 1, added: 1, updated: 0 });
    expect(mergePeers).toHaveBeenCalledWith([{ url: 'http://other:53000', hostname: 'other' }]);
    expect(setPeers).not.toHaveBeenCalled();
    // A stale tab posting a shorter list keeps the existing peers.
    await postJson('/peers', []);
    expect(state.peers.map(p => p.url)).toEqual(['http://remote:53000', 'http://other:53000']);
  });

  it('adds and removes one peer at a time', async () => {
    state.peers = [{ url: 'http://remote:53000', hostname: 'remote' }];
    expect((await postJson('/peers/add', { url: 'http://new:53000', name: 'new' })).status).toBe(200);
    expect(addPeer).toHaveBeenCalledWith('http://new:53000', 'new');
    expect((await postJson('/peers/add', { url: 'ftp://x' })).status).toBe(400);
    expect((await postJson('/peers/add', { url: `http://localhost:${(await import('../../src/config.js')).getBoundPort()}` })).status).toBe(400);
    expect((await postJson('/peers/add', {})).status).toBe(400);
    expect((await postJson('/peers/remove', { url: 'http://remote:53000' })).status).toBe(200);
    expect(state.peers).toEqual([]);
    expect((await postJson('/peers/remove', { url: 'http://remote:53000' })).status).toBe(404);
    expect((await postJson('/peers/remove', { url: 'http://config:1' })).status).toBe(403);
    expect((await postJson('/peers/remove', {})).status).toBe(400);
  });

  it('recognizes self by loopback host and the bound port, not by text', async () => {
    const { setBoundPort, PORT } = await import('../../src/config.js');
    setBoundPort(53001);
    try {
      const saved = await postJson('/peers', [
        { url: 'http://localhost:53001', hostname: 'self-a' },
        { url: 'http://127.0.0.1:53001/', hostname: 'self-b' },
        { url: 'http://[::1]:53001', hostname: 'self-c' },
        // The default port is no longer this server's after a fallback.
        { url: 'http://localhost:53000', hostname: 'old-default' },
        // The port text in a path or a remote host must not read as self.
        { url: 'http://remote:53001/localhost:53001', hostname: 'remote' },
      ]);

      expect(await saved.json()).toMatchObject({ ok: true, count: 2 });
      expect(mergePeers).toHaveBeenLastCalledWith([
        { url: 'http://localhost:53000', hostname: 'old-default' },
        { url: 'http://remote:53001/localhost:53001', hostname: 'remote' },
      ]);
    } finally {
      setBoundPort(PORT);
    }
  });

  it('returns current session fallback and active session details', async () => {
    state.activeSessionId = null;
    expect(await (await request('/session')).json()).toMatchObject({ sessionId: null, isActive: false, hasMessages: false });
    state.activeSessionId = knownId;
    expect(await (await request('/session')).json()).toMatchObject({ sessionId: knownId, cwd: process.cwd(), isActive: true, hasMessages: true });
    expect(await (await request('/session?sessionId=inactive')).json()).toMatchObject({ sessionId: inactiveId, isActive: false, hasMessages: false });
  });

  it('lists sessions with order, unobserved count, and model costs', async () => {
    const body = await (await request('/sessions')).json();
    expect(body.activeSessionId).toBe(knownId);
    expect(body.sessionOrder).toEqual([knownId, inactiveId]);
    expect(body.unobservedCount).toBe(3);
    expect(body.sessions[0]).toMatchObject({ sessionId: knownId });
    expect(body.sessions[0].wake).toEqual({ everyHours: 2, nextWakeAt: 'n', pausedReason: 'expired' });
    expect(body.sessions[1].wake).toBeNull();
    expect(body.models[0]).toMatchObject({ id: 'model-a', cost: 1, supportsReasoningEffort: true });
  });

  it('lists sessions with a null active id when nothing is selected (wire contract)', async () => {
    state.activeSessionId = null;
    const body = await (await request('/sessions')).json() as import('../../src/wire/sessions-list.js').SessionsListWire<unknown>;
    expect(body.activeSessionId).toBeNull();
    expect(Object.keys(body).sort()).toEqual(['activeSessionId', 'currentCwd', 'models', 'peers', 'sessionOrder', 'sessions', 'unobservedCount']);
    expect(body.peers).toEqual({});
  });

  it('refuses to move (export with delete=true) a busy session, so a migration always deletes its source', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    state.busyIds.add(id);
    const res = await request(`/sessions/${id}/export?delete=true`);
    expect(res.status).toBe(409);
    expect(sessionState.deleteSession).not.toHaveBeenCalled();
  });

  it('searches session events and ignores empty queries', async () => {
    expect(await (await request('/sessions/search?q=')).json()).toEqual({ results: [] });
    const body = await (await request('/sessions/search?q=needle')).json();
    expect(body.query).toBe('needle');
    expect(body.results[0]).toMatchObject({ sessionId: knownId, name: 'Known Session', matchCount: 1 });
  });

  it('creates a session after validating cwd and stores metadata', async () => {
    const bad = await postJson('/sessions', { cwd: process.cwd() + '/definitely-not-here' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/does not exist/);
    const res = await postJson('/sessions', { cwd: process.cwd(), model: 'model-a', description: 'New name', parentSessionId: knownId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionId: 'created-id', cwd: process.cwd(), model: 'model-a', contextBudgetTokens: null });
    expect(sessionState.ensureSession).toHaveBeenCalledWith('model-a', true, process.cwd(), undefined, undefined);
    expect(state.metaById.get('created-id')).toMatchObject({ kind: 'agent', name: 'New name', parentSessionId: knownId });
    expect(broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.listChanged', data: { reason: 'created', sessionId: 'created-id' } });
    // spec-new-session-context-cap A6: a capped new session reports its cap.
    vi.mocked(sessionState.ensureSession).mockImplementationOnce(async () => {
      state.cwdById.set('capped-id', process.cwd());
      state.metaById.set('capped-id', { contextBudgetTokens: 400_000 } as SessionMeta);
      return 'capped-id';
    });
    const capped = await postJson('/sessions', { cwd: process.cwd(), model: 'model-a' });
    expect(await capped.json()).toMatchObject({ sessionId: 'capped-id', contextBudgetTokens: 400_000 });
  });

  it('creates a session with plugin directories, persisting them to meta and passing them to the SDK create', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'create-pd-'));
    writeFileSync(join(dir, 'plugin.json'), '{"name":"p"}');

    const res = await postJson('/sessions', { cwd: process.cwd(), model: 'model-a', pluginDirectories: [dir] });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionId: 'created-id', pluginDirectories: [dir] });
    // the route is the single owner of create-time persistence
    expect(state.metaById.get('created-id')?.pluginDirectories).toEqual([dir]);
    expect(sessionState.ensureSession).toHaveBeenCalledWith('model-a', true, process.cwd(), undefined, [dir]);
  });

  it('rejects an invalid plugin directory at create time', async () => {
    const res = await postJson('/sessions', { cwd: process.cwd(), model: 'model-a', pluginDirectories: ['/definitely/not/here'] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/does not exist/i);
  });

  it('returns state for existing sessions and 404s missing sessions', async () => {
    expect((await request('/sessions/missing/state')).status).toBe(404);
    expect(await (await request('/sessions/known/state')).json()).toMatchObject({ sessionId: knownId, status: 'idle', cwd: process.cwd(), model: 'model-a', isActive: true, isBusy: false });
    expect((await (await request('/sessions/busy/state')).json()).status).toBe('busy');
    expect((await (await request('/sessions/inactive/state')).json()).status).toBe('inactive');
  });

  it('reports turn ids and reads the last reply only with ?reply=1 (spec-peer-session-tools)', async () => {
    getLastAssistantMessageMock.mockResolvedValue('x'.repeat(10_000));
    const plain = await (await request('/sessions/known/state')).json();
    expect(plain.turn).toEqual({ active: null, lastCompleted: null });
    expect('lastResponse' in plain).toBe(false);
    expect(getLastAssistantMessageMock).not.toHaveBeenCalled();
    const withReply = await (await request('/sessions/known/state?reply=1')).json();
    expect(getLastAssistantMessageMock).toHaveBeenCalledWith(knownId);
    expect(Buffer.byteLength(JSON.stringify(withReply.lastResponse))).toBeLessThanOrEqual(4096);
    expect(withReply.lastResponse).toContain('response truncated');
  });

  it('leaves out the reply when a turn moves while history is read', async () => {
    const { dispatchState } = await import('../../src/dispatch-state.js');
    getLastAssistantMessageMock.mockImplementationOnce(async (id: string) => {
      dispatchState.start(id, 'racing-turn');
      return 'not yours';
    });
    const body = await (await request('/sessions/known/state?reply=1')).json();
    dispatchState.end(knownId);
    expect(body.turn.active).toBe('racing-turn');
    expect('lastResponse' in body).toBe(false);
  });

  it('returns throughput snapshots', async () => {
    expect(await (await request('/sessions/known/throughput')).json()).toEqual({ sessionId: knownId, inputTokensPerSecond: 1, outputTokensPerSecond: 2 });
    expect(throughputSnapshot).toHaveBeenCalledWith(knownId);
  });

  it('lists, reads, validates, and writes session data', async () => {
    expect(await (await request('/sessions/known/data')).json()).toEqual(['note']);
    expect(await (await request('/sessions/known/data/note')).json()).toEqual({ value: 1 });
    expect(await (await request('/sessions/known/data/missing')).json()).toEqual({});
    expect((await request('/sessions/known/data/bad.name')).status).toBe(400);
    expect((await putJson('/sessions/known/data/reserved', { no: true })).status).toBe(403);
    const written = await putJson('/sessions/known/data/new_name', { ok: true });
    expect(written.status).toBe(200);
    expect(await written.json()).toEqual({ ok: true });
    expect(state.dataBySession.get(knownId)?.get('new_name')).toEqual({ ok: true });
  });

  it('gets, writes, deletes, and 404s session drafts; no draft is 204', async () => {
    expect(await (await request('/sessions/known/draft')).text()).toBe('draft text');
    expect((await request('/sessions/missing/draft')).status).toBe(204);
    expect((await request('/sessions/known/draft', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'new draft' })).status).toBe(204);
    expect(state.drafts.get(knownId)).toBe('new draft');
    expect((await request('/sessions/missing/draft', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(404);
    expect((await deleteRequest('/sessions/known/draft')).status).toBe(204);
    expect(state.drafts.has(knownId)).toBe(false);
    expect((await deleteRequest('/sessions/missing/draft')).status).toBe(404);
  });

  it('patches metadata and rejects missing sessions, invalid folders, busy model changes, and bad budgets', async () => {
    expect((await patchJson('/sessions/missing', { name: 'Nope' })).status).toBe(404);
    expect((await patchJson('/sessions/known', { folder: 'bad/path' })).status).toBe(400);
    expect((await patchJson('/sessions/busy', { model: 'new-model' })).status).toBe(409);
    expect((await patchJson('/sessions/known', { contextBudgetTokens: -1 })).status).toBe(400);
    state.updateMetaResult = false;
    expect((await patchJson('/sessions/known', { name: 'Unreadable' })).status).toBe(409);
    resetState();
    const res = await patchJson('/sessions/known', { name: 'Renamed', envHint: 'linux', folder: 'Work', setContext: { setName: 'files', items: ['a.ts'], mode: 'replace' }, contextBudgetTokens: 50 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(state.metaById.get(knownId)).toMatchObject({ name: 'Renamed', envHint: 'linux', folder: 'Work', contextBudgetTokens: 50, context: { files: ['a.ts'] } });
    expect(broadcastEvent).toHaveBeenCalledWith(knownId, { type: 'caco.context', data: { reason: 'changed', context: { files: ['a.ts'] }, setName: 'files' } });
    expect(broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.listChanged', data: { reason: 'updated', sessionId: knownId } });
  });

  it('patches plugin directories: sets, clears, validates, and refuses a busy session', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'route-pd-'));
    writeFileSync(join(dir, 'plugin.json'), '{"name":"p"}');
    const aFile = join(dir, 'plugin.json');

    // set
    const set = await patchJson('/sessions/known', { pluginDirectories: [dir] });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ success: true, pluginDirectoriesChanged: true });
    expect(state.metaById.get(knownId)?.pluginDirectories).toEqual([dir]);

    // clear with an empty array
    const cleared = await patchJson('/sessions/known', { pluginDirectories: [] });
    expect(cleared.status).toBe(200);
    expect(state.metaById.get(knownId)?.pluginDirectories).toBeUndefined();

    // null also clears
    expect((await patchJson('/sessions/known', { pluginDirectories: null })).status).toBe(200);

    // validation: missing dir, a file, and a non-array
    expect((await patchJson('/sessions/known', { pluginDirectories: [join(dir, 'nope')] })).status).toBe(400);
    expect((await patchJson('/sessions/known', { pluginDirectories: [aFile] })).status).toBe(400);
    expect((await patchJson('/sessions/known', { pluginDirectories: 'not-an-array' })).status).toBe(400);

    // busy target is refused
    expect((await patchJson('/sessions/busy', { pluginDirectories: [dir] })).status).toBe(409);

    // an omitted field leaves the value untouched
    state.metaById.set(knownId, { ...(state.metaById.get(knownId) ?? {}), pluginDirectories: [dir] });
    expect((await patchJson('/sessions/known', { name: 'Untouched' })).status).toBe(200);
    expect(state.metaById.get(knownId)?.pluginDirectories).toEqual([dir]);
  });

  it('patches cwd and reasoning effort with validation', async () => {
    expect((await patchJson('/sessions/known', { cwd: process.cwd() + '/definitely-not-here' })).status).toBe(400);
    const cwdRes = await patchJson('/sessions/known', { cwd: process.cwd() });
    expect(cwdRes.status).toBe(200);
    expect(await cwdRes.json()).toMatchObject({ success: true, cwd: process.cwd(), hasGit: true });
    expect(sessionManager.changeCwd).toHaveBeenCalledWith(knownId, process.cwd());
    expect((await patchJson('/sessions/inactive', { reasoningEffort: 'low' })).status).toBe(404);
    expect((await patchJson('/sessions/known', { reasoningEffort: 'low' })).status).toBe(200);
    expect(sessionManager.setSessionReasoningEffort).toHaveBeenCalledWith(knownId, 'low');
  });

  it('archives sessions with busy and error branches', async () => {
    const busy = await deleteRequest('/sessions/busy');
    expect(busy.status).toBe(400);
    expect(await busy.json()).toMatchObject({ code: 'SESSION_BUSY' });
    state.archiveReject = new Error('archive failed');
    const failed = await deleteRequest('/sessions/known');
    expect(failed.status).toBe(400);
    expect((await failed.json()).error).toBe('archive failed');
    resetState();
    const res = await deleteRequest('/sessions/known', { 'x-client-id': 'client-1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, wasActive: true, archivePath: '/archive/known.tar.gz' });
    expect(sessionState.prepareNewChat).toHaveBeenCalledWith(process.cwd(), 'client-1');
    expect(broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.listChanged', data: { reason: 'deleted', sessionId: knownId } });
  });

  it('observes sessions and 404s missing sessions', async () => {
    expect((await postJson('/sessions/missing/observe', {})).status).toBe(404);
    const res = await postJson('/sessions/known/observe', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, wasUnobserved: true, unobservedCount: 3 });
    expect(unobservedTracker.markObserved).toHaveBeenCalledWith(knownId);
  });

  it('compacts active sessions and 404s inactive sessions', async () => {
    expect((await postJson('/sessions/inactive/compact', {})).status).toBe(404);
    const res = await postJson('/sessions/known/compact', { customInstructions: 'shorten' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: knownId, customInstructions: 'shorten' });
    expect(sessionManager.compactSession).toHaveBeenCalledWith(knownId, 'shorten');
  });

  it('lists agents for active and inactive sessions and 404s missing sessions', async () => {
    expect((await request('/sessions/missing/agents')).status).toBe(404);
    const inactive = await request('/sessions/inactive/agents');
    expect(inactive.status).toBe(200);
    expect(sessionManager.resume).toHaveBeenCalledWith(inactiveId, { model: 'model-a' });
    expect(await inactive.json()).toEqual({ agents: [{ id: 'agent-a', name: 'agent-a', displayName: 'Agent A' }] });
    vi.clearAllMocks();
    expect((await request('/sessions/known/agents')).status).toBe(200);
    expect(sessionManager.resume).not.toHaveBeenCalled();
  });

  it('lists skills for active and inactive sessions and 404s missing sessions', async () => {
    expect((await request('/sessions/missing/skills')).status).toBe(404);
    const inactive = await request('/sessions/inactive/skills');
    expect(inactive.status).toBe(200);
    expect(sessionManager.resume).toHaveBeenCalledWith(inactiveId, { model: 'model-a' });
    expect(await inactive.json()).toEqual({ skills: [{ name: 'skill-a', description: 'Skill A' }] });
    vi.clearAllMocks();
    expect((await request('/sessions/known/skills')).status).toBe(200);
    expect(sessionManager.resume).not.toHaveBeenCalled();
  });

  it('rotates session history with 404, conflict, error, and success branches', async () => {
    expect((await postJson('/sessions/missing/rotate', {})).status).toBe(404);
    rotateSessionHistory.mockResolvedValueOnce({ ok: false, reason: 'busy' });
    const conflict = await postJson('/sessions/known/rotate', {});
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ success: false, ok: false, reason: 'busy' });
    rotateSessionHistory.mockRejectedValueOnce(new Error('refused now'));
    const error = await postJson('/sessions/known/rotate', {});
    expect(error.status).toBe(409);
    expect(await error.json()).toMatchObject({ success: false, reason: 'refused', error: 'refused now' });
    const success = await postJson('/sessions/known/rotate', {});
    expect(success.status).toBe(200);
    expect(await success.json()).toMatchObject({ success: true, ok: true });
  });

  it('patches applet params only when metadata and an active applet exist', async () => {
    expect((await patchJson('/sessions/missing/applet', { appletParams: { a: 'b' } })).status).toBe(404);
    const ignored = await patchJson('/sessions/known/applet', { appletParams: { a: 'b' } });
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ ok: true, ignored: 'no active applet' });
    const meta = state.metaById.get(knownId);
    expect(meta).toBeTruthy();
    meta!.activeApplet = 'files';
    const updated = await patchJson('/sessions/known/applet', { appletParams: { openPath: 'README.md' }, panelVisible: false });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ ok: true });
    expect(state.metaById.get(knownId)).toMatchObject({ appletParams: { openPath: 'README.md' }, appletPanelVisible: false });
  });

  it('selects agents with validation, busy, resolution, and success branches', async () => {
    expect((await postJson('/sessions/known/agent-select', {})).status).toBe(400);
    expect((await postJson('/sessions/missing/agent-select', { input: 'agent' })).status).toBe(404);
    expect((await postJson('/sessions/busy/agent-select', { input: 'agent' })).status).toBe(409);
    resolveAgentSelection.mockReturnValueOnce({ ok: false, status: 404, error: 'no agent' });
    const unresolved = await postJson('/sessions/known/agent-select', { input: 'nope' });
    expect(unresolved.status).toBe(404);
    expect(await unresolved.json()).toEqual({ error: 'no agent' });
    const selected = await postJson('/sessions/known/agent-select', { input: 'agent-a' });
    expect(selected.status).toBe(200);
    expect(await selected.json()).toEqual({ ok: true, sessionId: knownId, agentId: 'agent-a' });
    expect(sessionManager.selectAgent).toHaveBeenCalledWith(knownId, 'agent-a');
    expect(broadcastEvent).toHaveBeenCalledWith(knownId, { type: 'caco.agent_selected', data: { agentId: 'agent-a', displayName: 'Agent A' } });
  });

  it('invokes skills through text and dispatch prompt results with validation branches', async () => {
    expect((await postJson('/sessions/known/skill-invoke', {})).status).toBe(400);
    skillToolEnabled.mockReturnValueOnce(false);
    expect((await postJson('/sessions/known/skill-invoke', { name: 'skill-a' })).status).toBe(400);
    expect((await postJson('/sessions/missing/skill-invoke', { name: 'skill-a' })).status).toBe(404);
    expect((await postJson('/sessions/busy/skill-invoke', { name: 'skill-a' })).status).toBe(409);
    expect((await postJson('/sessions/known/skill-invoke', { name: 'missing-skill' })).status).toBe(404);
    const text = await postJson('/sessions/known/skill-invoke', { name: 'skill-a', input: 'go' });
    expect(text.status).toBe(200);
    expect(await text.json()).toEqual({ ok: true, sessionId: knownId });
    expect(broadcastEvent).toHaveBeenCalledWith(knownId, { type: 'session.info', data: { message: 'skill ran' } });
    sessionManager.invokeCommand.mockResolvedValueOnce({ kind: 'agent-prompt', prompt: '' });
    const prompt = await postJson('/sessions/known/skill-invoke', { name: 'skill-a', input: 'do it' }, { 'x-request-id': 'req-1' });
    expect(prompt.status).toBe(200);
    expect(dispatchMessage).toHaveBeenCalledWith(
      knownId,
      'Use the skill tool to invoke the "skill-a" skill, then follow the skill\'s instructions to help with: do it',
      expect.objectContaining({ requestId: 'req-1', needsObservation: true }),
      expect.any(Object)
    );
  });

  it('forks sessions through manager and caco metadata setup', async () => {
    expect((await postJson('/sessions/missing/fork', {})).status).toBe(404);
    const parentMeta = state.metaById.get(knownId);
    expect(parentMeta).toBeTruthy();
    parentMeta!.name = 'Parent';
    parentMeta!.folder = 'Work';
    const res = await postJson('/sessions/known/fork', { toEventId: 'evt-1', initialMessage: 'hello child' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: 'fork-id', cwd: process.cwd(), name: '[fork] Parent', model: 'model-a' });
    expect(sessionManager.forkSession).toHaveBeenCalledWith(knownId, 'evt-1');
    expect(setSessionMeta).toHaveBeenCalledWith('fork-id', expect.objectContaining({ name: '[fork] Parent', folder: 'Work', parentSessionId: knownId, kind: 'interactive' }));
    expect(setSessionMeta.mock.calls.at(-1)![1]).not.toHaveProperty('contextBudgetTokens');
    expect(broadcastGlobalEvent).toHaveBeenCalledWith({ type: 'session.listChanged', data: { reason: 'forked', sessionId: 'fork-id', parentId: knownId } });
  });

  it('a fork inherits the parent context cap (spec-new-session-context-cap A3)', async () => {
    state.metaById.get(knownId)!.contextBudgetTokens = 400_000;
    expect((await postJson('/sessions/known/fork', {})).status).toBe(200);
    expect(setSessionMeta).toHaveBeenLastCalledWith('fork-id', expect.objectContaining({ contextBudgetTokens: 400_000 }));
  });

  it('answers a refused fork with a conflict and the refusal message', async () => {
    const { ForkRefusedError } = await import('../../src/session-manager.js');
    vi.mocked(sessionManager.forkSession).mockRejectedValueOnce(
      new ForkRefusedError('busy', 'Session is busy. Fork it after the current turn finishes.'),
    );

    const res = await postJson('/sessions/known/fork', {});

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Session is busy. Fork it after the current turn finishes.', code: 'FORK_REFUSED', reason: 'busy' });
    // A refusal forked nothing, so no child is registered.
    expect(setSessionMeta).not.toHaveBeenCalledWith('fork-id', expect.anything());
  });

  it('keeps a server error for a fork that failed for any other reason', async () => {
    vi.mocked(sessionManager.forkSession).mockRejectedValueOnce(new Error('rpc exploded'));

    const res = await postJson('/sessions/known/fork', {});

    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain('rpc exploded');
  });

  // spec-session-in-use A3/A13: a held session still opens for viewing.
  it('/resume of a session open in another app returns the normal payload plus heldElsewhere', async () => {
    vi.mocked(sessionState.switchSession).mockResolvedValueOnce({ sessionId: inactiveId, heldElsewhere: { client: 'vscode-agent-host' } } as never);

    const res = await postJson(`/sessions/${inactiveId}/resume`, {});

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, sessionId: inactiveId, cwd: process.cwd(), name: 'Inactive Session', eventVersion: 7 });
    expect(body.heldElsewhere.client).toBe('vscode-agent-host');
    expect(body.heldElsewhere.message).toMatch(/open in another app \(VS Code\)/);
  });

  it('/resume of an ordinary session carries no heldElsewhere', async () => {
    const body = await (await postJson(`/sessions/${knownId}/resume`, {})).json();
    expect(body.success).toBe(true);
    expect(body).not.toHaveProperty('heldElsewhere');
  });

  // spec-runaway-safety A5/A6: the reconnect payload carries the notice and the breaker.
  it('/resume carries the safety notice and the cost breaker state', async () => {
    const body = await (await postJson(`/sessions/${knownId}/resume`, {})).json();
    expect(body.safetyNotice).toBeNull();
    expect(body.costBreaker).toMatchObject({ latched: false, humanAllowed: false, limits: { perHour: 5000, perDay: 30000 } });
  });
});
