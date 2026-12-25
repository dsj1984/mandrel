/**
 * Per-candidate reap helpers for git-cleanup's branches phase. Each records
 * its outcome on the supplied accumulators and hard failures on `failures`.
 */

import { resolveWorktreeRoot } from '../../../config/worktree-root.js';
import { resolveConfig } from '../../../config-resolver.js';
import { gitSpawn, parseStoryBranch } from '../../../git-utils.js';
import { Logger } from '../../../Logger.js';
import { currentGitLockReason } from '../../../worktree/lifecycle/git-lock.js';
import { removalRefusal } from '../../../worktree/ownership.js';

const TAG = '[git-cleanup]';

function configOf(cwd) {
  try {
    return resolveConfig({ cwd, validate: false });
  } catch {
    return {};
  }
}

/**
 * Why a worktree of `cwd` stays: the host owns it, or git has it locked.
 * Ownership resolves on first use, the lock on every call.
 *
 * @returns {(record: { path: string, branch: string|null }) => string|null}
 */
function makeRemovalRefusal(cwd) {
  let opts = null;
  return (record) => {
    opts ??= {
      mainRoot: cwd,
      managed: resolveWorktreeRoot({ mainRoot: cwd, config: configOf(cwd) }),
    };
    return (
      removalRefusal(record, opts) ??
      currentGitLockReason({ git: { gitSpawn }, repoRoot: cwd }, record.path)
    );
  };
}

/**
 * A worktree that stays is left registered with its branch checked out, so
 * the candidate is skipped whole: deleting the ref would only fail.
 *
 * @param {{ cwd: string, removalRefusalFn?: Function, logger?: object }} ctx
 * @returns {boolean} true when the candidate was skipped.
 */
export function skipKeptWorktree(cand, ctx, worktrees) {
  if (!cand.hasWorktree || !cand.worktreePath) return false;
  const refuse = ctx.removalRefusalFn ?? makeRemovalRefusal(ctx.cwd);
  const reason = refuse({
    path: cand.worktreePath,
    branch: cand.branch,
  });
  if (!reason) return false;
  worktrees.push({ path: cand.worktreePath, ok: false, skipped: true, reason });
  (ctx.logger ?? Logger).info?.(
    `${TAG} ${cand.worktreePath} left in place with ${cand.branch}: ${reason}`,
  );
  return true;
}

/**
 * Remove a candidate's worktree. A lock-class failure is deferred to the
 * pending-cleanup manifest (non-fatal); any other failure is a hard failure.
 * `false` never gates the ref reap: a leftover directory must not strand an
 * already-merged ref. `'kept'` does: `keptFn` found a git lock taken since the
 * first look, and git's refusal is then neither a failure nor a file lock,
 * whatever words the operator's lock reason puts into its message.
 *
 * @returns {boolean|'kept'}
 */
export function reapWorktree({
  cand,
  removeWorktreeFn,
  cwd,
  logger,
  worktrees,
  failures,
  deferred = [],
  recordPendingCleanupFn = null,
  worktreeRoot = null,
  keptFn = () => false,
}) {
  if (!cand.hasWorktree || !cand.worktreePath) return true;
  const wtRes = removeWorktreeFn(cand.worktreePath, cwd);
  if (!wtRes.ok && keptFn()) return 'kept';
  worktrees.push({
    path: cand.worktreePath,
    ok: wtRes.ok,
    dirty: wtRes.dirty,
    lockClass: wtRes.lockClass ?? false,
    stderr: wtRes.stderr,
  });
  if (wtRes.dirty && wtRes.ok) {
    logger.warn?.(
      `${TAG} ⚠️ dirty worktree force-removed: ${cand.worktreePath}`,
    );
  }
  if (wtRes.ok) return true;
  if (wtRes.lockClass) {
    recordDeferredWorktree({
      cand,
      wtRes,
      logger,
      deferred,
      recordPendingCleanupFn,
      worktreeRoot,
    });
    return false;
  }
  failures.push({
    branch: cand.branch,
    scope: 'worktree',
    stderr: wtRes.stderr,
  });
  return false;
}

function recordDeferredWorktree({
  cand,
  wtRes,
  logger,
  deferred,
  recordPendingCleanupFn,
  worktreeRoot,
}) {
  let pendingCleanup = null;
  const storyId = parseStoryBranch(cand.branch);
  if (recordPendingCleanupFn && worktreeRoot && storyId != null) {
    try {
      pendingCleanup = recordPendingCleanupFn(worktreeRoot, {
        storyId,
        branch: cand.branch,
        path: cand.worktreePath,
      });
    } catch (err) {
      logger.warn?.(
        `${TAG} ⚠️ pending-cleanup handoff failed for ${cand.branch}: ${err?.message ?? err}`,
      );
    }
  }
  deferred.push({
    branch: cand.branch,
    path: cand.worktreePath,
    reason: 'worktree-lock',
    stderr: wtRes.stderr,
    pendingCleanup,
  });
  logger.warn?.(
    `${TAG} ⚠️ worktree ${cand.worktreePath} could not be removed (file lock); ` +
      `ref reaped, directory deferred to pending-cleanup sweep`,
  );
}

export function reapLocalRef({ cand, deleteLocalFn, cwd, local, failures }) {
  if (cand.localExists === false) return true;
  const localRes = deleteLocalFn(cand.branch, cwd);
  local.push({
    branch: cand.branch,
    ok: localRes.deleted,
    reason: localRes.reason,
    alreadyGone: localRes.reason === 'not-found',
    stderr: localRes.stderr,
  });
  if (!localRes.deleted) {
    failures.push({
      branch: cand.branch,
      scope: 'local',
      reason: localRes.reason,
      stderr: localRes.stderr,
    });
    return false;
  }
  return true;
}

export function reapRemoteRef({
  cand,
  deleteRemoteFn,
  cwd,
  remoteResults,
  failures,
}) {
  const remoteRes = deleteRemoteFn(cand.branch, cwd);
  remoteResults.push({
    branch: cand.branch,
    ok: remoteRes.deleted,
    reason: remoteRes.reason,
    alreadyGone: remoteRes.reason === 'not-found',
    stderr: remoteRes.stderr,
  });
  if (!remoteRes.deleted) {
    failures.push({
      branch: cand.branch,
      scope: 'remote',
      reason: remoteRes.reason,
      stderr: remoteRes.stderr,
    });
  }
}

export function buildPruneSummary({
  pruneRemoteFn,
  cwd,
  remoteName,
  failures,
}) {
  const pruneRes = pruneRemoteFn(cwd, remoteName);
  const prune = {
    attempted: true,
    ok: pruneRes.ok,
    remote: remoteName,
    pruned: pruneRes.pruned ?? [],
    stderr: pruneRes.stderr,
  };
  if (!pruneRes.ok) {
    failures.push({ branch: null, scope: 'prune', stderr: pruneRes.stderr });
  }
  return prune;
}
