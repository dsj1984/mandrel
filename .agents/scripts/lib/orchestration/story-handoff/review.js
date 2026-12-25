/** The review stage: the held review, started beside other stages and awaited last. */

import { getEarlyReview } from '../../config/handoff.js';
import { acceptanceSummary } from '../review-providers/findings-renderer.js';
import { criticalStop } from './review-cap.js';
import { blocked, creditSkip, HANDOFF_STATUS, ran } from './shared.js';

/**
 * @param {StepResult} settled
 * @returns {StepResult}
 */
function reviewVerdict(ctx, deposit, depositPath, settled) {
  ctx.acceptance = deposit?.acceptance ?? null;
  if (deposit?.halted && !ctx.reviewOverridden) {
    return haltedReview(ctx, deposit, depositPath);
  }
  return ctx.acceptance ? withAcceptance(settled, ctx.acceptance) : settled;
}

const withAcceptance = (settled, tally) => ({
  ...settled,
  detail: `${settled.detail}; acceptance: ${acceptanceSummary(tally)}`,
});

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

function probe(ctx) {
  return ctx.probeReview({
    cwd: ctx.cwd,
    storyId: ctx.storyId,
    sha: ctx.head,
    baseBranch: ctx.baseBranch,
    gitSpawnFn: ctx.git,
    config: ctx.config,
    acceptanceItems: ctx.contract?.acceptance,
  });
}

async function computeHeldReview(ctx, held = probe(ctx)) {
  const name = 'review';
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
      contract: ctx.contract,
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
function startReview(ctx, held) {
  const startedAt = ctx.now();
  ctx.reviewPending = computeHeldReview(ctx.reviewer, held)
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

export function ensureReview(ctx) {
  if (!ctx.reviewPending && !ctx.reportAll) startReview(ctx);
}

/**
 * The probe when it sized the diff (any size, chunked or not) and no earlier
 * review went stale on it.
 */
function earlyProbe(ctx) {
  const held = probe(ctx.reviewer);
  return typeof held?.diffChars === 'number' && !held.stale ? held : null;
}

/**
 * Under `delivery.handoff.earlyReview`, once the fast lane is clean, an
 * eligible review starts beside the rest of preflight.
 */
export function startEarlyReview(ctx) {
  if (ctx.reviewPending || ctx.reportAll || !getEarlyReview(ctx.config)) return;
  const held = earlyProbe(ctx);
  if (!held) return;
  ctx.reviewEarly = true;
  startReview(ctx, held);
}

/** After a run that ended on a CRITICAL the review runs beside preflight. */
export function startRetryReview(ctx) {
  if (!ctx.reviewRetry || ctx.reviewPending) return;
  ctx.reviewEarly = true;
  startReview(ctx);
}

/**
 * Aborts once the pending review halts, to stop the child of the stage it runs
 * beside. The halt itself is then `ctx.reviewSettled`.
 *
 * @returns {AbortSignal}
 */
export function haltSignal(ctx) {
  const abort = new AbortController();
  ctx.reviewPending?.then((result) => {
    if (result.stop) abort.abort();
  });
  return abort.signal;
}

/** The envelope's `reviewRound`, present only once a CRITICAL settled. */
export function reviewRoundEnvelope(ctx) {
  return ctx.reviewRound ? { reviewRound: ctx.reviewRound } : {};
}

/** A worker cannot fix a blocked review, so it outranks a fixable stop. */
function outrankingStop(stop, review) {
  const outranks =
    review?.stop === HANDOFF_STATUS.BLOCKED && stop?.stop !== review.stop;
  return outranks ? review : stop;
}

/**
 * A review CRITICAL beside another fixable stop leads it: the round it spent
 * is one the worker sees, and one fix commit can cover both.
 */
function leadingStop(stop, review) {
  const leads =
    review?.cause === 'review-critical' &&
    stop?.stop === HANDOFF_STATUS.FIX_REQUIRED &&
    stop.name !== 'review';
  if (!leads) return stop;
  const detail = `${review.detail}\nalso: ${stop.name}: ${stop.detail}`;
  return { ...review, detail };
}

/**
 * The run's stop once the awaited review settled; the review joins `steps`
 * once, as the led stop when it leads.
 */
export function settleWithReview(steps, stop, review) {
  const settled = leadingStop(outrankingStop(stop, review), review);
  appendReview(steps, settled?.name === 'review' ? settled : review);
  return settled;
}

function appendReview(steps, review) {
  if (review && !steps.some((s) => s.name === 'review')) steps.push(review);
}
