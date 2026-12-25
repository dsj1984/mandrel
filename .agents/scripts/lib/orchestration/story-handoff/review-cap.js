/**
 * The review-cap rule. A CRITICAL round is a recorded run holding a surviving
 * CRITICAL that no operator overrode and that is not on a withdrawn acceptance
 * item. Three triggers block, from
 * `cap = getReviewCap(config)`: one CRITICAL surviving `cap` runs, `2 × cap`
 * stalled rounds (an earlier open CRITICAL still evidenced), or `4 × cap`
 * CRITICAL rounds of any kind.
 */

import { getReviewCap } from '../../config/review-rounds.js';
import { earlierCriticals } from '../review-history.js';
import { measureSurvival } from '../review-survival.js';
import { blocked, fixRequired } from './shared.js';

/** Raised `critical` and survived grounding and verification. */
const surviving = (f) =>
  f?.severity === 'critical' && !f.unverified && !f.ungrounded;

/** The ids that count towards no limit: overridden, or on a withdrawn item. */
const clearedIds = (history) =>
  new Set([
    ...history.overridden,
    ...earlierCriticals(history)
      .filter((e) => e.status === 'withdrawn')
      .map((e) => e.id),
  ]);

/** A run's surviving CRITICALs that were not cleared since. */
const countedIn = (history) => {
  const cleared = clearedIds(history);
  const counts = (f) => surviving(f) && !cleared.has(f.id);
  return (run) =>
    Array.isArray(run?.findings) ? run.findings.filter(counts) : [];
};

/** The open CRITICAL that has survived the most counted runs, and the stalled runs. */
function persistence(history, counted) {
  const open = earlierCriticals(history).filter((e) => e.status === 'open');
  const top = measureSurvival(history, counted, new Set(open.map((e) => e.id)));
  const finding = open.find((e) => e.id === top.id)?.finding;
  return {
    count: Math.max(1, top.count),
    title: finding?.title,
    stalled: top.stalled,
  };
}

/** Which cap fired, the first that reached its bound. */
const capTrigger = (rr) =>
  (rr.persistent >= rr.cap && 'persistent') ||
  (rr.stalled >= rr.ceiling && 'ceiling') ||
  (rr.round >= rr.hardStop && 'hardStop');

const CAP_HEADLINES = {
  persistent: (rr, title) =>
    `held review CRITICAL "${title ?? 'untitled'}" survived ${rr.persistent} rounds (cap ${rr.cap}, delivery.codeReview.maxRounds) — open CRITICALs:`,
  ceiling: (rr) =>
    `held review made no progress in ${rr.stalled} rounds: an earlier CRITICAL was still there each time (ceiling ${rr.ceiling} = 2 × delivery.codeReview.maxRounds) — open CRITICALs:`,
  hardStop: (rr) =>
    `held review still CRITICAL after ${rr.round} rounds (hard stop ${rr.hardStop} = 4 × delivery.codeReview.maxRounds) — open CRITICALs:`,
};

/** One line per open CRITICAL. */
function openList(history) {
  const lines = earlierCriticals(history)
    .filter((e) => e.status === 'open')
    .map((e) => `- ${e.finding.title ?? e.id}`);
  return lines.length > 0 ? lines : ['- (none recorded in the review history)'];
}

/**
 * Where the Story's shared review history stands against the cap — the one
 * measurement the handoff and close both stop on. `headline` names the limit
 * that fired, and is `undefined` below the cap.
 *
 * @returns {{ rr: object, headline: string|undefined }}
 */
export function measureReviewCap(history, config) {
  const counted = countedIn(history);
  const rounds = history.runs.filter((run) => counted(run).length > 0).length;
  const round = Math.max(1, rounds);
  const cap = getReviewCap(config);
  const top = persistence(history, counted);
  const rr = {
    round,
    cap,
    persistent: top.count,
    ceiling: 2 * cap,
    stalled: top.stalled,
    hardStop: 4 * cap,
  };
  return { rr, headline: CAP_HEADLINES[capTrigger(rr)]?.(rr, top.title) };
}

/**
 * The CRITICAL halt: `fix-required` listing the open CRITICALs, `blocked`
 * (`review-cap`) once a cap trigger fires.
 *
 * @param {{ evidencePath: string|null }} evidence
 */
export function criticalStop(ctx, evidence) {
  const history = ctx.readReviewHistory(ctx.storyId, { config: ctx.config });
  const { rr, headline } = measureReviewCap(history, ctx.config);
  ctx.reviewRound = rr;
  if (headline) {
    return blocked(
      'review',
      'review-cap',
      [headline, ...openList(history)].join('\n'),
      evidence,
    );
  }
  return fixRequired(
    'review',
    [
      'held review found a CRITICAL — fix, commit, re-run the handoff. Open CRITICALs:',
      ...openList(history),
    ].join('\n'),
    { ...evidence, cause: 'review-critical' },
  );
}
