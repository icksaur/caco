/**
 * The session list's fuzzy find, for the plain-JS pager page (pager.html), which
 * has no bundle of its own. Built as a classic script exposing
 * window.cacoPagerFilter. Also re-exports the offer-todo helpers
 * (spec-offer-todos) so the pager renders todo lines the same way as the chat.
 */
import { fuzzyScore } from './ui-utils.js';
import { isTodoOption, renderTodoLine, firstPreviewOption } from './offer-todo.js';

/** Same rule as the session list: fuzzy-match the lowercased title. */
export function matchesQuery(title: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === '' || fuzzyScore(title.toLowerCase(), q) >= 0;
}

const api = { matchesQuery, isTodoOption, renderTodoLine, firstPreviewOption };
(globalThis as unknown as { cacoPagerFilter?: typeof api }).cacoPagerFilter = api;
