/**
 * Cost breaker routes (spec-runaway-safety Layer 4).
 *
 *   GET  /api/cost-breaker              -> BreakerState
 *   POST /api/cost-breaker/allow-human  -> { ok, changed, state }
 *   POST /api/cost-breaker/reset        -> { ok, changed, state } | 409 { code: 'COST_BREAKER_OVER_LIMIT' }
 *
 * The two actions are browser-only: they require an Origin header from this
 * server's own origin, on top of the global same-origin guard, so a session's
 * own tools (which send no Origin) cannot clear the breaker they tripped.
 * Both are idempotent per trip.
 */

import { Router, Request, Response } from 'express';
import { isSameOriginRequest, trustedHosts } from '../security/same-origin.js';
import { allowHumanTurns, breakerState, resetBreaker } from '../dispatch-admission.js';

const router = Router();

function browserSameOrigin(req: Request, res: Response): boolean {
  const origin = req.headers.origin;
  if (origin && isSameOriginRequest(origin, req.headers.host, trustedHosts)) return true;
  res.status(403).json({ error: 'This action is only available from a Caco page on this server' });
  return false;
}

router.get('/cost-breaker', (_req: Request, res: Response) => {
  res.json(breakerState());
});

router.post('/cost-breaker/allow-human', (req: Request, res: Response) => {
  if (!browserSameOrigin(req, res)) return;
  const r = allowHumanTurns();
  res.json({ ok: true, changed: r.changed, state: r.state });
});

router.post('/cost-breaker/reset', (req: Request, res: Response) => {
  if (!browserSameOrigin(req, res)) return;
  const client = (req.headers['x-client-id'] as string | undefined)?.slice(0, 64) || 'unknown';
  const r = resetBreaker(client);
  if (!r.ok) {
    res.status(409).json({
      error: `Spending in the last hour (${r.hourCredits} credits) is still over the hourly limit (${r.limit}). Try again later, or use "Allow my messages".`,
      code: 'COST_BREAKER_OVER_LIMIT',
      hourCredits: r.hourCredits,
      limit: r.limit,
    });
    return;
  }
  res.json({ ok: true, changed: r.changed, state: r.state });
});

export { router };
