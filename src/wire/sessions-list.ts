/**
 * Wire contract for GET /api/sessions: the one shape both the server route and
 * the browser client compile against. Type-only (no runtime code, no imports),
 * so the frontend tsconfig can include it without pulling in server modules.
 *
 * Rows stay generic: the server's list row and the client's view row are
 * allowed to differ, but the envelope (including the nullable active id) is
 * shared. Peer responses are NOT this type: an older peer may send another
 * shape, so they arrive as unknown rows and are normalized by the reader.
 */

export interface WireModelInfo {
  id: string;
  name: string;
  cost: number;
  priceCategory?: 'low' | 'medium' | 'high' | 'very_high';
  category?: 'lightweight' | 'versatile' | 'powerful';
  inputPerMtok?: number;
  outputPerMtok?: number;
  cachePerMtok?: number;
  contextWindow?: number;
  supportsReasoningEffort?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export interface SessionsListWire<Row> {
  /** Null when no session is selected (a fresh server, or after archiving it). */
  activeSessionId: string | null;
  currentCwd: string;
  sessions: Row[];
  /** MRU snapshot order (session ids). */
  sessionOrder: string[];
  /** Sessions with unobserved activity. */
  unobservedCount: number;
  /** "<hostname> (<url>)" to that peer's raw rows. Untrusted, unvalidated. */
  peers: Record<string, unknown[]>;
  models: WireModelInfo[];
}
