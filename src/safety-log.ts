/**
 * Safety log (spec-runaway-safety): every `[SAFETY]` line also goes to
 * ~/.caco/logs/safety.log, so a trip, a refusal or a reset is still on record when
 * the server's console is not captured (the hidden autostart). Appended, rotated
 * to safety.old.log past 1 MB. Never throws.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { STORAGE_ROOT } from './storage-paths.js';

const MAX_BYTES = 1024 * 1024;
let file: string | null = process.env.CACO_SAFETY_LOG_OFF ? null : join(STORAGE_ROOT, 'logs', 'safety.log');

/** Print a `[SAFETY]` line to the console and append it, timestamped, to the log. */
export function safetyLog(message: string): void {
  const line = `[SAFETY] ${message}`;
  console.warn(line);
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > MAX_BYTES) renameSync(file, file.replace(/\.log$/, '.old.log'));
    } catch { /* no file yet */ }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* the console line still went out */ }
}

/** Test seam: redirect (or disable with null) the log file. */
export function _setSafetyLogFileForTest(path: string | null): void {
  file = path;
}
