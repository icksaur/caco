/**
 * Server Configuration
 */

export const DEFAULT_PORT = 53000;
const DEFAULT_HOST = '127.0.0.1';

export const PORT = parseInt(
  process.env.CACO_PORT || process.env.PORT || String(DEFAULT_PORT),
  10
);

export const HOST = process.env.CACO_HOST || DEFAULT_HOST;

/**
 * Address for server self-calls (agent tools, delegate, herd, scheduler).
 *
 * CONTRACT: an ESM live binding, reassigned by `setBoundPort` once the server
 * binds, which may be a fallback port. Read it at call time; never copy it into
 * a module-level constant or a closure built at import, or that copy keeps the
 * requested port and self-calls miss the server. CACO_SERVER_URL, when set,
 * always wins.
 */
export let SERVER_URL = process.env.CACO_SERVER_URL || `http://localhost:${PORT}`;

let boundPort = PORT;

/** The port the server is listening on; the requested port until it binds. */
export function getBoundPort(): number {
  return boundPort;
}

export function setBoundPort(port: number): void {
  boundPort = port;
  if (!process.env.CACO_SERVER_URL) SERVER_URL = `http://localhost:${port}`;
}

/** A browsable URL for a bind address: a wildcard host becomes localhost, an IPv6 literal is bracketed. */
export function serverUrlFor(host: string, port: number): string {
  if (!host || host === '0.0.0.0' || host === '::') return `http://localhost:${port}`;
  return host.includes(':') ? `http://[${host}]:${port}` : `http://${host}:${port}`;
}

// Timeouts (milliseconds)
export const DISPATCH_TIMEOUT_MS = 5 * 60 * 1000;
export const SCHEDULE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const SCHEDULE_BUSY_DELAY_MS = 60 * 60 * 1000;
/** A slug run still `running` this long after accept is recorded as failed. */
export const SCHEDULE_TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;

// Session self-wakes (spec-session-wake). A separate, finer loop than the slug
// scheduler so a 1 h cadence is not late by up to 30 min.
export const WAKE_CHECK_INTERVAL_MS = Number(process.env.CACO_WAKE_CHECK_INTERVAL_MS) || 5 * 60 * 1000;
export const WAKE_MIN_HOURS = 1;
export const WAKE_MAX_HOURS = 168;
export const WAKE_NOTE_MAX = 200;
export const WAKE_MAX_ACTIVE = Number(process.env.CACO_WAKE_MAX) || 20;
export const WAKE_MAX_RUNNING = Number(process.env.CACO_WAKE_MAX_RUNNING) || 2;
// A failed wake retries sooner than its cadence: 10, 20, 40, 80 min (+/-20%
// jitter, capped at the cadence), and pauses after this many failures in a row.
export const WAKE_MAX_FAILURES = 5;
export const WAKE_RETRY_BASE_MS = 10 * 60 * 1000;
export const WAKE_HUMAN_QUIET_MS = 30 * 60 * 1000;
export const WAKE_EXPIRE_MS = Number(process.env.CACO_WAKE_EXPIRE_MS) || 7 * 24 * 60 * 60 * 1000;
export const WAKE_TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;

// Restart resume (spec-restart-resume).
export const RESUME_MAX_AGE_MS = 10 * 60 * 1000;
export const RESUME_MAX_CHAIN = 5;
export const RESUME_POST_TIMEOUT_MS = 20_000;
export const RESUME_DELIVERY_DEADLINE_MS = 60_000;
export const RESUME_PROMPT = 'Caco server restarted. If you are seeing this, the restart was successful and you can continue work. '
  + 'This turn is not human-initiated, so guarded communication tools are unavailable until the user sends a message.';
export const WAKE_WINDOW_DEFAULT = 'Mon-Fri 07:00-19:00';
export const WAKE_WINDOW = process.env.CACO_WAKE_WINDOW || WAKE_WINDOW_DEFAULT;

// Tool pins (spec-tool-pins): suggest pinning tools re-enabled more than this many
// times in the last four weeks, at most this many at once.
export const PIN_HINT_MIN = 20;
export const PIN_HINT_COUNT = 3;

// Instance identity (spec-session-overview): display-name override for ~/.caco/instance.json.
export const INSTANCE_NAME_OVERRIDE = process.env.CACO_INSTANCE_NAME?.trim() || undefined;

// Cache TTLs (milliseconds)
export const OUTPUT_CACHE_TTL_MS = 30 * 60 * 1000;
export const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

// Limits
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
export const EXEC_TIMEOUT_MS = 60 * 1000;
export const EXEC_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// Agent runaway guard
export const AGENT_MAX_DEPTH = 3;
export const AGENT_MAX_AGE_SECONDS = 60 * 60;
export const AGENT_RATE_LIMIT_CALLS = 10;
export const AGENT_RATE_LIMIT_WINDOW_SECONDS = 60;

