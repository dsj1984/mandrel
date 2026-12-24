/**
 * phases/auto-merge.js — arm GitHub native auto-merge (squash, delete branch).
 * Non-fatal: a failure returns `{ enabled: false, reason }`. The arm runs from
 * the primary worktree so `--delete-branch`'s local `git checkout <base>`
 * cannot collide with a worktree holding the base.
 *
 * A merge-queue base is armed with a bare `--auto` instead: `gh` refuses
 * `--delete-branch` under a queue, the queue rule picks the strategy, and the
 * repo's `delete_branch_on_merge` owns the remote branch reap.
 */

import { tempRootFrom } from '../../../config/temp-paths.js';
import { gh as defaultGh, describeGhFailure } from '../../../gh-exec.js';
import { REST_MERGE_ON_GREEN } from '../../../gh-pr-rest.js';
import {
  findPrimaryLimit,
  rethrowPrimaryLimit,
} from '../../../gh-rate-limit.js';
import {
  isTransientFailure,
  retryTransient,
} from '../../../util/retry-transient.js';
import { resolveAutoMergeArmCwd } from '../../auto-merge-cwd.js';
import { classifyGreenVerdict, readCiDigest } from '../../ci-rerun-guard.js';
import {
  armForMergeQueue,
  disarmByDequeue,
  MERGE_QUEUE_REFUSAL,
  readMergeQueueState,
} from '../../merge-queue.js';

/**
 * The operator deliberately owns the merge, so close does not wait for it;
 * every other falsy arm outcome is a genuine fault.
 */
const OPERATOR_MERGE_ARM_REASONS = Object.freeze([
  'disabled-by-flag',
  'disabled-by-policy-strict',
]);

export function isOperatorMergeReason(reason) {
  return OPERATOR_MERGE_ARM_REASONS.includes(reason);
}

/**
 * Positive evidence that close itself armed this PR — never an operator-owned
 * merge (`--no-auto-merge`, `strict`), and never an envelope that says nothing.
 *
 * @param {{ autoMergeEnabled?: boolean|null, autoMergeReason?: string|null }|null|undefined} pr
 * @returns {boolean}
 */
export function closeArmedPr(pr) {
  return (
    pr?.autoMergeEnabled === true && !isOperatorMergeReason(pr?.autoMergeReason)
  );
}

/**
 * A `gh pr merge --delete-branch` failure whose only casualty is the LOCAL
 * head-branch delete after the remote merge/arm already happened. Deliberately
 * narrow: a refused remote merge, and the `'<base>' is already used by
 * worktree` checkout collision (which aborts before the merge), must still
 * fail the arm.
 */
const LOCAL_CLEANUP_FAILURE =
  /cannot delete branch[^\n]*used by worktree|failed to delete (?:the )?local branch/i;

function isLocalCleanupOnlyFailure(stderr) {
  return LOCAL_CLEANUP_FAILURE.test(String(stderr ?? ''));
}

/**
 * Whether `--auto` was refused because native auto-merge is unavailable —
 * the repo disallows it, or the PR is already clean with nothing to queue
 * behind (`enablePullRequestAutoMerge` "clean status"). Both are safe to
 * retry as a direct squash-merge; any other failure keeps blocking.
 */
function isAutoMergeUnavailable(stderr) {
  const text = String(stderr ?? '').toLowerCase();
  return (
    text.includes('auto merge is not allowed') ||
    text.includes('auto-merge is not allowed') ||
    text.includes('enablepullrequestautomerge') ||
    text.includes('clean status') ||
    (text.includes('auto') && text.includes('not enabled'))
  );
}

/**
 * Direct (non-`--auto`) squash-merge, run from the same `armCwd`. A
 * local-cleanup-only failure still means the remote merge landed.
 *
 * @returns {Promise<{ enabled: boolean, directMerged?: boolean, localCleanupDeferred?: boolean, reason?: string }>}
 */
async function directMergeFallback({ exec, prNumber, armCwd, autoReason }) {
  const direct = await exec(
    ['pr', 'merge', String(prNumber), '--squash', '--delete-branch'],
    { cwd: armCwd },
  );
  if (direct.status === 0) {
    return { enabled: true, directMerged: true, reason: autoReason };
  }
  if (isLocalCleanupOnlyFailure(direct.stderr)) {
    return {
      enabled: true,
      directMerged: true,
      localCleanupDeferred: true,
      reason: autoReason,
    };
  }
  return {
    enabled: false,
    reason: `direct-merge fallback failed after auto-merge unavailable (${autoReason}); gh-exit-${direct.status}: ${(direct.stderr ?? '').trim().slice(0, 160)}`,
  };
}

