/**
 * `delivery.codeReview.maxRounds`: the held review's round cap, one below
 * which counts as one so the redraft loop always ends.
 */

export const REVIEW_MAX_ROUNDS_DEFAULT = 2;

/** @returns {number} an integer of at least 1. */
export function getReviewCap(config) {
  const value = config?.delivery?.codeReview?.maxRounds;
  const rounds =
    Number.isInteger(value) && value >= 0 ? value : REVIEW_MAX_ROUNDS_DEFAULT;
  return Math.max(1, rounds);
}
