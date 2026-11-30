/**
 * The session list's fuzzy find, for the plain-JS pager page (pager.html), which
 * has no bundle of its own. Built as a classic script exposing
 * window.cacoPagerFilter.
 */
import { fuzzyScore } from './ui-utils.js';

/** Same rule as the session list: fuzzy-match the lowercased title. */
export function matchesQuery(title: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === '' || fuzzyScore(title.toLowerCase(), q) >= 0;
}

(globalThis as unknown as { cacoPagerFilter?: { matchesQuery: typeof matchesQuery } }).cacoPagerFilter = { matchesQuery };