/**
 * Enable GitHub native auto-merge on the PR. Non-fatal.
 *
 * @param {{
 *   cwd: string,
 *   prNumber: number,
 *   gh?: ReturnType<typeof import('../../../gh-exec.js').createGh>,
 *   runner?: (args: string[], opts: object) => ({ status: number, stdout?: string, stderr?: string } | Promise<{ status: number, stdout?: string, stderr?: string }>),
 *   resolveArmCwd?: (cwd: string) => string,
 *   queueRequired?: boolean,
 *   sleepFn?: (ms: number) => Promise<void>,
 * }} opts `queueRequired`: the base requires a merge queue. `sleepFn`: the
 *   backoff between retries of a transport-class arm failure.
 * @returns {Promise<{ enabled: boolean, reason?: string, transient?: boolean, localCleanupDeferred?: boolean, directMerged?: boolean, mergeQueue?: boolean }>}
 *   `transient`: the arm failed transport-class on every attempt.
 */
export async function enableAutoMergeWith({
  cwd,
  prNumber,
  gh,
  runner,
  resolveArmCwd = resolveAutoMergeArmCwd,
  queueRequired = false,
  sleepFn,
}) {
  const exec = runner ?? makeDefaultGhAutoMergeRunner(gh ?? defaultGh);
  const armCwd = resolveArmCwd(cwd);
  const arm = queueRequired ? armForMergeQueue : armNativeAutoMerge;
  return arm({ exec, prNumber, armCwd, sleepFn });
}

/** The hand-run equivalent of the arm, for an operator-facing remedy. */
export function manualArmCommand({ prNumber, queueRequired = false }) {
  return queueRequired
    ? `gh pr merge ${prNumber} --auto`
    : `gh pr merge ${prNumber} --auto --squash --delete-branch`;
}

/**
 * Re-arm a PR a new head disarmed, from the merge wait. Same merge-queue
 * detection as the arm phase, so a queue base gets the bare `--auto`. Lives
 * here because `lifecycle-lint` confines `gh pr merge` to this module.
 * Non-fatal, like the arm.
 *
 * @param {{ cwd: string, prNumber: number, gh?: object,
 *   readMergeQueueStateFn?: typeof readMergeQueueState }} args
 * @returns {Promise<{ enabled: boolean, reason?: string }>}
 */
export async function rearmAutoMerge({
  cwd,
  prNumber,
  gh,
  readMergeQueueStateFn = readMergeQueueState,
}) {
  const queue = await readMergeQueueStateFn({ prNumber, gh });
  return enableAutoMergeWith({
    cwd,
    prNumber,
    gh,
    queueRequired: queue?.queueRequired === true,
  });
}

/**
 * The merge wait's own squash-merge for a PR the CCR route would not arm,
 * pinned to the head SHA it saw green (a moved head is refused), with the
 * head ref reaped. Lives here because `lifecycle-lint` confines `gh pr merge`
 * to this module. Never throws.
 *
 * @param {{ prNumber: number, headSha: string, gh?: object }} args
 * @returns {Promise<{ merged: boolean, detail: string }>}
 */
export async function mergeOnGreen({ prNumber, headSha, gh }) {
  try {
    const result = await (gh ?? defaultGh).pr.merge(String(prNumber), [
      '--squash',
      '--delete-branch',
      '--match-head-commit',
      headSha,
    ]);
    const merged = result?.merged !== false;
    return { merged, detail: merged ? 'merged' : 'merge not performed' };
  } catch (err) {
    return { merged: false, detail: describeGhFailure(err) };
  }
}

/** A zero-exit arm; the REST transport's CCR refusal hands the merge to the wait. */
function armedOutcome(result) {
  return result.mergeOnGreen
    ? { enabled: true, mergeOnGreen: true, reason: result.stderr }
    : { enabled: true };
}

