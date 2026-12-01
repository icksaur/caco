import { describe, it, expect, vi, beforeEach } from 'vitest';

const renameSync = vi.hoisted(() => vi.fn());
vi.mock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), renameSync }));

import { renameWithRetry } from '../../src/fork-guard.js';

const errno = (code: string) => Object.assign(new Error(code), { code });

describe('renameWithRetry (Windows transient locks)', () => {
  beforeEach(() => { renameSync.mockReset(); });

  it('retries a transient lock error until the rename succeeds', () => {
    renameSync
      .mockImplementationOnce(() => { throw errno('EPERM'); })
      .mockImplementationOnce(() => { throw errno('EBUSY'); })
      .mockImplementationOnce(() => undefined);
    renameWithRetry('a', 'b', [0, 0, 0]);
    expect(renameSync).toHaveBeenCalledTimes(3);
  });

  it('gives up with the last error once the retries are spent', () => {
    renameSync.mockImplementation(() => { throw errno('EACCES'); });
    expect(() => renameWithRetry('a', 'b', [0, 0])).toThrow('EACCES');
    expect(renameSync).toHaveBeenCalledTimes(3);
  });

  it('does not retry an error that is not a lock', () => {
    renameSync.mockImplementation(() => { throw errno('ENOENT'); });
    expect(() => renameWithRetry('a', 'b', [0, 0])).toThrow('ENOENT');
    expect(renameSync).toHaveBeenCalledTimes(1);
  });
});
