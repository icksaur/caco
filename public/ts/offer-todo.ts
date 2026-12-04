/**
 * Offer todos (docs/spec-offer-todos.md): a `caco-actions` line starting with
 * `todo:` is a task the user must do personally. It is shown as a note above the
 * buttons and never sent. Shared by the chat form, the notifier previews, and
 * pager.html (through the pager-filter.js global).
 */

export const TODO_EMOJI = '📋';

/** Mirrors MAX_OPTION_LENGTH in src/offer-action-parse.ts. */
const MAX_OPTION_LENGTH = 200;

/** A line the user must do personally; shown as text, never sent. */
export function isTodoOption(line: string): boolean {
  return /^todo(?:\s+[\w-]+)?\s*:/i.test(line.trim());
}

/** The line a preview shows: the first button, else the first todo. */
export function firstPreviewOption(options: unknown): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const lines = options.filter((o): o is string => typeof o === 'string');
  return lines.find(o => !isTodoOption(o)) ?? lines[0];
}

export interface TodoSegment { text: string; href?: string }

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function count(s: string, ch: string): number {
  return s.split(ch).length - 1;
}

/** Trailing `.,;:!?` always go; a closing bracket goes only when unbalanced. */
function trimTrailing(url: string): string {
  for (;;) {
    const last = url[url.length - 1];
    if ('.,;:!?'.includes(last)) { url = url.slice(0, -1); continue; }
    const open = CLOSERS[last];
    if (open && count(url, last) > count(url, open)) { url = url.slice(0, -1); continue; }
    return url;
  }
}

function linkable(url: string): boolean {
  if (url.includes('\\')) return false;
  const authority = url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  if (authority.includes('@')) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Split a todo line into text and http(s) link segments. Pure. */
export function todoSegments(line: string): TodoSegment[] {
  const out: TodoSegment[] = [];
  let text = '';
  let pos = 0;
  // A line at the cap may have been cut; a URL running into its end is suspect.
  const maybeCut = line.length >= MAX_OPTION_LENGTH;
  for (const m of line.matchAll(URL_RE)) {
    const start = m.index;
    const raw = m[0];
    const url = trimTrailing(raw);
    text += line.slice(pos, start);
    pos = start + raw.length;
    if (maybeCut && pos === line.length) { text += raw; continue; }
    if (!linkable(url)) { text += raw; continue; }
    if (text) out.push({ text });
    out.push({ text: url, href: url });
    text = raw.slice(url.length);
  }
  text += line.slice(pos);
  if (text) out.push({ text });
  return out;
}

/**
 * Append a todo line to `container` as text nodes and links. DOM APIs only: no
 * HTML string is ever built from the line, so no markup can be injected.
 */
export function renderTodoLine(container: HTMLElement, line: string): void {
  const doc = container.ownerDocument;
  for (const seg of todoSegments(line)) {
    if (!seg.href) { container.appendChild(doc.createTextNode(seg.text)); continue; }
    const a = doc.createElement('a');
    a.setAttribute('href', seg.href);
    a.textContent = seg.text;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    container.appendChild(a);
  }
}
