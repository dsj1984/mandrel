/**
 * The merge wait's GitHub reads and PR writes, each bounded by a wall-clock
 * timeout so a wedged `gh` cannot outlive the wait.
 */

import { createGh } from '../../../gh-exec.js';
import { findPrimaryLimit } from '../../../gh-rate-limit.js';
import { applyBehindUpdate } from '../../behind-recovery.js';
import { readHeadCommittedAt } from '../../head-commit-time.js';
import { gateStatusOf, MERGE_WAIT_GH_TIMEOUT_MS } from '../../merge-poll.js';
import { readMergeQueueState } from '../../merge-queue.js';
import { readCheckGate } from '../../required-checks.js';
import { readMergeQueueMembership } from './merge-wait-queue.js';

/** Spawn-level timeout kills a wedged `gh` child; injected `gh`s are bounded by withGhTimeout. */
export const defaultGh = createGh(undefined, {
  timeoutMs: MERGE_WAIT_GH_TIMEOUT_MS,
});

/**
 * Wall-clock bound for any `gh` call, including injected ones that may never
 * settle. The losing promise's late rejection is absorbed. The timer is NOT
 * unref'd: for a never-settling call it is the only handle keeping the event
 * loop alive until the timeout fires.
 */
function withGhTimeout(promise, timeoutMs, label) {
  let timer;
  const bounded = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(`${label} did not return within ${timeoutMs}ms (timeout)`),
      );
    }, timeoutMs);
    promise.then(resolve, reject);
  }).finally(() => clearTimeout(timer));
  promise.catch(() => {});
  return bounded;
}

/**
 * A string field off a `gh pr view` payload; `""` (gh's unreadable field)
 * counts as absent.
 *
 * @param {null|undefined} [absent] `undefined` where absence must not shadow a downstream default.
 */
function readString(value, absent = undefined) {
  return typeof value === 'string' && value ? value : absent;
}

/**
 * Whether the PR carries an auto-merge request; `undefined` when the payload
 * has no such field, so an unread field is never mistaken for a disarm.
 */
function readAutoMergeArmed(view) {
  if (!view || !Object.hasOwn(view, 'autoMergeRequest')) return undefined;
  return view.autoMergeRequest != null;
}

/**
 * When auto-merge was last armed — the budget anchor; `null` when disarmed
 * or unreadable, so the anchor falls back to `createdAt`.
 */
function readAutoMergeEnabledAt(view) {
  return readString(view?.autoMergeRequest?.enabledAt, null);
}

/**
 * One probe per poll iteration. A failed or timed-out read degrades to
 * `{ checksStatus: 'pending', error }` so a flaky read is never a verdict;
 * `limit` is set when a used-up rate limit refused it.
 */
export async function readPrWaitProbe({
  prNumber,
  gh = defaultGh,
  ghTimeoutMs = MERGE_WAIT_GH_TIMEOUT_MS,
  readMergeQueueStateFn = readMergeQueueState,
  readRequiredCheckNamesFn,
  discountFn,
}) {
  try {
    const view = await withGhTimeout(
      gh.pr.view(prNumber, [
        'id',
        'state',
        'mergedAt',
        'createdAt',
        'mergeStateStatus',
        'reviewDecision',
        'statusCheckRollup',
        'headRefOid',
        'autoMergeRequest',
      ]),
      ghTimeoutMs,
      `gh pr view ${prNumber}`,
    );
    const checkGate = await readCheckGate({
      view,
      prNumber,
      gh,
      timeoutMs: ghTimeoutMs,
      readFn: readRequiredCheckNamesFn,
      discountFn,
    });
    return {
      state: readString(view?.state, null),
      mergedAt: readString(view?.mergedAt, null),
      createdAt: readString(view?.createdAt, null),
      autoMergeEnabledAt: readAutoMergeEnabledAt(view),
      headCommittedAt: await readHeadCommittedAt({
        headSha: view?.headRefOid,
        gh,
        timeoutMs: ghTimeoutMs,
        bound: (call) => withGhTimeout(call, ghTimeoutMs, 'gh api commits'),
      }),
      mergeStateStatus: readString(view?.mergeStateStatus),
      reviewDecision: readString(view?.reviewDecision),
      ...checkGate,
      ...(await readMergeQueueMembership({
        view,
        gateStatus: gateStatusOf(checkGate),
        gh,
        ghTimeoutMs,
        readMergeQueueStateFn,
      })),
      headSha: readString(view?.headRefOid),
      prNodeId: readString(view?.id),
      autoMergeArmed: readAutoMergeArmed(view),
    };
  } catch (err) {
    return failedProbe(err);
  }
}

function failedProbe(err) {
  return {
    state: null,
    mergedAt: null,
    createdAt: null,
    checksStatus: 'pending',
    redHeadRuns: [],
    error: `PR probe failed: ${err?.message ?? err}`,
    limit: findPrimaryLimit(err),
  };
}

/**
 * Update a BEHIND PR, bounded by `updateAttempts`; a failed update is not a
 * terminal (the next poll re-reads) but still counts as an attempt.
 *
 * @returns {Promise<boolean>} whether an update was actually attempted.
 */
export async function maybeUpdateBehindPr({
  probe,
  prNumber,
  updatesUsed,
  updateAttempts,
  gh,
  ghTimeoutMs = MERGE_WAIT_GH_TIMEOUT_MS,
  progress,
}) {
  const recovery = await applyBehindUpdate({
    mergeStateStatus: probe.mergeStateStatus,
    updatesUsed,
    maxUpdates: updateAttempts,
    updateBranch: () =>
      withGhTimeout(
        (gh ?? defaultGh).pr.updateBranch(prNumber),
        ghTimeoutMs,
        `gh pr update-branch ${prNumber}`,
      ),
    onBudgetSpent: () =>
      progress?.(
        'CONFIRM',
        `⚠️ PR #${prNumber} is BEHIND but the update budget (${updateAttempts}) is spent — not updating again.`,
      ),
    onUpdated: () =>
      progress?.(
        'CONFIRM',
        `⏫ PR #${prNumber} was BEHIND its base — updated (attempt ${updatesUsed + 1}/${updateAttempts}).`,
      ),
    onUpdateFailed: (detail) =>
      progress?.(
        'CONFIRM',
        `⚠️ gh pr update-branch failed (continuing): ${detail}`,
      ),
  });
  return recovery.attempted;
}
