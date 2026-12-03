/**
 * spec-session-in-use: take-over tokens, client labels, and the transfer lock
 * filter (A7).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  mintTakeoverToken, consumeTakeoverToken, clearTakeoverTokens, clientLabel,
  sessionInUseMessage, excludeRuntimeLocks, SessionInUseError,
} from '../../src/session-in-use.js';

beforeEach(() => clearTakeoverTokens());

describe('take-over tokens', () => {
  it('are one-use and bound to the session', () => {
    const t = mintTakeoverToken('s1');
    expect(consumeTakeoverToken('s2', t)).toBe(false);
    expect(consumeTakeoverToken('s1', t)).toBe(true);
    expect(consumeTakeoverToken('s1', t)).toBe(false);
  });

  it('expire after two minutes', () => {
    const now = 1_000_000;
    const t = mintTakeoverToken('s1', now);
    expect(consumeTakeoverToken('s1', t, now + 2 * 60_000 + 1)).toBe(false);
    const fresh = mintTakeoverToken('s1', now);
    expect(consumeTakeoverToken('s1', fresh, now + 119_000)).toBe(true);
  });

  it('ignore missing or non-string tokens', () => {
    expect(consumeTakeoverToken('s1', undefined)).toBe(false);
    expect(consumeTakeoverToken('s1', 42)).toBe(false);
    expect(consumeTakeoverToken('s1', 'never-minted')).toBe(false);
  });
});

describe('labels and messages', () => {
  it('maps known clients and trims unknown ones', () => {
    expect(clientLabel('vscode-agent-host')).toBe('VS Code');
    expect(clientLabel('github/cli')).toBe('CLI');
    expect(clientLabel('some-very-long-client-name')).toBe('some-very-long-c');
  });

  it('names the app when known, else "another app"', () => {
    expect(sessionInUseMessage('github/cli')).toContain('open in another app (CLI).');
    expect(new SessionInUseError().message).toBe('This session is open in another app. Caco did not send your message. Close it there, or send again to take it over in Caco.');
  });
});

describe('A7: transfer never carries a runtime lock', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'caco-inuse-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('excludeRuntimeLocks filters inuse.* and keeps everything else', () => {
    const src = join(root, 'src', 'sess');
    mkdirSync(join(src, 'files'), { recursive: true });
    writeFileSync(join(src, 'events.jsonl'), '{}');
    writeFileSync(join(src, 'workspace.yaml'), 'client_name: vscode-agent-host');
    writeFileSync(join(src, 'inuse.1234.lock'), '');
    writeFileSync(join(src, 'INUSE.99.lock'), '');
    writeFileSync(join(src, 'files', 'inuse.5.lock'), '');

    const dest = join(root, 'dest', 'sess');
    cpSync(src, dest, { recursive: true, filter: excludeRuntimeLocks });

    expect(existsSync(join(dest, 'events.jsonl'))).toBe(true);
    expect(existsSync(join(dest, 'workspace.yaml'))).toBe(true);
    expect(existsSync(join(dest, 'inuse.1234.lock'))).toBe(false);
    expect(existsSync(join(dest, 'INUSE.99.lock'))).toBe(false);
    expect(existsSync(join(dest, 'files', 'inuse.5.lock'))).toBe(false);
  });

  it('the export and import routes copy the SDK dir through the filtered copy', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(join(process.cwd(), 'src', 'routes', 'sessions.ts'), 'utf8');
    expect(src).toMatch(/copySdkSessionTree\(join\(sdkBase, sessionId\)/);
    expect(src).toMatch(/copySdkSessionTree\(join\(sdkDir, sessionId\), targetSdk/);
    expect(src).not.toMatch(/cpSync\(join\(sdk(Base|Dir), sessionId\)/);
  });
});
