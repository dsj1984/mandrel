/** The review-first stage: a retry after a CRITICAL settles the held review before any check. */

import { handoffStepName } from '../story-progress.js';
import { stepReview } from './review.js';
import { skipped } from './shared.js';

/** The retry's held review, settled before any other step; clean adds nothing. */
export async function stepReviewFirst(ctx) {
  const review = await ctx.reviewPending;
  return review?.stop ? [review, ...skippedAfterReviewFirst(ctx.order)] : [];
}

const REVIEW_FIRST_SKIP = 'review-first retry: held review still CRITICAL';

/** Every step after the review-first stop, listed `skipped`. */
function skippedAfterReviewFirst(order) {
  return order
    .slice(order.indexOf(stepReviewFirst) + 1)
    .filter((step) => step !== stepReview)
    .map((step) => skipped(handoffStepName(step), REVIEW_FIRST_SKIP));
}

/** `--report-all` never retries review-first. */
export function reviewFirstFor(prior, reportAll) {
  return !reportAll && isReviewFirstRetry(prior);
}

/**
 * The previous run stopped on a CRITICAL after its preflight passed at its
 * head: this run settles the review before paying for any check again.
 */
function isReviewFirstRetry({ state, envelope }) {
  return (
    envelope?.cause === 'review-critical' &&
    Boolean(envelope.headSha) &&
    state.preflightHead === envelope.headSha
  );
}
