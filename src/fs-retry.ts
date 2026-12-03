import { renameSync } from 'fs';

// Windows refuses to replace a file another process has open, and a virus
// scanner or indexer briefly opens every file just written. Retry the transient
// lock errors for a moment before giving up.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameWithRetry(from: string, to: string, delays: readonly number[] = RENAME_RETRY_DELAYS_MS): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= delays.length || !code || !RENAME_RETRY_CODES.has(code)) throw error;
      sleepSync(delays[attempt]);
    }
  }
}
