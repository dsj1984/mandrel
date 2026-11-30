/**
 * The merge wait's blocking terminals: red-check handling, the
 * `merge.unlanded` / `merge.flip-failed` emits, friction, and the
 * `agent::blocked` flip — all best-effort.
 */

import { recoveryOf } from '../../block-class-recovery.js';
import { writeCiDigest } from '../../ci-rerun-guard.js';
import { MERGED_FLIP_FAILED_BLOCK_CLASS } from '../../lifecycle/emit-merge-flip-failed.js';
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

/** Emits `merge.flip-failed` (not `merge.unlanded`); best-effort throughout. */
export async function blockOnFlipFailed({
  storyId,
  prNumber,
  prUrl,
  reason,
  elapsedSeconds,
  provider,
  progress,
  emitMergeFlipFailedFn,
  prProbe,
}) {
  if (Number.isInteger(prNumber) && prNumber > 0) {
    try {
      emitMergeFlipFailedFn({
        scope: 'story',
        ticketId: storyId,
        prNumber,
        reason,
        elapsedSeconds,
      });
    } catch (err) {
      progress?.(
        'CONFIRM',
        `⚠️ merge.flip-failed emit failed (continuing): ${err?.message ?? err}`,
      );
    }
  }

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

  try {
    await transitionTicketState(
      provider,
      storyId,
      STATE_LABELS.BLOCKED,
      closeBlock(MERGED_FLIP_FAILED_BLOCK_CLASS, 'confirm-merge', prUrl),
    );
    progress?.(
      'CONFIRM',
      `🛑 Story #${storyId} → agent::blocked (${MERGED_FLIP_FAILED_BLOCK_CLASS}) — merge landed, label flip failed.`,
    );
  } catch (err) {
    progress?.(
      'CONFIRM',
      `⚠️ Failed to flip Story #${storyId} to agent::blocked: ${err?.message ?? err}`,
    );
  }

  return {
    confirmed: false,
    terminal: 'blocked',
    blockClass: MERGED_FLIP_FAILED_BLOCK_CLASS,
    reason,
    frictionCommentId,
    elapsedSeconds,
    // The merge is confirmed even if the probe was read before it landed.
    prProbe: { ...(prProbe ?? {}), state: 'MERGED' },
  };
}

/**
 * A `checks-failed` fail-fast or an advisory block gets the same first-red
 * handling as the watcher: disarm, then write the CI digest `file-ci-gap.js`
 * and the re-arm guard read. Never throws — the block stands regardless.
 *
 * @returns {Promise<object>} the `recordRequiredRed` outcome.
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
  const gh = ctx.injectedGh;
  try {
    const record = await recordRequiredRedFn({
      storyId,
      prNumber,
      prRef: String(prNumber),
      failures,
      tempRoot: config?.project?.paths?.tempRoot ?? 'temp',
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
  return { writeDigestFn: (args) => writeCiDigest({ ...args, checkRunFn }) };
}

function closeBlock(reason, phase, prUrl) {
  return { block: { reason, phase, prUrl } };
}

/** Only an operator-class block is the HITL pause; best-effort. */
async function blockIfOperatorOwned({
  provider,
  storyId,
  blockClass,
  prUrl,
  progress,
}) {
  if (recoveryOf(blockClass) === 'agent') {
    progress?.(
      'CONFIRM',
      `🔧 Story #${storyId} stays agent::closing (${blockClass}, recovery: agent).`,
    );
    return;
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
  } catch (err) {
    progress?.(
      'CONFIRM',
      `⚠️ Failed to flip Story #${storyId} to agent::blocked: ${err?.message ?? err}`,
    );
  }
}

/** Classify, emit `merge.unlanded`, post friction, block — all best-effort. */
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
  emitMergeUnlandedFn,
  blockClassOverride,
  reasonOverride,
  redRecord,
}) {
  // A verdict decided at detection is emitted as-is, never re-derived (the
  // classifier reads an advisory-gate PR as healthy); the classifier runs
  // only for arm-failure and budget exhaustion.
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
  // `per-run` | `consecutive-probe` for `checks-failed`; absent otherwise.
  const evidencePath = prProbe?.evidencePath;

  if (Number.isInteger(prNumber) && prNumber > 0) {
    try {
      emitMergeUnlandedFn({
        scope: 'story',
        ticketId: storyId,
        prNumber,
        blockClass,
        reason,
        elapsedSeconds,
        ...(evidencePath ? { evidencePath } : {}),
      });
    } catch (err) {
      progress?.(
        'CONFIRM',
        `⚠️ merge.unlanded emit failed (continuing): ${err?.message ?? err}`,
      );
    }
  } else {
    progress?.(
      'CONFIRM',
      '⚠️ No parseable PR number — skipping merge.unlanded emit (schema requires prNumber).',
    );
  }

  const frictionCommentId = await postFriction({
    provider,
    storyId,
    body: formatUnlandedFriction({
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

  await blockIfOperatorOwned({
    provider,
    storyId,
    blockClass,
    prUrl,
    progress,
  });

  return {
    confirmed: false,
    terminal: 'blocked',
    blockClass,
    reason,
    frictionCommentId,
    elapsedSeconds,
    ...(redRecord ? { redRecord } : {}),
    // The envelope's `pr.state` / `pr.checksStatus` come from here.
    prProbe,
  };
}

/** Carries the arm phase's advisory class rather than a generic `arm-failure`. */
export function blockNeverArmed({
  storyId,
  prNumber,
  prUrl,
  autoMergeReason,
  advisoryGate,
  provider,
  progress,
  classifyMergeBlockFn,
  emitMergeUnlandedFn,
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
    emitMergeUnlandedFn,
    ...neverArmedOverride(autoMergeReason, advisoryGate),
  });
}

/** An arm refusal that names its own class rather than a generic `arm-failure`. */
function neverArmedOverride(autoMergeReason, advisoryGate) {
  if (autoMergeReason === 'advisory-gate-red') {
    return {
      blockClassOverride: advisoryGate?.blockClass ?? 'advisory-gate-red',
      reasonOverride: advisoryGate?.reason,
    };
  }
  if (autoMergeReason === MERGE_QUEUE_REST_BLOCK_CLASS) {
    return {
      blockClassOverride: MERGE_QUEUE_REST_BLOCK_CLASS,
      reasonOverride: MERGE_QUEUE_REST_REMEDY,
    };
  }
  return {};
}