async function armNativeAutoMerge({ exec, prNumber, armCwd, sleepFn }) {
  try {
    const result = await retryTransient(
      () =>
        exec(
          [
            'pr',
            'merge',
            String(prNumber),
            '--auto',
            '--squash',
            '--delete-branch',
          ],
          { cwd: armCwd },
        ),
      {
        failureOf: (res) => (res.status === 0 ? null : `${res.stderr ?? ''}`),
        sleepFn,
      },
    );
    if (result.status === 0) return armedOutcome(result);
    const detail = `gh-exit-${result.status}: ${(result.stderr ?? '').trim().slice(0, 200)}`;
    if (isLocalCleanupOnlyFailure(result.stderr)) {
      // The remote side stands; the land tail finishes the local ref reap.
      return { enabled: true, localCleanupDeferred: true, reason: detail };
    }
    if (MERGE_QUEUE_REFUSAL.test(String(result.stderr ?? ''))) {
      // The detection probe missed the queue; the refusal names it.
      return armForMergeQueue({ exec, prNumber, armCwd });
    }
    if (isAutoMergeUnavailable(result.stderr)) {
      return directMergeFallback({
        exec,
        prNumber,
        armCwd,
        autoReason: detail,
      });
    }
    return { enabled: false, reason: detail, ...transientFlag(result.stderr) };
  } catch (err) {
    return {
      enabled: false,
      reason: `gh-spawn-error: ${err?.message ?? err}`,
      ...transientFlag(err),
    };
  }
}

/** Marks an arm failure that stayed transport-class through every retry. */
function transientFlag(failure) {
  return isTransientFailure(failure) ? { transient: true } : {};
}

/**
 * A resolved `gh.pr.merge` as the runner envelope. The REST transport's CCR
 * refusal resolves too, carrying `mergeOnGreen` and its detail as `stderr`.
 */
function successEnvelope(result) {
  if (result?.mergeOnGreen) {
    return { status: 0, stdout: '', stderr: result.detail, mergeOnGreen: true };
  }
  return {
    status: 0,
    stdout: result?.stdout ?? '',
    stderr: result?.stderr ?? '',
  };
}

/**
 * Adapt `gh.pr.merge` into the `{ status, stdout, stderr }` envelope,
 * mapping non-zero exits back to that envelope rather than throwing.
 */
function makeDefaultGhAutoMergeRunner(gh) {
  return async function defaultGhAutoMergeRunner(args, _opts) {
    const [, , prIdStr, ...flags] = args;
    try {
      return successEnvelope(await gh.pr.merge(prIdStr, flags));
    } catch (err) {
      // Its message names the reset, which the envelope would drop.
      rethrowPrimaryLimit(err);
      // Any error with a numeric `.code`/`.status` maps to the envelope;
      // a codeless Error falls through to the caller's spawn-error reason.
      const numericCode =
        typeof err?.code === 'number'
          ? err.code
          : typeof err?.status === 'number'
            ? err.status
            : null;
      if (numericCode !== null) {
        return {
          status: numericCode,
          stdout:
            typeof err.stdout === 'string'
              ? err.stdout
              : (err.stdout?.toString?.() ?? ''),
          stderr:
            typeof err.stderr === 'string'
              ? err.stderr
              : (err.stderr?.toString?.() ?? String(err?.message ?? err)),
        };
      }
      throw err;
    }
  };
}

/**
 * A `gh` refusal meaning auto-merge was never armed — the PR is already in the
 * desired un-armed posture, unlike a genuine disarm failure.
 */
const NOT_ARMED = /not enabled|isn't enabled|is not set|no auto-?merge/i;

/**
 * Lives here because `lifecycle-lint` confines `gh pr merge` to this module.
 * An enqueued PR is dequeued instead. Never throws.
 *
 * @param {{ prNumber?: number|string, prRef?: string, gh?: object,
 *   progress?: (tag: string, msg: string) => void,
 *   readMergeQueueStateFn?: typeof readMergeQueueState }} args `prRef` wins
 *   over `prNumber` when both are given.
 * @returns {Promise<{ disarmed: boolean, alreadyUnarmed: boolean, detail: string }>}
 */
export async function disarmAutoMerge({
  prNumber,
  prRef,
  gh,
  progress,
  readMergeQueueStateFn = readMergeQueueState,
}) {
  const ref = String(prRef ?? prNumber);
  const queue = await readMergeQueueStateFn({ prNumber, prRef, gh });
  const outcome =
    queue?.inQueue === true && queue.prNodeId
      ? await disarmByDequeue({ prNodeId: queue.prNodeId, ref, gh, progress })
      : await disableNativeAutoMerge({ ref, gh, progress });
  warnIfStillArmed({ outcome, ref, progress });
  return outcome;
}

