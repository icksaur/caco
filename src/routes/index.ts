/**
 * Routes Index
 * 
 * Exports all route modules for the server.
 */

export { router as sessionRoutes } from './sessions.js';
export { router as apiRoutes } from './api.js';
export { router as sessionMessageRoutes } from './session-messages.js';
export { router as workspaceRoutes } from './workspace-api.js';
export { router as mcpAuthRoutes } from './mcp-auth.js';
export { router as wakeRoutes } from './wakes.js';
export { router as shellRoutes } from './shell.js';
export { router as surfaceRoutes } from './surface.js';
export { router as watchRoutes } from './watch.js';
export { router as fileEditsRoutes } from './file-edits.js';
export { router as draftRoutes } from './draft.js';
export { router as usageRoutes } from './usage.js';
export { router as idleRoutes } from './idle.js';
export { router as pagerRoutes } from './pager.js';
export { router as overviewRoutes } from './overview.js';
export { router as costBreakerRoutes } from './cost-breaker.js';
export { router as toolPinRoutes } from './tool-pins.js';