// Soft-archive folder reaper (spec-soft-archive-folder, spec-archive-staging).
// Sessions parked in the AUTO_ARCHIVE_FOLDER and quiescent past
// AUTO_ARCHIVE_IDLE_MS are auto-archived (the reversible export+remove).
// Both entry paths share this window: `caco_herd disown` parks children here,
// and `/caco.session-archive` stages the user's own session. The window is
// sized for a human's second thoughts, which is the slower of the two needs;
// it supersedes the shorter herd observation window spec-soft-archive-folder
// originally described.
export const AUTO_ARCHIVE_FOLDER = 'auto-archive';
export const AUTO_ARCHIVE_IDLE_MS = Number(process.env.CACO_AUTO_ARCHIVE_IDLE_MS) || 3 * 24 * 60 * 60 * 1000;
export const AUTO_ARCHIVE_SWEEP_INTERVAL_MS = Number(process.env.CACO_AUTO_ARCHIVE_SWEEP_INTERVAL_MS) || 60 * 60 * 1000;
export const AUTO_ARCHIVE_ENABLED = process.env.CACO_AUTO_ARCHIVE !== '0';

// Auto-park (spec-auto-park-idle-root): a fourth entry path into the auto-archive
// folder. Root sessions (folder unset) that have sat untouched past AUTO_PARK_IDLE_MS
// are moved into auto-archive, but ONLY when the root population is at or above
// AUTO_PARK_ROOT_THRESHOLD (volume + age conjunction, not a rolling age cull). The
// reaper's 3-day grace period runs from parking, so nothing is destroyed for at
// least AUTO_PARK_IDLE_MS + AUTO_ARCHIVE_IDLE_MS after last activity. Off with
// CACO_AUTO_PARK=0.
export const AUTO_PARK_ENABLED = process.env.CACO_AUTO_PARK !== '0';
export const AUTO_PARK_ROOT_THRESHOLD = Number(process.env.CACO_AUTO_PARK_ROOT_THRESHOLD) || 30;
export const AUTO_PARK_IDLE_MS = Number(process.env.CACO_AUTO_PARK_IDLE_MS) || 21 * 24 * 60 * 60 * 1000;
export const AUTO_PARK_MAX_PER_TICK = Number(process.env.CACO_AUTO_PARK_MAX_PER_TICK) || 100;

// caco_run_workflow (code-execution orchestration). On by default: it runs
// arbitrary code auto-approved, but only ever the read-oriented `caco` facade
// inside a bounded child process. Opt out with CACO_WORKFLOW=0.
export const WORKFLOW_ENABLED = process.env.CACO_WORKFLOW !== '0';
export const WORKFLOW_TIMEOUT_DEFAULT_MS = 30 * 1000;
// Floor for a caller-requested timeout: a run must outlive tsx child startup
// (node boot + esbuild transform, ~400ms) or it would time out before its code
// began. Tests that assert timeout behaviour use this to stay as short as the
// runner permits without becoming vacuous.
export const WORKFLOW_TIMEOUT_MIN_MS = 1000;
// Real hard cap. Advertised as 120s in the tool description (WORKFLOW_TIMEOUT_ADVERTISED_MS)
// with ~10s wiggle room so commands near the advertised limit still complete.
export const WORKFLOW_TIMEOUT_CAP_MS = 130 * 1000;
export const WORKFLOW_TIMEOUT_ADVERTISED_MS = 120 * 1000;
export const WORKFLOW_KILL_GRACE_MS = 2 * 1000;
export const WORKFLOW_LOG_CAP_BYTES = 256 * 1024;
export const WORKFLOW_EMIT_CAP_BYTES = 16 * 1024;
// Hard ceiling on the result envelope the runner will read into memory, so a
// runaway emit() (e.g. a 1 GB string) can never exhaust the Caco process.
export const WORKFLOW_RESULT_MAX_BYTES = 2 * 1024 * 1024;

// Workflow savings model (see docs/spec-workflow-savings-model.md). Tunables.
// Rough output tokens one tool-call arg block would have cost the model.
export const WORKFLOW_AVG_TOOLCALL_TOKENS = 40;
// Fallback per-round-trip latency before any request has completed (ms).
export const WORKFLOW_AVG_ROUNDTRIP_MS = 8000;
// Sanity cap so one pathological fan-out cannot dominate the headline.
export const WORKFLOW_MAX_VIRTUAL_TOOLCALLS_PER_RUN = 1000;
// Round trips before batchFactor (tool calls/turn) is trusted; below it, full credit.
export const BATCH_WARMUP_TURNS = 3;

// Extension→MIME mapping (single source of truth for file types)
export const MIME_TYPES: Record<string, string> = {
  // Images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  // Text
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  ts: 'text/typescript',
  json: 'application/json',
  xml: 'application/xml',
  // Code
  py: 'text/x-python',
  rb: 'text/x-ruby',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  cpp: 'text/x-c++',
  h: 'text/x-c',
  sh: 'text/x-shellscript',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  toml: 'text/toml',
  // Documents
  pdf: 'application/pdf',
  // Audio (browser-native playback in the files applet's audio viewer)
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  opus: 'audio/ogg',
  flac: 'audio/flac',
};