async function disableNativeAutoMerge({ ref, gh, progress }) {
  try {
    await (gh ?? defaultGh).pr.merge(ref, ['--disable-auto']);
    progress?.(
      'CONFIRM',
      `🔓 Auto-merge DISARMED on PR #${ref} — the PR stays open and hand-mergeable.`,
    );
    return { disarmed: true, alreadyUnarmed: false, detail: 'disarmed' };
  } catch (err) {
    return classifyDisarmFailure(describeGhFailure(err));
  }
}

/**
 * @returns {{ disarmed: boolean, alreadyUnarmed: boolean, detail: string }}
 */
function classifyDisarmFailure(detail) {
  const alreadyUnarmed = NOT_ARMED.test(detail);
  return {
    disarmed: alreadyUnarmed,
    alreadyUnarmed,
    detail: alreadyUnarmed
      ? `auto-merge was not armed: ${detail.slice(0, 160)}`
      : detail.slice(0, 200),
  };
}

function warnIfStillArmed({ outcome, ref, progress }) {
  if (outcome.disarmed) return;
  progress?.(
    'CONFIRM',
    `⚠️ Could not disarm auto-merge on PR #${ref} (${outcome.detail}) — ` +
      'GitHub may still land it when the required checks pass. Disarm by hand.',
  );
}

const ARMED = Object.freeze({ autoMergeEnabled: true, autoMergeReason: null });

const ARMED_REPORTS = Object.freeze({
  mergeOnGreen: ({ result, prNumber }) => [
    `↪ The CCR auto-merge route refused PR #${prNumber} (${result.reason || 'no detail'}) — ` +
      'the merge wait squash-merges it, pinned to the head SHA, once GitHub reports it mergeable and every required check is green.',
    {
      ...ARMED,
      autoMergeReason: REST_MERGE_ON_GREEN,
      localCleanupDeferred: false,
    },
  ],
  mergeQueue: ({ prNumber }) => [
    `✅ Auto-merge enabled on PR #${prNumber} (merge queue — the queue rule picks the strategy).`,
    { ...ARMED, localCleanupDeferred: false, mergeQueue: true },
  ],
  directMerged: ({ result, prNumber }) => [
    `✅ Native auto-merge unavailable on PR #${prNumber} — direct squash-merge landed it` +
      (result.localCleanupDeferred
        ? " (gh's LOCAL branch cleanup deferred to the land tail; the merge stands)."
        : '.'),
    {
      ...ARMED,
      directMerged: true,
      localCleanupDeferred: Boolean(result.localCleanupDeferred),
    },
  ],
  localCleanupDeferred: ({ result, prNumber }) => [
    `⚠️ Auto-merge armed on PR #${prNumber}, but gh's LOCAL branch cleanup failed ` +
      `(${result.reason}) — deferring the local ref reap to the land tail; the merge stands.`,
    { ...ARMED, localCleanupDeferred: true },
  ],
  plain: ({ prNumber }) => [
    `✅ Auto-merge enabled on PR #${prNumber} (squash, delete-branch).`,
    { ...ARMED, localCleanupDeferred: false },
  ],
});

/** The first flag a standing arm carries, in precedence order. */
function armedKind(result) {
  const kinds = [
    'mergeOnGreen',
    'mergeQueue',
    'directMerged',
    'localCleanupDeferred',
  ];
  return kinds.find((kind) => result[kind]) ?? 'plain';
}

/**
 * @returns {{ autoMergeEnabled: true, autoMergeReason: string|null, localCleanupDeferred: boolean, directMerged?: boolean, mergeQueue?: boolean }}
 */
function reportArmed({ result, prNumber, progress }) {
  const [line, outcome] = ARMED_REPORTS[armedKind(result)]({
    result,
    prNumber,
  });
  progress('PR', line);
  return outcome;
}

/** Arm reason: the merge wait judges this head before anything may land it. */
const RED_RECORDED_ON_HEAD = 'red-recorded-on-head';

/**
 * Why this head may not be armed: a red is recorded against it, so arming
 * would land a re-run before the merge wait could refuse it. An unreadable
 * head is not armed either.
 *
 * @returns {Promise<string|null>} `null` when it may be armed.
 */
