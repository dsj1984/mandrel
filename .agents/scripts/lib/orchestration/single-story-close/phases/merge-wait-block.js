/**
 * The merge wait's non-landed terminals: red-check handling, friction, and —
 * for an operator-recovery class only — the `agent::blocked` flip; all
 * best-effort.
 */

import { tempRootFrom } from '../../../config/temp-paths.js';
import { newestBlockEvent, readBlocked } from '../../block-claim.js';
import { recoveryOf } from '../../block-class-recovery.js';
import { writeCiDigest } from '../../ci-rerun-guard.js';
import {
  MERGE_QUEUE_REST_BLOCK_CLASS,
  MERGE_QUEUE_REST_REMEDY,
} from '../../merge-queue.js';
import {
  postStructuredComment,
  STATE_LABELS,
  transitionTicketState,
} from '../../ticketing.js';
import {
  formatFlipFailedFriction,
  formatUnlandedFriction,
} from './merge-wait-render.js';

/**
 * Best-effort; the id becomes the envelope's `frictionCommentId`.
 *
 * @returns {Promise<string|null>}
 */
async function postFriction({ provider, storyId, body, progress }) {
  try {
    const posted = await postStructuredComment(
      provider,
      storyId,
      'friction',
      body,
    );
    const id = posted?.id ?? posted?.commentId ?? null;
    return id == null ? null : String(id);
  } catch (err) {
    progress?.(
      'CONFIRM',
      `⚠️ Failed to post friction comment: ${err?.message ?? err}`,
    );
    return null;
  }
}

/**
 * The merge landed and only the `agent::done` write failed: a resumable
 * `pending` whose next command is the idempotent confirm, labels untouched.
 * Best-effort throughout.
 */
export async function pendOnFlipFailed({
  storyId,
  prNumber,
  prUrl,
  reason,
  elapsedSeconds,
  provider,
  progress,
  prProbe,
}) {
  const frictionCommentId = await postFriction({
    provider,
    storyId,
    body: formatFlipFailedFriction({
      storyId,
      prNumber,
      prUrl,
      reason,
      elapsedSeconds,
    }),
    progress,
  });

  progress?.(
    'CONFIRM',
    `⏸  Story #${storyId} merge landed, label flip failed — labels unchanged; re-run the confirm.`,
  );

  return {
    confirmed: false,
    terminal: 'pending',
    mergedFlipFailed: true,
    reason,
    frictionCommentId,
    elapsedSeconds,
    // The merge is confirmed even if the probe was read before it landed.
    prProbe: { ...(prProbe ?? {}), state: 'MERGED' },
  };
}

/**
 * The first-red handling: disarm, then write the CI digest that
 * `file-ci-gap.js` and the no-rerun guard read. Never throws — the block
 * stands regardless.
 */
export async function recordRed(ctx, probe, failures, run = null) {
  const {
    storyId,
    prNumber,
    cwd,
    config,
    progress,
    disarmAutoMergeFn,
    recordRequiredRedFn,
  } = ctx;
  const gh = ctx.waitGh;
  try {
    const record = await recordRequiredRedFn({
      storyId,
      prNumber,
      prRef: String(prNumber),
      failures,
      tempRoot: tempRootFrom(config),
      cwd,
      headSha: probe?.headSha ?? null,
      disarmFn: () => disarmAutoMergeFn({ prNumber, gh, progress }),
      ...pinnedRun(run),
    });
    if (record.digestPaths) {
      progress?.(
        'CONFIRM',
        `🧾 CI failure digest → ${record.digestPaths.jsonPath}`,
      );
    }
    return record;
  } catch (err) {
    const detail = String(err?.message ?? err);
    progress?.(
      'CONFIRM',
      `⚠️ Red-check handling failed (continuing to block): ${detail}`,
    );
    return {
      headSha: probe?.headSha ?? null,
      disarm: { disarmed: false, alreadyUnarmed: false, detail },
      digestPaths: null,
      digestError: detail,
    };
  }
}

/** A queue run is not on the PR head, so the digest is pinned to it. */
function pinnedRun(run) {
  if (!run) return {};
  const checkRunFn = () => ({ runId: String(run.id), url: run.url });
  return {
    writeDigestFn: (args) =>
      writeCiDigest({ ...args, checkRunFn, queueRun: run }),
  };
}

