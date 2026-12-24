/**
 * lib/orchestration/ticketing/comments.js — The shared structured-comment
 * writer. One comment per type is edited in place; `friction` is a log that
 * only grows. The rule is keyed on the comment type, so callers do not choose.
 */

import { Logger } from '../../Logger.js';
import {
  assertValidStructuredCommentType,
  findStructuredComment,
  forgetStructuredComment,
  getProviderCommentCache,
  LOG_COMMENT_TYPE,
  structuredCommentCacheKey,
  structuredCommentMarker,
} from './reads.js';

/** A body that opens with its own `type` marker does not get a second one. */
function withTypeMarker(type, body) {
  const marker = structuredCommentMarker(type);
  const opening = marker.slice(0, -' -->'.length);
  return body.startsWith(opening) ? body : `${marker}\n\n${body}`;
}

/**
 * The newest comment of `type`, read afresh: another process may have added
 * one since the last read. An unreadable ticket answers null, because a
 * repeated note beats a lost one.
 */
async function readNewest(provider, ticketId, type) {
  forgetStructuredComment(provider, ticketId, type);
  try {
    return await findStructuredComment(provider, ticketId, type);
  } catch (err) {
    Logger.warn(
      `[Ticketing] Could not read prior ${type} comments on #${ticketId}: ${err?.message ?? err}`,
    );
    return null;
  }
}

/** The newest log comment when it already holds `annotated`, else null. */
async function newestIfSame(provider, ticketId, type, annotated) {
  const newest = await readNewest(provider, ticketId, type);
  if (!newest) return null;
  // A comment read from GitHub starts with the visible badge.
  const start = newest.body.indexOf(structuredCommentMarker(type));
  const text = newest.body.slice(start);
  return text.trim() === annotated.trim() ? newest : null;
}

/**
 * Add a comment carrying its type's marker. A log type posts nothing when its
 * newest comment already has this text, and answers that comment's id.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {string} type A registered structured-comment type.
 * @param {string} payload
 * @returns {Promise<unknown>} The provider's `postComment` result (may be
 *   `undefined`; treat any id as best-effort).
 */
export async function postStructuredComment(provider, ticketId, type, payload) {
  assertValidStructuredCommentType(type);
  const body = withTypeMarker(type, payload);
  if (type === LOG_COMMENT_TYPE) {
    const same = await newestIfSame(provider, ticketId, type, body);
    if (same) return { commentId: same.id };
  }
  const posted = await provider.postComment(ticketId, { type, body });
  forgetStructuredComment(provider, ticketId, type);
  return posted;
}

/**
 * Write the ticket's one structured comment of `type` (and `attrs`): edit it
 * in place when it is there, post it when it is not or was deleted by hand. A
 * refused edit throws and leaves the old comment untouched. `attrs` keeps
 * several snapshots of one type side by side. A log type is never edited: it
 * goes through `postStructuredComment`.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {Record<string, string|number>} [attrs]
 * @returns {Promise<{ commentId: number }>}
 */
export async function upsertStructuredComment(
  provider,
  ticketId,
  type,
  body,
  attrs = null,
) {
  assertValidStructuredCommentType(type);
  if (type === LOG_COMMENT_TYPE) {
    return postStructuredComment(provider, ticketId, type, body);
  }
  const payload = {
    type,
    body: `${structuredCommentMarker(type, attrs)}\n\n${body}`,
  };
  const existing = await findStructuredComment(provider, ticketId, type, attrs);
  let result = existing
    ? await provider.updateComment(existing.id, payload)
    : null;
  if (!result) {
    // Evict first so a failed post can't leave the caches pointing at a
    // deleted comment.
    forgetStructuredComment(provider, ticketId, type, attrs);
    result = await provider.postComment(ticketId, payload);
  }
  forgetStructuredComment(provider, ticketId, type, attrs);
  // Seed a minimal `{ id, body }` row so the next upsert skips the list call.
  // Providers return `commentId` (GitHub) or `id` (fakes).
  const id = result?.commentId ?? result?.id;
  if (typeof id === 'number') {
    getProviderCommentCache(provider).set(
      structuredCommentCacheKey(ticketId, type, attrs),
      { id, body: payload.body },
    );
  }
  return result;
}
