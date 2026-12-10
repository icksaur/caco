/**
 * Pinned tools (spec-tool-pins): MCP tool keys the user wants loaded in every
 * session. A pin wins over manual defer and the auto-defer latch. Persisted at
 * ~/.caco/pinned-tools.json as a sorted list of keys.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { renameWithRetry } from './fs-retry.js';

let storeFile = join(process.env.CACO_TOOL_STATE_DIR || join(homedir(), '.caco'), 'pinned-tools.json');
const pinned = new Set<string>();
let loaded = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    const arr = JSON.parse(readFileSync(storeFile, 'utf8')) as unknown;
    if (Array.isArray(arr)) for (const k of arr) if (typeof k === 'string' && k) pinned.add(k);
  } catch {
    // No file yet.
  }
}

function persist(): void {
  mkdirSync(dirname(storeFile), { recursive: true });
  const tmp = `${storeFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify([...pinned].sort()));
  renameWithRetry(tmp, storeFile);
}

export function getPinnedTools(): ReadonlySet<string> {
  ensureLoaded();
  return pinned;
}

/** Pin or unpin. Returns whether it changed. Throws (reverted) if the write fails. */
export function setToolPinned(key: string, value: boolean): boolean {
  ensureLoaded();
  if (pinned.has(key) === value) return false;
  if (value) pinned.add(key); else pinned.delete(key);
  try {
    persist();
  } catch (e) {
    if (value) pinned.delete(key); else pinned.add(key);
    throw e;
  }
  return true;
}

/** Drop pinned keys from an exclusion list; keys in `keep` (policy) always stay. */
export function withoutPinned<T extends string>(excluded: readonly T[], keep: ReadonlySet<string> = new Set()): T[] {
  const p = getPinnedTools();
  return p.size === 0 ? [...excluded] : excluded.filter(k => !p.has(k) || keep.has(k));
}

/** Test-only. */
export function _resetToolPinsForTest(file?: string): void {
  pinned.clear();
  loaded = false;
  if (file) storeFile = file;
}