async function redOnHead({ storyId, prNumber, cwd, config, gh, readDigestFn }) {
  const digest = readDigestFn({ storyId, tempRoot: tempRootFrom(config), cwd });
  if (!digest) return null;
  const view = await (gh ?? defaultGh).pr
    .view(String(prNumber), ['headRefOid'])
    .catch(() => null);
  const headSha = view?.headRefOid ?? null;
  const { verdict, reason } = classifyGreenVerdict({ digest, headSha });
  return verdict === 'rerun' || verdict === 'unverifiable' ? reason : null;
}

/**
 * Dispatch auto-merge enablement.
 *
 * @param {{
 *   storyId?: number,
 *   config?: object,
 *   cwd: string,
 *   prNumber: number|null,
 *   prUrl: string,
 *   noAutoMerge: boolean,
 *   autoMergePolicy?: 'trust-ci'|'strict',
 *   gh?: ReturnType<typeof import('../../../gh-exec.js').createGh>,
 *   progress: (tag: string, msg: string) => void,
 * }} args
 * @returns {Promise<{ autoMergeEnabled: boolean, autoMergeReason: string|null, localCleanupDeferred?: boolean, directMerged?: boolean, mergeQueue?: boolean }>}
 *   `localCleanupDeferred`: the arm stands but the land tail owns the local
 *   ref reap. `directMerged`: landed by direct squash-merge instead.
 */
export async function runAutoMergePhase({
  storyId = null,
  config,
  cwd,
  prNumber,
  prUrl,
  noAutoMerge,
  autoMergePolicy = 'trust-ci',
  gh,
  progress,
  readMergeQueueStateFn = readMergeQueueState,
  readDigestFn = readCiDigest,
  sleepFn,
}) {
  if (noAutoMerge) {
    progress(
      'PR',
      '⏭  Auto-merge disabled (--no-auto-merge / --no-wait-merge) — operator merges.',
    );
    return { autoMergeEnabled: false, autoMergeReason: 'disabled-by-flag' };
  }
  if (autoMergePolicy === 'strict') {
    progress(
      'PR',
      '⏭  Auto-merge skipped (delivery.ci.autoMerge="strict") — operator merges.',
    );
    return {
      autoMergeEnabled: false,
      autoMergeReason: 'disabled-by-policy-strict',
    };
  }
  if (prNumber == null) {
    progress(
      'PR',
      `⚠️ Auto-merge skipped: could not parse PR number from URL ${prUrl}.`,
    );
    return {
      autoMergeEnabled: false,
      autoMergeReason: 'pr-number-unparseable',
    };
  }
  const held = await redOnHead({
    storyId,
    prNumber,
    cwd,
    config,
    gh,
    readDigestFn,
  });
  if (held) {
    progress(
      'PR',
      `⏭  Auto-merge not armed on PR #${prNumber}: a red is recorded against its head (${held}) — the merge wait decides.`,
    );
    return {
      ...ARMED,
      autoMergeReason: RED_RECORDED_ON_HEAD,
      localCleanupDeferred: false,
    };
  }
  const queue = await readMergeQueueStateFn({ prNumber, gh });
  const result = await enableAutoMergeWith({
    cwd,
    prNumber,
    gh,
    queueRequired: queue?.queueRequired === true,
    sleepFn,
  });
  if (result.enabled) return reportArmed({ result, prNumber, progress });
  return reportNotArmed({ result, progress });
}

/** A used-up rate limit clears by itself, so it never blocks the Story. */
const clearsByItself = ({ transient, reason }) =>
  transient === true || findPrimaryLimit({ message: reason }) !== null;

/**
 * @returns {{ autoMergeEnabled: false, autoMergeReason: string, localCleanupDeferred: false, armTransient?: true }}
 */
function reportNotArmed({ result, progress }) {
  const outcome = {
    autoMergeEnabled: false,
    autoMergeReason: result.reason,
    localCleanupDeferred: false,
  };
  if (clearsByItself(result)) {
    progress(
      'PR',
      `⚠️ Auto-merge was not armed; the failure clears by itself (${result.reason}) — re-run close.`,
    );
    return { ...outcome, armTransient: true };
  }
  progress(
    'PR',
    `⚠️ Auto-merge enablement failed (${result.reason}) — operator can merge manually.`,
  );
  return outcome;
}
