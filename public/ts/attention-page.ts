/**
 * Built to public/attention.js (IIFE) for the static pager.html, which has no
 * module bundle of its own (docs/spec-portal-notifications.md).
 */
import { createAttentionOwner, mountEnableControl } from './attention-owner.js';

(globalThis as unknown as { cacoAttention?: unknown }).cacoAttention = { createAttentionOwner, mountEnableControl };
