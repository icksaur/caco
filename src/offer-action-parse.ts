/**
 * Inline offer-action parsing (tool-diet A3).
 *
 * The model ends a message with a fenced block to offer next-step buttons:
 *
 *   ```caco-actions
 *   Fix the failing test
 *   Add a regression test
 *   ```
 *
 * This module extracts those options into the same `responseOptions` the
 * `caco_offer_action` tool wrote, so the existing pinned-button UI is unchanged.
 *
 * Validation (`normalizeOptions`) is shared with the tool so the two paths can
 * never diverge during the bake-in period.
 */

export const MAX_OPTIONS = 4;
export const MAX_TODOS = 3;
export const MAX_OPTION_LENGTH = 200;
/** Added when todos survive and no button does (spec-offer-todos, hardening). */
export const DONE_BUTTON = 'Done, continue';

/** A line the user must do personally; shown as text, never sent (spec-offer-todos). */
export function isTodoOption(line: string): boolean {
  return /^todo(?:\s+[\w-]+)?\s*:/i.test(line.trim());
}

/**
 * Trim, drop blanks, truncate each to MAX_OPTION_LENGTH, then cap todos to
 * MAX_TODOS and buttons to MAX_OPTIONS separately. The result is canonical:
 * todos first, then buttons, each kind in its original order, so moving a todo
 * past a button is not a different offer. Todos with no surviving button get
 * the fixed DONE_BUTTON, so the user always has a one-tap way to report done.
 */
export function normalizeOptions(raw: string[]): string[] {
  const lines = raw
    .map(o => o.trim())
    .filter(Boolean)
    .map(o => (o.length > MAX_OPTION_LENGTH ? o.slice(0, MAX_OPTION_LENGTH) : o));
  const todos = lines.filter(isTodoOption).slice(0, MAX_TODOS);
  const buttons = lines.filter(o => !isTodoOption(o)).slice(0, MAX_OPTIONS);
  if (todos.length > 0 && buttons.length === 0) buttons.push(DONE_BUTTON);
  return [...todos, ...buttons];
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** The `prompt`, `text` or `label` string of a JSON object (first present wins). */
function objectLine(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of ['prompt', 'text', 'label']) {
    const v = obj[key];
    if (key in obj) return typeof v === 'string' ? v : null;
  }
  return null;
}

function tryJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

/**
 * The block body as lines, recovering the two JSON shapes sessions still emit:
 * a whole-body array of strings (or of label objects), and a single-line label
 * object. Anything else is taken literally. Recovered strings containing a
 * control character are dropped.
 */
function bodyLines(body: string): string[] {
  const whole = tryJson(body.trim());
  if (Array.isArray(whole) && whole.length > 0) {
    const recovered = whole.every(e => typeof e === 'string')
      ? whole as string[]
      : whole.every(e => objectLine(e) !== null) ? whole.map(e => objectLine(e)!) : null;
    if (recovered) return recovered.filter(s => !CONTROL_RE.test(s));
  }
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    const recovered = t.startsWith('{') ? objectLine(tryJson(t)) : null;
    if (recovered === null) out.push(line);
    else if (!CONTROL_RE.test(recovered)) out.push(recovered);
  }
  return out;
}

/**
 * Final-trailer rule: a `caco-actions` block counts ONLY when it is the last
 * top-level content of the message (its closing fence is the final non-
 * whitespace text). The body may not contain a fence, so a `caco-actions`
 * sample quoted mid-message or actions emitted before more prose never match.
 *
 * Returns the normalized option list, or [] when there is no qualifying block.
 */
const TRAILER_RE = /(?:^|\n)```caco-actions[ \t]*\r?\n((?:(?!```)[\s\S])*?)\r?\n```[ \t]*$/;

export function extractActionOptions(message: string): string[] {
  if (!message) return [];
  const trimmed = message.replace(/\s+$/, '');
  const match = TRAILER_RE.exec(trimmed);
  if (!match) return [];
  const body = match[1];
  return normalizeOptions(bodyLines(body));
}
