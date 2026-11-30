/**
 * The review-cap rule. A CRITICAL round is a recorded run holding a surviving
 * CRITICAL outside the installed checker-backed families: a finding its own
 * checker verifies is the worker's to fix and never spends the operator's
 * cap. With no checker installed every class counts, as before.
 */

import { getAcceptanceEval } from '../../config/acceptance-eval.js';
import { effectiveCap } from '../acceptance-eval-decision.js';
import { earlierCriticals } from '../review-history.js';
import {
  canonicalClass,
  checkerBackedFamilies,
  isRegisteredFamily,
} from '../review-providers/finding-families.js';
import { blocked, fixRequired } from './shared.js';

const CHECKER_COMMAND = 'node .agents/scripts/check-comment-citations.js';

/** Raised `critical` and survived grounding and verification. */
const surviving = (f) =>
  f?.severity === 'critical' && !f.unverified && !f.ungrounded;

const backedBy = (families) => (f) => families.has(canonicalClass(f?.class));

/** Runs holding a surviving, non-overridden CRITICAL its checker does not own. */
export function criticalRounds({ runs, overridden }, families = new Set()) {
  const cleared = new Set(overridden);
  const counts = (f) =>
    surviving(f) && !cleared.has(f.id) && !backedBy(families)(f);
  return runs.filter(
    (run) => Array.isArray(run?.findings) && run.findings.some(counts),
  ).length;
}

/** One line per open CRITICAL, a registered family listed once. */
export function openCriticalLines(history) {
  const seen = new Set();
  const lines = [];
  for (const e of earlierCriticals(history)) {
    if (e.status !== 'open') continue;
    const cls = canonicalClass(e.finding.class);
    const key = isRegisteredFamily(cls) ? cls : e.id;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${e.finding.title ?? e.id}`);
  }
  return lines;
}

const openList = (history) => {
  const lines = openCriticalLines(history);
  return lines.length > 0 ? lines : ['- (none recorded in the review history)'];
};

/** Every surviving CRITICAL in the deposit belongs to an installed checker. */
function onlyCheckerBacked(deposit, families) {
  const criticals = (deposit?.findings ?? []).filter(surviving);
  return criticals.length > 0 && criticals.every(backedBy(families));
}

/**
 * The CRITICAL halt: `fix-required` listing the open CRITICALs, `blocked`
 * (`review-cap`) once the round reaches the cap — unless every surviving
 * CRITICAL is checker-backed, which never blocks.
 *
 * @param {object} ctx
 * @param {object} deposit
 * @param {{ evidencePath: string|null }} evidence
 */
export function criticalStop(ctx, deposit, evidence) {
  const history = ctx.readReviewHistory(ctx.storyId, { config: ctx.config });
  const families = checkerBackedFamilies(ctx.config);
  const round = Math.max(1, criticalRounds(history, families));
  const cap = effectiveCap(getAcceptanceEval(ctx.config).maxRounds);
  ctx.reviewRound = { round, cap };
  const fix = { ...evidence, cause: 'review-critical' };
  if (onlyCheckerBacked(deposit, families)) {
    return fixRequired(
      'review',
      [
        `held review found only checker-backed CRITICALs — run \`${CHECKER_COMMAND}\`, fix, commit, re-run the handoff (they never count toward delivery.acceptanceEval.maxRounds):`,
        ...openList(history),
      ].join('\n'),
      fix,
    );
  }
  if (round >= cap) {
    return blocked(
      'review',
      'review-cap',
      [
        `held review still CRITICAL at round ${round} of ${cap} (delivery.acceptanceEval.maxRounds) — open CRITICALs:`,
        ...openList(history),
      ].join('\n'),
      evidence,
    );
  }
  return fixRequired(
    'review',
    [
      'held review found a CRITICAL — fix, commit, re-run the handoff. Open CRITICALs:',
      ...openList(history),
    ].join('\n'),
    fix,
  );
}
