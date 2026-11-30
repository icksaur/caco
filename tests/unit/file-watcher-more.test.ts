import { EventEmitter } from 'events';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Deterministic: the ignore rule is a pure function, and chokidar is replaced by
 * a fake emitter, so no test depends on real filesystem event timing.
 */

const chokidarFake = vi.hoisted(() => ({
  watch: vi.fn(),
  last: null as null | { path: string; opts: { ignored: (p: string) => boolean; ignoreInitial: boolean; followSymlinks: boolean }; emitter: import('events').EventEmitter & { close: ReturnType<typeof vi.fn> } },
}));
vi.mock('chokidar', () => ({ default: { watch: chokidarFake.watch } }));

import { createFileWatcher, makeIgnoredPredicate } from '../../src/file-watcher.js';

describe('makeIgnoredPredicate', () => {
  const root = 'C:\\repo';
  const ignored = makeIgnoredPredicate(root, 'ignored.txt\n*.log\n');

  it('ignores excluded directories at any depth', () => {
    expect(ignored('C:\\repo\\node_modules')).toBe(true);
    expect(ignored('C:\\repo\\node_modules\\pkg\\index.js')).toBe(true);
    expect(ignored('C:\\repo\\packages\\app\\node_modules\\x.js')).toBe(true);
    expect(ignored('C:\\repo\\.git\\HEAD')).toBe(true);
    expect(ignored('C:\\repo\\src\\dist\\a.js')).toBe(true);
  });

  it('applies .gitignore rules', () => {
    expect(ignored('C:\\repo\\ignored.txt')).toBe(true);
    expect(ignored('C:\\repo\\sub\\trace.log')).toBe(true);
  });

  it('keeps ordinary files, the root itself, and paths outside the root', () => {
    expect(ignored('C:\\repo\\visible.txt')).toBe(false);
    expect(ignored('C:\\repo\\src\\node_modules_notes.md')).toBe(false);
    expect(ignored('C:\\repo')).toBe(false);
    expect(ignored('D:\\other\\node_modules\\x')).toBe(false);
  });

  it('matches whatever separator chokidar reports (Windows regression)', () => {
    expect(ignored('C:/repo/node_modules/pkg.txt')).toBe(true);
    expect(ignored('C:/repo/ignored.txt')).toBe(true);
    expect(ignored('C:/repo/visible.txt')).toBe(false);
  });

  it('works without a .gitignore', () => {
    const p = makeIgnoredPredicate('/repo', null);
    expect(p('/repo/ignored.txt')).toBe(false);
    expect(p('/repo/build/out.js')).toBe(true);
  });
});

describe('createFileWatcher', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'caco-file-watcher-'));
    chokidarFake.watch.mockReset();
    chokidarFake.watch.mockImplementation((path: string, opts: never) => {
      const emitter = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
      chokidarFake.last = { path, opts, emitter };
      return emitter;
    });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('watches the repo root with the repo .gitignore applied', async () => {
    writeFileSync(join(root, '.gitignore'), 'secret.txt\n');
    const w = createFileWatcher();
    await expect(w.attach('s1', root, vi.fn())).resolves.toBe(true);
    const { path, opts } = chokidarFake.last!;
    expect(path).toBe(root);
    expect(opts.ignoreInitial).toBe(true);
    expect(opts.followSymlinks).toBe(false);
    expect(opts.ignored(join(root, 'secret.txt'))).toBe(true);
    expect(opts.ignored(join(root, 'node_modules', 'a.js'))).toBe(true);
    expect(opts.ignored(join(root, 'visible.txt'))).toBe(false);
  });

  it('calls onChange for every watcher event', async () => {
    const onChange = vi.fn();
    const w = createFileWatcher();
    await w.attach('s1', root, onChange);
    chokidarFake.last!.emitter.emit('all', 'change', join(root, 'a.txt'));
    chokidarFake.last!.emitter.emit('all', 'add', join(root, 'b.txt'));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('is idempotent per session and detaches cleanly', async () => {
    const w = createFileWatcher();
    await w.attach('s1', root, vi.fn());
    await w.attach('s1', root, vi.fn());
    expect(chokidarFake.watch).toHaveBeenCalledTimes(1);
    expect(w.isWatching('s1')).toBe(true);
    w.detach('s1');
    expect(chokidarFake.last!.emitter.close).toHaveBeenCalledTimes(1);
    expect(w.isWatching('s1')).toBe(false);
    w.detach('s1');
  });

  it('detaches on a watcher error, so the poller falls back to timers', async () => {
    const w = createFileWatcher();
    await w.attach('s1', root, vi.fn());
    chokidarFake.last!.emitter.emit('error', new Error('ENOSPC'));
    expect(w.isWatching('s1')).toBe(false);
  });

  it('reports false when chokidar cannot be constructed', async () => {
    chokidarFake.watch.mockImplementation(() => { throw new Error('boom'); });
    const w = createFileWatcher();
    await expect(w.attach('s1', root, vi.fn())).resolves.toBe(false);
    expect(w.isWatching('s1')).toBe(false);
  });
});
