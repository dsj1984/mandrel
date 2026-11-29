/** The review stage: the held review, started early and awaited last. */

import { getAcceptanceEval } from '../../config/acceptance-eval.js';
import { effectiveCap } from '../acceptance-eval-decision.js';
import { earlierCriticals } from '../review-history.js';
import {
  blocked,
  creditSkip,
  fixRequired,
  HANDOFF_STATUS,
  ran,
} from './shared.js';

/**
 * @param {object} ctx
 * @param {object} deposit
 * @param {string|null} depositPath
 * @param {StepResult} settled
 * @returns {StepResult}
 */
function reviewVerdict(ctx, deposit, depositPath, settled) {
  if (deposit?.halted) return haltedReview(ctx, deposit, depositPath);
  return settled;
}

/**
 * No code change resolves a missing verdict, so that halt is blocked; a
 * CRITICAL is the worker's to fix until its round reaches the cap.
 */
function haltedReview(ctx, deposit, depositPath) {
  const evidence = { evidencePath: depositPath };
  if (deposit.haltCause === 'no-verdict') {
    return blocked(
      'review',
      'review-no-verdict',
      deposit.blockerReason,
      evidence,
    );
  }
  return criticalStop(ctx, evidence);
}

/** The CRITICAL halt, `blocked` once its round reaches the cap. */
function criticalStop(ctx, evidence) {
  const history = ctx.readReviewHistory(ctx.storyId, { config: ctx.config });
  const round = Math.max(1, criticalRounds(history));
  const cap = effectiveCap(getAcceptanceEval(ctx.config).maxRounds);
  ctx.reviewRound = { round, cap };
  if (round >= cap) {
    return blocked(
      'review',
      'review-cap',
      capDetail(history, round, cap),
      evidence,
    );
  }
  return fixRequired(
    'review',
    'held review found a CRITICAL — fix, commit, re-run the handoff',
    { ...evidence, cause: 'review-critical' },
  );
}

/** Runs holding a CRITICAL that survived grounding, verification and override. */
function criticalRounds({ runs, overridden }) {
  const cleared = new Set(overridden);
  const surviving = (f) =>
    f?.severity === 'critical' &&
    !f.unverified &&
    !f.ungrounded &&
    !cleared.has(f.id);
  return runs.filter(
    (run) => Array.isArray(run?.findings) && run.findings.some(surviving),
  ).length;
}

/** The cap stop's friction text, naming each open CRITICAL. */
function capDetail(history, round, cap) {
  const titles = earlierCriticals(history)
    .filter((e) => e.status === 'open')
    .map((e) => `- ${e.finding.title ?? e.id}`);
  return [
    `held review still CRITICAL at round ${round} of ${cap} (delivery.acceptanceEval.maxRounds) — open CRITICALs:`,
    ...(titles.length > 0
      ? titles
      : ['- (none recorded in the review history)']),
  ].join('\n');
}

/** @param {object} ctx @returns {Promise<StepResult>} */
async function computeHeldReview(ctx) {
  const name = 'review';
  const held = ctx.probeReview({
    cwd: ctx.cwd,
    storyId: ctx.storyId,
    sha: ctx.head,
    baseBranch: ctx.baseBranch,
    gitSpawnFn: ctx.git,
    config: ctx.config,
  });
  if (held?.deposit) {
    ctx.review = held.deposit.severity ?? null;
    return reviewVerdict(
      ctx,
      held.deposit,
      ctx.reviewPath,
      creditSkip(name, 'held review already matches this diff'),
    );
  }
  let outcome;
  try {
    outcome = await ctx.computeReview({
      storyId: ctx.storyId,
      cwd: ctx.cwd,
      config: ctx.config,
    });
  } catch (err) {
    return {
      name,
      outcome: 'error',
      detail: `review provider threw (${err?.message ?? err}); close computes the review itself`,
    };
  }
  if (!outcome?.written) {
    return {
      name,
      outcome: 'error',
      detail: `no held review written: ${outcome?.reason ?? 'unknown'}; close computes the review itself`,
    };
  }
  ctx.review = outcome.deposit?.severity ?? null;
  return reviewVerdict(
    ctx,
    outcome.deposit,
    outcome.path ?? null,
    ran(name, 'held review computed and deposited', {
      evidencePath: outcome.path ?? null,
    }),
  );
}

/** Pinned to the head it resolves now; never rejects. */
function startReview(ctx) {
  const startedAt = ctx.now();
  ctx.reviewPending = computeHeldReview(ctx.reviewer)
    .catch((err) => ({
      name: 'review',
      outcome: 'error',
      detail: `held review failed (${err?.message ?? err}); close computes the review itself`,
    }))
    .then((result) => {
      ctx.reviewMs = ctx.now() - startedAt;
      ctx.reviewSettled = result;
      return result;
    });
  return ctx.reviewPending;
}

export function stepReview(ctx) {
  return ctx.reviewPending;
}

/** Start the held review once per run, never under `--report-all`. */
export function ensureReview(ctx) {
  if (!ctx.reviewPending && !ctx.reportAll) startReview(ctx);
}

/** A review-first retry starts the held review at the base merge. */
export function reviewAtMerge(ctx) {
  if (ctx.reviewFirst) ensureReview(ctx);
}

/** The envelope's `reviewRound`, present only once a CRITICAL settled. */
export function reviewRoundEnvelope(ctx) {
  return ctx.reviewRound ? { reviewRound: ctx.reviewRound } : {};
}

/** A worker cannot fix a blocked review, so it outranks a fixable stop. */
export function outrankingStop(stop, review) {
  const outranks =
    review?.stop === HANDOFF_STATUS.BLOCKED && stop?.stop !== review.stop;
  return outranks ? review : stop;
}

/** Append the settled review unless a step already recorded it. */
export function appendReview(steps, review) {
  if (review && !steps.some((s) => s.name === 'review')) steps.push(review);
}
