/**
 * spec-runaway-safety (review 5): the shutdown and managed-restart flush writes
 * the batched breaker ledger and the file-edit card lists, and one failing
 * flush does not skip the other.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ flushRunawaySafety: vi.fn(), flushAll: vi.fn() }));
vi.mock('../../src/dispatch-admission.js', () => ({ flushRunawaySafety: mocks.flushRunawaySafety }));
vi.mock('../../src/file-edits-store.js', () => ({ flushAll: mocks.flushAll }));

import { flushDurableState } from '../../src/shutdown-flush.js';

beforeEach(() => { vi.clearAllMocks(); });

describe('flushDurableState', () => {
  it('flushes the runaway-safety ledger and the file-edit card lists', () => {
    flushDurableState();
    expect(mocks.flushRunawaySafety).toHaveBeenCalledTimes(1);
    expect(mocks.flushAll).toHaveBeenCalledTimes(1);
  });

  it('a failing flush does not skip the other', () => {
    mocks.flushRunawaySafety.mockImplementationOnce(() => { throw new Error('disk'); });
    expect(() => flushDurableState()).not.toThrow();
    expect(mocks.flushAll).toHaveBeenCalledTimes(1);
  });

  it('server.ts calls it before the restart spawn and on SIGINT and fatal exit', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync('server.ts', 'utf8');
    const idle = src.slice(src.indexOf('onAllIdle(() => {'));
    expect(idle.indexOf('flushDurableState()')).toBeGreaterThan(-1);
    expect(idle.indexOf('flushDurableState()')).toBeLessThan(idle.indexOf('server.close()'));
    const sigint = src.slice(src.indexOf("process.on('SIGINT'"));
    expect(sigint.indexOf('flushDurableState()')).toBeLessThan(sigint.indexOf('process.exit'));
    const fatal = src.slice(src.indexOf("process.on('uncaughtException'"));
    expect(fatal.indexOf('flushDurableState()')).toBeLessThan(fatal.indexOf('process.exit(1)'));
  });
});
