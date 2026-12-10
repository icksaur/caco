/**
 * Synchronous flush of buffered durable state, run before a managed restart
 * spawns the replacement and before exit (SIGINT, fatal crash). The cost breaker
 * ledger batches its writes, so without this a restart could drop up to two
 * seconds of spend (spec-runaway-safety).
 */

import { flushAll as flushAllFileEditsCardLists } from './file-edits-store.js';
import { flushRunawaySafety } from './dispatch-admission.js';
import { flushToolEnableStats } from './tool-enable-stats.js';

export function flushDurableState(): void {
  try { flushRunawaySafety(); } catch { /* best effort; the other flushes still run */ }
  try { flushToolEnableStats(); } catch { /* best effort */ }
  try { flushAllFileEditsCardLists(); } catch { /* best effort */ }
}
