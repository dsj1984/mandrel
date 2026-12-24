/**
 * phases/review-outcome.js — renders the review outcome, always stating the
 * degraded gates (`none` when all ran) so "never ran" cannot read as
 * "found nothing"; a review that ran with less context says so apart. It never
 * claims another gate covered the surface; this module cannot see that.
 */

import {
  reviewGapLines,
  splitDegradations,
  summarizeDegradations,
} from '../../review-providers/degraded-gates.js';

/**
 * @param {{ severity: { critical: number, high: number, medium: number, suggestion: number }, degradations?: unknown }} args
 */
export function buildOutcomeTally({ severity, degradations }) {
  const { notRun, lessContext } = splitDegradations(degradations);
  const less =
    lessContext.length > 0
      ? ` · reviewed with less context: ${summarizeDegradations(lessContext)}`
      : '';
  return (
    `critical:${severity.critical} · high:${severity.high} · ` +
    `medium:${severity.medium} · suggestion:${severity.suggestion} · ` +
    `degraded gates: ${summarizeDegradations(notRun)}${less}`
  );
}

/**
 * @param {{
 *   severity: { critical: number, high: number, medium: number, suggestion: number },
 *   degradations?: unknown,
 *   prNumber: number,
 *   posted: boolean,
 * }} args
 */
export function formatReviewOutcomeLines({
  severity,
  degradations,
  prNumber,
  posted,
}) {
  const tally = buildOutcomeTally({ severity, degradations });
  return [
    `Findings — ${tally}. Posted to PR #${prNumber}: ${posted}.`,
    ...reviewGapLines(degradations),
  ];
}
