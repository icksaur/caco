/**
 * Human UI token (spec-runaway-safety). The server injects it inline into this
 * page only on a page navigation; it is read once here, into this module's
 * closure, and the global is deleted before any applet script runs (the bundle
 * evaluates its imports before startup loads applets). It is never stored on
 * window, in the DOM or in storage, and is sent only with the chat form, pager
 * and cost-breaker actions a person takes.
 */

const GLOBAL = '__cacoHumanToken';

function takeToken(): string | null {
  const w = globalThis as unknown as Record<string, unknown>;
  const v = w[GLOBAL];
  try { delete w[GLOBAL]; } catch { w[GLOBAL] = undefined; }
  return typeof v === 'string' && v ? v : null;
}

const token = takeToken();

/** Headers that mark a request as a person's action at this page. */
export function humanHeaders(): Record<string, string> {
  return token ? { 'X-Caco-Human': token } : {};
}
