/**
 * Whose `agent::blocked` a Story carries. A phase that blocks a Story keeps a
 * claim: the label event it caused and the friction comment beside it. Only
 * while both are still the Story's newest may that phase take the label off.
 *
 * @typedef {{ eventId: number, commentId: number|string }} LabelClaim
 */

import { forgetStructuredComment } from './ticketing/reads.js';
import { findStructuredComment, STATE_LABELS } from './ticketing.js';

export async function readBlocked(provider, storyId) {
  const { labels } = await provider.getTicket(storyId, { fresh: true });
  return labels.includes(STATE_LABELS.BLOCKED);
}

/** The id of the event that last set `agent::blocked`. */
export async function newestBlockEvent(provider, storyId) {
  const events = await provider.getTicketEvents(storyId);
  return events.findLast(
    (e) => e?.event === 'labeled' && e.label?.name === STATE_LABELS.BLOCKED,
  )?.id;
}

/**
 * Whether the block now on the Story is the one `claim` names. Another phase
 * that blocks an already blocked Story adds no label event, only its friction
 * comment, so both must match.
 *
 * @param {LabelClaim|undefined} claim
 */
export async function isClaimed(provider, storyId, claim) {
  if (!claim) return false;
  if ((await newestBlockEvent(provider, storyId)) !== claim.eventId) {
    return false;
  }
  forgetStructuredComment(provider, storyId, 'friction');
  const newest = await findStructuredComment(provider, storyId, 'friction');
  return newest != null && String(newest.id) === String(claim.commentId);
}
