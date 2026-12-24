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
 * The ticket's comments of `type`, oldest first, read afresh: another process
 * may have added one since the last read. An unreadable ticket answers none,
 * because a repeated note beats a lost one.
 */
async function readLog(provider, ticketId, type) {
  const marker = structuredCommentMarker(type);
  try {
    const comments = (await provider.getTicketComments(ticketId)) ?? [];
    return comments.filter((c) => c.body?.includes(marker));
  } catch (err) {
    Logger.warn(
      `[Ticketing] Could not read prior ${type} comments on #${ticketId}: ${err?.message ?? err}`,
    );
    return [];
  }
}

/** The log comment that makes posting `annotated` a repeat, if there is one. */
async function repeatOf(provider, ticketId, type, annotated, once) {
  const log = await readLog(provider, ticketId, type);
  const marker = structuredCommentMarker(type);
  // A comment read from GitHub starts with the visible badge.
  const text = (c) => c.body.slice(c.body.indexOf(marker)).trim();
  return (once ? log : log.slice(-1)).find((c) => text(c) === annotated.trim());
}

/**
 * Add a comment carrying its type's marker. A log type posts nothing when its
 * newest comment already has this text, and answers that comment's id.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {string} type A registered structured-comment type.
 * @param {string} payload
 * @param {{ once?: boolean }} [opts] `once` is for a log note that does not
 *   say why the ticket is blocked: any earlier comment with this text counts,
 *   not only the newest. Without it, a run that adds such a note and then
 *   stops on a block would repeat both when it is re-run.
 * @returns {Promise<unknown>} The provider's `postComment` result (may be
 *   `undefined`; treat any id as best-effort).
 */
export async function postStructuredComment(
  provider,
  ticketId,
  type,
  payload,
  { once = false } = {},
) {
  assertValidStructuredCommentType(type);
  const body = withTypeMarker(type, payload);
  if (type === LOG_COMMENT_TYPE) {
    const same = await repeatOf(provider, ticketId, type, body, once);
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
