/**
 * Human UI token (spec-runaway-safety, "Human turns").
 *
 * One random token per server process. It is delivered only inline in the HTML
 * of a page navigation (index.html, pager.html), never in a JSON API response.
 * The page's own code reads it once into a module-private closure and deletes the
 * global, so applet scripts loaded later in the same document cannot read it.
 * A request that carries it in `X-Caco-Human` (plus the client origin marker)
 * may be classified as a human turn; everything else is automatic.
 */

import { randomBytes, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';

export const HUMAN_TOKEN_HEADER = 'X-Caco-Human';
/** The page global the bootstrap sets; the client deletes it on first read. */
export const HUMAN_TOKEN_GLOBAL = '__cacoHumanToken';

const token = randomBytes(32).toString('base64url');
const tokenBuf = Buffer.from(token, 'utf8');

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** Whether the request carries this process's token. Constant-time compare. */
export function hasHumanToken(headers: IncomingHttpHeaders): boolean {
  const v = header(headers, HUMAN_TOKEN_HEADER);
  if (typeof v !== 'string') return false;
  const buf = Buffer.from(v, 'utf8');
  return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf);
}

/**
 * Whether a page request may receive the token: a browser navigation (document
 * or frame). A same-origin `fetch('/')` from an applet script carries
 * `Sec-Fetch-Mode: cors` or `same-origin` and gets the page without it. A
 * request with no `Sec-Fetch-*` at all (not a modern browser) is served the
 * token too; see the residual risk in the spec.
 */
export function pageMayReceiveToken(headers: IncomingHttpHeaders): boolean {
  const mode = header(headers, 'sec-fetch-mode');
  if (mode !== undefined && mode !== 'navigate') return false;
  const dest = header(headers, 'sec-fetch-dest');
  return dest === undefined || dest === 'document' || dest === 'iframe' || dest === 'frame';
}

/** The inline bootstrap: set the global once and remove this script element, so
 *  the token is not left in the DOM. */
export function humanTokenBootstrap(): string {
  return `<script>window.${HUMAN_TOKEN_GLOBAL}=${JSON.stringify(token)};`
    + 'if(document.currentScript)document.currentScript.remove();</script>';
}

/** Insert the bootstrap at the end of `<head>` when the request may receive it. */
export function injectHumanToken(html: string, headers: IncomingHttpHeaders): string {
  if (!pageMayReceiveToken(headers)) return html;
  return html.replace(/<\/head>/i, m => humanTokenBootstrap() + m);
}

/** Test seam: the token, for building authorized requests. */
export function _humanTokenForTests(): string {
  return token;
}
