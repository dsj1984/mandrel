/**
 * The review-cap rule. A CRITICAL round is a recorded run holding a surviving
 * CRITICAL its installed checker cannot verify: a checker-backed family with
 * every location in a file the checker reads is the worker's to fix and
 * never spends the operator's cap. With no checker installed every class
 * counts. Three triggers block, from `cap = effectiveCap(maxRounds)`: one
 * CRITICAL surviving `cap` runs, `2 × cap` stalled rounds (an earlier open
 * CRITICAL still evidenced), or `4 × cap` CRITICAL rounds of any kind.
 */

import { getAcceptanceEval } from '../../config/acceptance-eval.js';
import { COMMENT_CITATIONS_CHECKER } from '../../config/comment-citation-install.js';
import { effectiveCap } from '../acceptance-eval-decision.js';
import { earlierCriticals } from '../review-history.js';
import { inCitationScope } from '../review-owned-rules.js';
import {
  canonicalClass,
  checkerBackedFamilies,
  isRegisteredFamily,
} from '../review-providers/finding-families.js';
import { measureSurvival } from '../review-survival.js';
import { blocked, fixRequired } from './shared.js';

const CHECKER_COMMAND = 'node .agents/scripts/check-comment-citations.js';

/** Raised `critical` and survived grounding and verification. */
const surviving = (f) =>
  f?.severity === 'critical' && !f.unverified && !f.ungrounded;

/** A checker-backed family, every location in a file the checker reads. */
function verifiable(families, f) {
  return families.has(canonicalClass(f?.class)) && inCitationScope(f);
}

const backedBy = (families) => (f) => verifiable(families, f);

/** The checker ran at that head (pass or fail); an error verifies nothing. */
const checkerRan = (record) => {
  const status = record?.checkerRuns?.[COMMENT_CITATIONS_CHECKER];
  return status === 'pass' || status === 'fail';
};

const verifiedBy = (record, families) =>
  checkerRan(record) ? families : new Set();

/** A run's surviving, non-overridden CRITICALs its checker does not own. */
const countedIn = (families, cleared) => (run) => {
  const backed = backedBy(verifiedBy(run, families));
  const counts = (f) => surviving(f) && !cleared.has(f.id) && !backed(f);
  return Array.isArray(run?.findings) ? run.findings.filter(counts) : [];
};

/** Runs holding a surviving, non-overridden CRITICAL its checker does not own. */
function criticalRounds(history, families) {
  const counted = countedIn(families, new Set(history.overridden));
  return history.runs.filter((run) => counted(run).length > 0).length;
}

/** The open CRITICAL that has survived the most counted runs, and the stalled runs. */
function persistence(history, families) {
  const open = earlierCriticals(history).filter((e) => e.status === 'open');
  const top = measureSurvival(
    history,
    countedIn(families, new Set(history.overridden)),
    new Set(open.map((e) => e.id)),
  );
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
    `held review CRITICAL "${title ?? 'untitled'}" survived ${rr.persistent} rounds (cap ${rr.cap}, delivery.acceptanceEval.maxRounds) — open CRITICALs:`,
  ceiling: (rr) =>
    `held review made no progress in ${rr.stalled} rounds: an earlier CRITICAL was still there each time (ceiling ${rr.ceiling} = 2 × delivery.acceptanceEval.maxRounds) — open CRITICALs:`,
  hardStop: (rr) =>
    `held review still CRITICAL after ${rr.round} rounds (hard stop ${rr.hardStop} = 4 × delivery.acceptanceEval.maxRounds) — open CRITICALs:`,
};

/** One line per open CRITICAL, a registered family listed once. */
function openCriticalLines(history) {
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

/**
 * Where the Story's shared review history stands against the cap — the one
 * measurement the handoff and close both stop on. `headline` names the limit
 * that fired, and is `undefined` below the cap.
 *
 * @returns {{ rr: object, headline: string|undefined }}
 */
export function measureReviewCap(history, config) {
  const families = checkerBackedFamilies(config);
  const round = Math.max(1, criticalRounds(history, families));
  const cap = effectiveCap(getAcceptanceEval(config).maxRounds);
  const top = persistence(history, families);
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
 * The checker ran at the reviewed head and every surviving CRITICAL is one
 * it verifies; a checker that errored there verifies nothing.
 */
function onlyCheckerBacked(deposit, families) {
  const criticals = (deposit?.findings ?? []).filter(surviving);
  const backed = backedBy(verifiedBy(deposit, families));
  return criticals.length > 0 && criticals.every(backed);
}

/**
 * The CRITICAL halt: `fix-required` listing the open CRITICALs, `blocked`
 * (`review-cap`) once a cap trigger fires — unless every surviving CRITICAL
 * is checker-backed, which never blocks.
 *
 * @param {{ evidencePath: string|null }} evidence
 */
export function criticalStop(ctx, deposit, evidence) {
  const history = ctx.readReviewHistory(ctx.storyId, { config: ctx.config });
  const families = checkerBackedFamilies(ctx.config);
  const { rr, headline } = measureReviewCap(history, ctx.config);
  ctx.reviewRound = rr;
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
    fix,
  );
}