function closeBlock(reason, phase, prUrl) {
  return { block: { reason, phase, prUrl } };
}

/** An unreadable origin is never claimed. */
async function readOrNull(read) {
  try {
    return (await read()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Only an operator-class block is the HITL pause; best-effort.
 *
 * @returns {Promise<number|null>} the label event this flip caused, or `null`
 *   when it flipped nothing or cannot prove the block is its own.
 */
async function blockIfOperatorOwned({
  provider,
  storyId,
  blockClass,
  prUrl,
  progress,
  wasBlocked,
}) {
  if (recoveryOf(blockClass) === 'agent') {
    progress?.(
      'CONFIRM',
      `🔧 Story #${storyId} stays agent::closing (${blockClass}, recovery: agent).`,
    );
    return null;
  }
  try {
    await transitionTicketState(
      provider,
      storyId,
      STATE_LABELS.BLOCKED,
      closeBlock(blockClass, 'merge-wait', prUrl),
    );
    progress?.(
      'CONFIRM',
      `🛑 Story #${storyId} → agent::blocked (${blockClass}).`,
    );
    return wasBlocked === false
      ? await readOrNull(() => newestBlockEvent(provider, storyId))
      : null;
  } catch (err) {
    progress?.(
      'CONFIRM',
      `⚠️ Failed to flip Story #${storyId} to agent::blocked: ${err?.message ?? err}`,
    );
    return null;
  }
}

/** Classify, post friction, block — all best-effort. */
export async function blockOnUnlanded({
  storyId,
  prNumber,
  prUrl,
  armResult,
  prProbe,
  budget,
  provider,
  progress,
  classifyMergeBlockFn,
  blockClassOverride,
  reasonOverride,
  redRecord,
  frictionBody,
}) {
  // A verdict decided at detection stands as-is, never re-derived; the
  // classifier runs only for arm-failure and budget exhaustion.
  const { blockClass, reason } = blockClassOverride
    ? {
        blockClass: blockClassOverride,
        reason: reasonOverride ?? blockClassOverride,
      }
    : classifyMergeBlockFn({
        armResult,
        prProbe,
        budget,
      });
  const elapsedSeconds = budget?.elapsedSeconds ?? 0;

  // Asked before the writes below, which would hide whose block it was.
  const wasBlocked =
    recoveryOf(blockClass) === 'operator'
      ? await readOrNull(() => readBlocked(provider, storyId))
      : null;
  const frictionCommentId = await postFriction({
    provider,
    storyId,
    body:
      frictionBody ??
      formatUnlandedFriction({
        storyId,
        prNumber,
        prUrl,
        blockClass,
        reason,
        elapsedSeconds,
        redRecord,
      }),
    progress,
  });

  const blockEventId = await blockIfOperatorOwned({
    provider,
    storyId,
    blockClass,
    prUrl,
    progress,
    wasBlocked,
  });

  return {
    confirmed: false,
    terminal: 'blocked',
    blockClass,
    reason,
    frictionCommentId,
    blockEventId,
    elapsedSeconds,
    ...(redRecord ? { redRecord } : {}),
    // The envelope's `pr.state` / `pr.checksStatus` come from here.
    prProbe,
  };
}

export function blockNeverArmed({
  storyId,
  prNumber,
  prUrl,
  autoMergeReason,
  provider,
  progress,
  classifyMergeBlockFn,
}) {
  progress?.(
    'CONFIRM',
    `⚠️ Auto-merge not enabled (${autoMergeReason ?? 'unknown'}) — cannot wait for a merge that was never armed.`,
  );
  return blockOnUnlanded({
    storyId,
    prNumber,
    prUrl,
    armResult: { armed: false, reason: autoMergeReason },
    budget: { elapsedSeconds: 0 },
    provider,
    progress,
    classifyMergeBlockFn,
    ...neverArmedOverride(autoMergeReason),
  });
}

/** An arm refusal that names its own class rather than a generic `arm-failure`. */
function neverArmedOverride(autoMergeReason) {
  if (autoMergeReason === MERGE_QUEUE_REST_BLOCK_CLASS) {
    return {
      blockClassOverride: MERGE_QUEUE_REST_BLOCK_CLASS,
      reasonOverride: MERGE_QUEUE_REST_REMEDY,
    };
  }
  return {};
}
