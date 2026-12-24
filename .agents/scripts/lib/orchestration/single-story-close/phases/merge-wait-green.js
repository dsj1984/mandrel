/**
 * The merge wait's no-rerun rule (`rules/ci-remediation.md` § Verifier): a
 * head whose recorded red turned green is landed only when the head moved, or
 * when an allowance admits that one green. The same rule on both transports.
 */

import { tempRootFrom } from '../../../config/temp-paths.js';
import {
  ciDigestPaths,
  classifyGreenVerdict,
  formatRerunViolation,
} from '../../ci-rerun-guard.js';
import { CI_RERUN_REFUSED_CLASS, gateStatusOf } from '../../merge-poll.js';
import { QUEUE_EJECTED_BLOCK_CLASS } from '../../merge-queue.js';
import { NEXT_COMMANDS } from '../../story-deliver-terminal.js';

const ADMITTING_VERDICTS = Object.freeze([
  'clean',
  'fix-at-source',
  'rerun-permitted',
]);

function digestScope(ctx) {
  const tempRoot = tempRootFrom(ctx.config);
  return { storyId: ctx.storyId, tempRoot, cwd: ctx.cwd };
}

/**
 * @returns {{ digest: object|null, verdict: string, reason: string, admitted: boolean }}
 *   `admitted`: the head may be re-armed or merged.
 */
export function readGreenVerdict(ctx, probe) {
  const digest = ctx.readCiDigestFn(digestScope(ctx));
  const guard = classifyGreenVerdict({ digest, headSha: probe.headSha });
  const admitted = ADMITTING_VERDICTS.includes(guard.verdict);
  return { ...guard, digest, admitted };
}

/** Merge states under which GraphQL may hide a required check yet to report. */
const UNSETTLED_MERGE_STATES = new Set(['BLOCKED', 'UNKNOWN']);

/**
 * An admitted re-run is spent at once. A fix keeps its record until nothing
 * required can still go red on the new head.
 */
function isResolved(verdict, probe) {
  if (verdict === 'rerun-permitted') return true;
  return (
    probe.requiredSetComplete === true ||
    !UNSETTLED_MERGE_STATES.has(probe.mergeStateStatus)
  );
}

function retireResolved(ctx, probe, { verdict, reason }) {
  if (!isResolved(verdict, probe)) return;
  ctx.retireCiDigestFn(digestScope(ctx));
  ctx.progress?.(
    'CONFIRM',
    `🧾 PR #${ctx.prNumber} is green (${reason}) — CI digest retired.`,
  );
}

/**
 * A queue ejection's digest names a queue run, not a check of this head, so
 * its green is no re-run. Back in the queue, GitHub decides again.
 */
function ejectionStands(ctx, probe, { queueRun }) {
  if (probe.inMergeQueue === true) return null;
  const { jsonPath } = ciDigestPaths(digestScope(ctx));
  return {
    blockClassOverride: QUEUE_EJECTED_BLOCK_CLASS,
    reasonOverride: `merge queue run ${queueRun.url ?? queueRun.id} concluded ${queueRun.conclusion}, and the head has not moved since`,
    redRecord: { digestPaths: { jsonPath }, queueRun },
  };
}

/** Only a hand re-arm, or a disarm that failed at the red, leaves it armed. */
async function disarmIfArmed(ctx, probe) {
  if (probe.autoMergeArmed !== true && probe.inMergeQueue !== true) return null;
  return ctx.disarmAutoMergeFn({
    prNumber: ctx.prNumber,
    gh: ctx.waitGh,
    progress: ctx.progress,
  });
}

async function refuseRerun(ctx, probe, { digest, reason }) {
  ctx.progress?.(
    'CONFIRM',
    `🛑 PR #${ctx.prNumber}: forbidden CI re-run — ${reason}.`,
  );
  return {
    blockClassOverride: CI_RERUN_REFUSED_CLASS,
    reasonOverride: `required check \`${digest.failingCheck}\` went red and its green is not admitted: ${reason}`,
    frictionBody: formatRerunViolation({
      digest,
      headSha: probe.headSha ?? null,
      prNumber: ctx.prNumber,
      storyId: ctx.storyId,
      reason,
      resumeCommand: NEXT_COMMANDS.resumeLand(ctx.storyId),
      disarm: await disarmIfArmed(ctx, probe),
    }),
  };
}

/**
 * Judge an open PR whose gate is green: retire the digest an admitted head
 * resolved, or refuse the head. A PR close did not arm is never refused.
 *
 * @returns {Promise<object|null>} the block's fields, or `null` to go on.
 */
export async function judgeGreen(ctx, probe) {
  if (probe.state !== 'OPEN' || gateStatusOf(probe) !== 'success') return null;
  const guard = readGreenVerdict(ctx, probe);
  if (!guard.digest) return null;
  if (guard.admitted) {
    retireResolved(ctx, probe, guard);
    return null;
  }
  if (ctx.closeArmed !== true) return null;
  return guard.digest.queueRun
    ? ejectionStands(ctx, probe, guard.digest)
    : refuseRerun(ctx, probe, guard);
}
