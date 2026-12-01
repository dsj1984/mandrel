import { emitReviewBlockedFriction } from '../../../observability/close-telemetry.js';
import { readReviewHistory } from '../../review-history.js';
import { NEXT_COMMANDS } from '../../story-deliver-terminal.js';
import { measureReviewCap } from '../../story-handoff/review-cap.js';
import { handleCriticalReviewBlock } from './review-block.js';
import { handleOverriddenReviewBlock } from './review-override.js';

const OVERRIDE_HINT =
  'If you have reviewed a finding and judged it wrong, re-run with ' +
  '`--override-review-block "<reason>"` rather than merging by hand.';

/**
 * The thrown message for a halt: the no-verdict blocker, the review cap, or a
 * CRITICAL the delivering agent fixes.
 *
 * @param {{ prUrl: string, criticalCount: number, noVerdictReason: string|null, capReason: string|null }} args
 * @returns {string}
 */
function haltMessage({ prUrl, criticalCount, noVerdictReason, capReason }) {
  if (noVerdictReason) {
    return (
      `[single-story-close] Story-scope review produced no verdict on PR ${prUrl}: ${noVerdictReason} ` +
      `Auto-merge was not enabled. ${OVERRIDE_HINT}`
    );
  }
  const head = `[single-story-close] Story-scope review reported ${criticalCount} critical blocker(s) on PR ${prUrl}. Auto-merge was not enabled. `;
  return capReason
    ? `${head}Story → agent::blocked: ${capReason} ${OVERRIDE_HINT}`
    : `${head}Labels unchanged — remediate the findings posted to the PR, commit, and re-run close. ${OVERRIDE_HINT}`;
}

/** @param {{ haltCause?: string, blockerReason?: string|null }} outcome */
function noVerdictReasonOf({ haltCause, blockerReason }) {
  if (haltCause !== 'no-verdict') return null;
  return blockerReason ?? 'no verdict';
}

/** The review-cap headline once the shared history reaches the cap, else null. */
function capReasonOf(ctx, deps) {
  const read = deps.readReviewHistory ?? readReviewHistory;
  const history = read(ctx.storyId, { config: deps.config });
  return measureReviewCap(history, deps.config).headline;
}

/** The operator block a halt needs, or `null` when the agent fixes it. */
function operatorBlockOf({ noVerdictReason, capReason }) {
  if (noVerdictReason) {
    return { blockClass: 'review-no-verdict', reason: noVerdictReason };
  }
  return capReason ? { blockClass: 'review-cap', reason: capReason } : null;
}

/** The halt as a thrown error, tagged for the close's terminal envelope. */
function haltError(storyId, halt, block) {
  const err = new Error(haltMessage(halt));
  err.closePhase = 'code-review';
  err.closeNextCommand = NEXT_COMMANDS.close(storyId);
  if (block) err.closeBlock = block;
  return err;
}

/** The operator's override: the Story proceeds with the halt recorded. */
function overrideHalt(ctx, deps, { prUrl, prNumber, reviewOutcome }, halt) {
  return handleOverriddenReviewBlock({
    provider: deps.provider,
    storyId: ctx.storyId,
    prUrl,
    prNumber,
    criticalCount: halt.criticalCount,
    criticalByProvider: reviewOutcome.criticalByProvider,
    reason: ctx.options.overrideReviewBlock,
    noVerdictReason: halt.noVerdictReason,
    findings: reviewOutcome.findings ?? [],
    config: deps.config,
  });
}

/**
 * An overridden Story proceeds. A CRITICAL below the review cap throws
 * `failed` at `code-review` with labels unchanged; no verdict, or a CRITICAL
 * at the cap, flips `agent::blocked` and throws tagged `closeBlock`.
 *
 * @param {object} ctx
 * @param {object} deps
 * @param {{ prUrl: string, prNumber: number|null, reviewOutcome: object }} pr
 * @returns {Promise<object>}
 */
export async function resolveReviewHalt(ctx, deps, pr) {
  const { storyId } = ctx;
  const { reviewOutcome } = pr;
  const halt = {
    prUrl: pr.prUrl,
    criticalCount: reviewOutcome.severity?.critical ?? 0,
    noVerdictReason: noVerdictReasonOf(reviewOutcome),
  };
  // Checked before the blocked transition: an overridden Story proceeds.
  if (ctx.options.overrideReviewBlock) {
    return await overrideHalt(ctx, deps, pr, halt);
  }
  await emitReviewBlockedFriction({
    storyId,
    prNumber: pr.prNumber,
    criticalCount: halt.criticalCount,
    criticalByProvider: reviewOutcome.criticalByProvider,
    config: deps.config,
  });
  halt.capReason = halt.noVerdictReason ? null : capReasonOf(ctx, deps);
  const block = operatorBlockOf(halt);
  if (block) {
    await handleCriticalReviewBlock({
      provider: deps.provider,
      storyId,
      ...halt,
    });
  }
  throw haltError(storyId, halt, block);
}
