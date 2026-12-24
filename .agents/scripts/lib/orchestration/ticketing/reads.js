/**
 * lib/orchestration/ticketing/reads.js — Ticketing read-side surface:
 * validators, markers, and the per-provider structured-comment caches.
 * Never issues a mutating provider call.
 */

import { AGENT_LABELS } from '../../label-constants.js';

export const STATE_LABELS = {
  READY: AGENT_LABELS.READY,
  EXECUTING: AGENT_LABELS.EXECUTING,
  // Held between close-preflight and a confirmed PR merge; must be a valid
  // prior state for the post-merge `--resume` flip to `done`.
  CLOSING: AGENT_LABELS.CLOSING,
  DONE: AGENT_LABELS.DONE,
  // The single HITL pause point (instructions.md § 1.J).
  BLOCKED: AGENT_LABELS.BLOCKED,
};

export const ALL_STATES = Object.values(STATE_LABELS);

/**
 * Structured-comment types accepted by the post/upsert paths. The list checks
 * writes only, so a type leaves it with its last writer and the comments of
 * that type already on a ticket stay readable.
 */
export const STRUCTURED_COMMENT_TYPES = Object.freeze([
  'progress',
  'friction',
  'notification',
  // Single findings contract for code review and lens findings.
  'verification-results',
  // The only comment persist posts on each Story; the marker makes a
  // re-persist upsert in place.
  'story-plan-state',
  // Posted before closing a superseded source issue; the marker keeps
  // re-runs from double-commenting.
  'superseded-by',
  // The source ticket's pre-plan title and body, posted once before a
  // one-for-one rewrite; first write wins, so re-plans keep the original.
  'plan-rewrite',
  // Opt-in per-Story close outcome record, upserted on every close attempt.
  'story-outcome',
]);

/**
 * The one type whose comments are a log: each note is added, and no writer
 * edits or deletes an earlier one.
 */
export const LOG_COMMENT_TYPE = 'friction';

export function isValidStructuredCommentType(type) {
  return STRUCTURED_COMMENT_TYPES.includes(type);
}

export function assertValidStructuredCommentType(type) {
  if (isValidStructuredCommentType(type)) return;
  throw new Error(
    `Invalid structured-comment type: ${JSON.stringify(type)}. ` +
      `Accepted: ${STRUCTURED_COMMENT_TYPES.join(', ')}.`,
  );
}

/**
 * HTML marker identifying a structured comment. `attrs` discriminates
 * several snapshots of one type, so an upsert doesn't overwrite a sibling.
 *
 * @param {Record<string, string|number>} [attrs]
 */
export function structuredCommentMarker(type, attrs = null) {
  let attrStr = '';
  if (attrs && typeof attrs === 'object') {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null) continue;
      attrStr += ` ${key}="${String(value)}"`;
    }
  }
  return `<!-- ap:structured-comment type="${type}"${attrStr} -->`;
}

/**
 * Per-provider `(ticketId, type, attrs)` → resolved comment (or `null` miss).
 * Upsert refreshes and post evicts entries. WeakMap-scoped so fakes stay
 * isolated.
 */
const _structuredCommentCache = new WeakMap();

/**
 * Snapshot of a ticket with `subTickets` pinned (default `[]`); pure.
 *
 * @param {{ subTickets?: Array<object> }} [opts]
 */
export function buildStorylessTicketSnapshot(ticket, opts = {}) {
  if (ticket == null) return null;
  const subTickets = Array.isArray(opts.subTickets) ? opts.subTickets : [];
  return { ...ticket, subTickets };
}

/**
 * @returns {Map<string, object|null>}
 */
export function getProviderCommentCache(provider) {
  if (!provider || typeof provider !== 'object') return new Map();
  let map = _structuredCommentCache.get(provider);
  if (!map) {
    map = new Map();
    _structuredCommentCache.set(provider, map);
  }
  return map;
}

/**
 * Attrs are key-sorted so equivalent bags collide.
 *
 * @param {Record<string, string|number>|null} attrs
 */
export function structuredCommentCacheKey(ticketId, type, attrs) {
  if (!attrs || typeof attrs !== 'object') {
    return `${ticketId}|${type}|`;
  }
  const sorted = Object.keys(attrs)
    .sort()
    .map((k) => `${k}=${String(attrs[k])}`)
    .join('&');
  return `${ticketId}|${type}|${sorted}`;
}

/**
 * Per-provider ticketId → full comment array, so lookups for different types
 * on one ticket share one fetch. Structured-comment writes evict the entry.
 */
const _rawCommentsCache = new WeakMap();

/**
 * @returns {Map<number, object[]>}
 */
export function getProviderRawCommentsCache(provider) {
  if (!provider || typeof provider !== 'object') return new Map();
  let map = _rawCommentsCache.get(provider);
  if (!map) {
    map = new Map();
    _rawCommentsCache.set(provider, map);
  }
  return map;
}

/** Drop both memoised views, so the next lookup reads the ticket again. */
export function forgetStructuredComment(
  provider,
  ticketId,
  type,
  attrs = null,
) {
  getProviderCommentCache(provider).delete(
    structuredCommentCacheKey(ticketId, type, attrs),
  );
  getProviderRawCommentsCache(provider).delete(ticketId);
}

export function _resetRawCommentsCache(provider) {
  if (provider && typeof provider === 'object') {
    _rawCommentsCache.delete(provider);
  }
}

export function _resetStructuredCommentCache(provider) {
  if (provider && typeof provider === 'object') {
    _structuredCommentCache.delete(provider);
  }
}

/**
 * Read-only view of a provider's cache (do not mutate).
 */
export function _peekStructuredCommentCache(provider) {
  if (provider && typeof provider === 'object') {
    return _structuredCommentCache.get(provider) ?? new Map();
  }
  return new Map();
}

/**
 * Latest comment carrying `structuredCommentMarker(type, attrs)`; memoised
 * per `(ticketId, type, attrs)`, including misses.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {Record<string, string|number>} [attrs]
 */
export async function findStructuredComment(
  provider,
  ticketId,
  type,
  attrs = null,
) {
  const cacheKey = structuredCommentCacheKey(ticketId, type, attrs);
  const cache = getProviderCommentCache(provider);
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }
  const marker = structuredCommentMarker(type, attrs);
  const rawCache = getProviderRawCommentsCache(provider);
  let comments;
  if (rawCache.has(ticketId)) {
    comments = rawCache.get(ticketId);
  } else {
    comments = (await provider.getTicketComments(ticketId)) ?? [];
    rawCache.set(ticketId, comments);
  }
  // Comments sort ascending by creation; take the last match.
  const matches = comments.filter(
    (c) => typeof c.body === 'string' && c.body.includes(marker),
  );
  const resolved = matches.length === 0 ? null : matches[matches.length - 1];
  cache.set(cacheKey, resolved);
  return resolved;
}
