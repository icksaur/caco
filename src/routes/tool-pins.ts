/**
 * Tool pin routes (spec-tool-pins).
 *
 *   GET  /api/tool-pins  -> { pinned: [{ key, available }], top: [{ key, count, pinned }] }
 *   POST /api/tool-pins  { action: 'pin'|'unpin', tool, sessionId? } -> { ok, key, changed, enabledHere }
 *
 * POST is for a person at a Caco page (same origin plus the human UI token), so a
 * session cannot pin tools for itself.
 */

import { Router, Request, Response } from 'express';
import { isSameOriginRequest, trustedHosts } from '../security/same-origin.js';
import { hasHumanToken } from '../human-token.js';
import { allLearnedKeys } from '../tool-key-registry.js';
import { getPinnedTools, setToolPinned } from '../tool-pin-store.js';
import { topEnabled, monthCounts } from '../tool-enable-stats.js';
import { sessionManager } from '../session-manager.js';

const router = Router();

export type PinResolution = { ok: true; key: string } | { ok: false; error: string };

/** A full MCP key, or a bare tool name that ends exactly one known key. Pure. */
export function resolvePinTarget(input: string, known: readonly string[]): PinResolution {
  const name = input.trim();
  if (!name) return { ok: false, error: 'Usage: /caco.pin-mcp-tool <tool>' };
  if (known.includes(name)) return { ok: true, key: name };
  const bare = known.filter(k => k.endsWith('-' + name) || k.endsWith('/' + name));
  if (bare.length === 1) return { ok: true, key: bare[0] };
  if (bare.length > 1) return { ok: false, error: `"${name}" matches ${bare.slice(0, 5).join(', ')}; use the full name` };
  const lower = name.toLowerCase();
  const close = known.filter(k => k.toLowerCase().includes(lower)).slice(0, 5);
  return { ok: false, error: `Unknown MCP tool "${name}"${close.length ? `; did you mean ${close.join(', ')}?` : ''}` };
}

router.get('/tool-pins', (_req: Request, res: Response) => {
  const pins = getPinnedTools();
  const known = new Set(allLearnedKeys() as string[]);
  const counts = monthCounts();
  res.json({
    pinned: [...pins].sort().map(key => ({ key, available: known.has(key), count: counts.get(key) ?? 0 })),
    top: topEnabled(10).map(t => ({ ...t, pinned: pins.has(t.key) })),
  });
});

router.post('/tool-pins', async (req: Request, res: Response) => {
  const origin = req.headers.origin;
  if (!origin || !isSameOriginRequest(origin, req.headers.host, trustedHosts) || !hasHumanToken(req.headers)) {
    res.status(403).json({ error: 'Pinning is only available from a Caco page on this server' });
    return;
  }
  const { action, tool, sessionId } = (req.body ?? {}) as { action?: unknown; tool?: unknown; sessionId?: unknown };
  if ((action !== 'pin' && action !== 'unpin') || typeof tool !== 'string') {
    res.status(400).json({ error: 'Expected { action: "pin" | "unpin", tool }' });
    return;
  }
  // Unpin also accepts a pinned key that is no longer known (its server was removed).
  const known = action === 'unpin' ? [...new Set([...(allLearnedKeys() as string[]), ...getPinnedTools()])] : allLearnedKeys() as string[];
  const target = resolvePinTarget(tool, known);
  if (!target.ok) { res.status(400).json({ error: target.error }); return; }
  let changed: boolean;
  try {
    changed = setToolPinned(target.key, action === 'pin');
  } catch {
    res.status(500).json({ error: 'Could not save the pin' });
    return;
  }
  let enabledHere = false;
  if (action === 'pin' && typeof sessionId === 'string' && sessionId) {
    const r = await sessionManager.enableTools(sessionId, [target.key], { continueAfter: false }).catch(() => null);
    enabledHere = !!(r && r.ok && r.enabled.length > 0);
  }
  res.json({ ok: true, key: target.key, changed, enabledHere });
});

export { router };
