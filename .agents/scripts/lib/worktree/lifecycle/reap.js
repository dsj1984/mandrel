/**
 * Worktree removal: safety preconditions, `git worktree remove` with Windows
 * file-lock retries, `fs.rm` fallback, and hand-off to the pending-cleanup
 * manifest when that exhausts. A worktree under `git worktree lock` is kept:
 * git refuses it by itself, so every `fs.rm` asks first.
 */

import fs from 'node:fs';
import { rm as fsPromisesRm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defaultSleep, sleepSync } from '../../util/sleep.js';
import { canonicalPath } from '../canonical-path.js';
import { isInsideWorktree } from '../inspector.js';
import { removalRefusal } from '../ownership.js';
import { currentGitLockReason } from './git-lock.js';
import { recordPendingCleanup } from './pending-cleanup.js';
import { checkLocalSafety } from './precheck.js';
import {
  findByPath,
  invalidateWorktreeCache,
  pathFor,
} from './registry-sync.js';
import { isWorktreeLockFailure, validateStoryId } from './shared.js';

const WINDOWS_CWD_RE =
  /(current working directory|inside the worktree|cannot remove.*current working directory|used by another process because it is the current working directory)/i;

/** Stage 1 recovery: retry `fs.rm` after `git worktree remove` exhausts. */
async function fsRmWithRetry(
  ctx,
  wtPath,
  { maxRetries = 5, retryDelay = 200 } = {},
) {
  const fsRm = ctx.fsRm ?? fsPromisesRm;
  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const kept = currentGitLockReason(ctx, wtPath);
    if (kept) return { success: false, kept };
    try {
      await fsRm(wtPath, { recursive: true, force: true });
      return { success: true, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && retryDelay > 0) {
        await defaultSleep(retryDelay);
      }
    }
  }
  return { success: false, attempts: maxRetries, error: lastErr };
}

/** Neither a failure nor queued as one: the branch and any row stay as is. */
function keptByGitLock(ctx, wtPath, reason) {
  ctx.logger.warn(`worktree.reap kept path=${wtPath} — ${reason}`);
  return { removed: false, kept: true, reason };
}

function classifyRemoveStderr(stderr) {
  return {
    isLockLike: isWorktreeLockFailure(stderr),
    isCwdLike: WINDOWS_CWD_RE.test(stderr),
  };
}

function finalizeGitWorktreeRemove(ctx) {
  ctx.git.gitSpawn(ctx.repoRoot, 'worktree', 'prune');
  invalidateWorktreeCache(ctx);
}

function handleRemoveFailure(
  ctx,
  _wtPath,
  classification,
  attempt,
  maxAttempts,
  { retryDelaysMs = [0, 150, 350, 700, 1200, 2000], sleepFn = sleepSync } = {},
) {
  const { isLockLike, isCwdLike } = classification;
  if ((isLockLike || isCwdLike) && attempt < maxAttempts) {
    const delay = retryDelaysMs[attempt] ?? 300;
    const reasonClass = isCwdLike ? 'cwd-like' : 'lock-like';
    ctx.logger.warn(
      `worktree.reap remove hit ${reasonClass} error; retrying in ${delay}ms (${attempt}/${maxAttempts})`,
    );
    sleepFn(delay);
    return 'continue';
  }
  return 'break';
}

async function runGitWorktreeRemoveLoop(ctx, wtPath, retryOpts = {}) {
  const maxAttempts = ctx.platform === 'win32' ? 6 : 2;
  let lastReason = 'worktree-remove-failed';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = ctx.git.gitSpawn(ctx.repoRoot, 'worktree', 'remove', wtPath);
    if (res.status === 0) {
      finalizeGitWorktreeRemove(ctx);
      return { removed: true };
    }
    const stderr = (res.stderr || res.stdout || '').trim();
    lastReason = stderr || 'worktree-remove-failed';
    const classification = classifyRemoveStderr(stderr);
    const action = handleRemoveFailure(
      ctx,
      wtPath,
      classification,
      attempt,
      maxAttempts,
      retryOpts,
    );
    if (action === 'break') break;
  }
  return { removed: false, lastReason, maxAttempts };
}

function tryForceRemoveFallback(
  ctx,
  wtPath,
  lastReason,
  forceRemoveBackoffMs,
  maxAttempts,
  sleepFn = sleepSync,
) {
  if (!(isWorktreeLockFailure(lastReason) || WINDOWS_CWD_RE.test(lastReason))) {
    return { handled: false, lastReason };
  }
  ctx.logger.warn(
    `worktree.reap remove exhausted Windows lock retry; retrying with --force in ${forceRemoveBackoffMs}ms path=${wtPath}`,
  );
  sleepFn(forceRemoveBackoffMs);
  const forced = ctx.git.gitSpawn(
    ctx.repoRoot,
    'worktree',
    'remove',
    '--force',
    wtPath,
  );
  if (forced.status === 0) {
    finalizeGitWorktreeRemove(ctx);
    ctx.logger.warn(
      `worktree.reap recovered via force-remove-retry path=${wtPath} lockReason=${lastReason}`,
    );
    return {
      handled: true,
      result: {
        removed: true,
        success: true,
        method: 'force-remove-retry',
        attempts: maxAttempts + 1,
      },
    };
  }
  const forceReason = (forced.stderr || forced.stdout || '').trim();
  return { handled: false, lastReason: forceReason || lastReason };
}

async function tryStage15WindowsFsRm({
  ctx,
  wtPath,
  forceRemoveBackoffMs,
  branch,
  lastReason,
  priorAttempts,
  sleepFn = sleepSync,
}) {
  sleepFn(forceRemoveBackoffMs);
  const kept = currentGitLockReason(ctx, wtPath);
  if (kept) return keptByGitLock(ctx, wtPath, kept);
  const fsRm = ctx.fsRm ?? fsPromisesRm;
  try {
    await fsRm(wtPath, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 500,
    });
  } catch (err) {
    ctx.logger.warn(
      `worktree.reap stage-1.5 fs-rm-extended failed: ${err?.message ?? err} (handing off to sweep)`,
    );
    return null;
  }
  finalizeGitWorktreeRemove(ctx);
  const branchCleanup = deleteBranchAfterReap(ctx, branch);
  ctx.logger.warn(
    `worktree.reap recovered via stage-1.5 fs-rm-extended path=${wtPath} lockReason=${lastReason}`,
  );
  return {
    removed: true,
    success: true,
    method: 'fs-rm-extended',
    attempts: priorAttempts + 1,
    ...branchCleanup,
  };
}

function recordPendingCleanupSafe(ctx, { storyId, branch, wtPath }) {
  if (storyId == null || !ctx.worktreeRoot) return null;
  try {
    return recordPendingCleanup(ctx.worktreeRoot, {
      storyId,
      branch,
      path: wtPath,
    });
  } catch (err) {
    ctx.logger.warn(
      `worktree.reap pending-cleanup manifest write failed: ${err.message}`,
    );
    return null;
  }
}

async function handleFsRmFailure({
  ctx,
  wtPath,
  rmResult,
  branch,
  storyId,
  lastReason,
  forceRemoveBackoffMs,
  sleepFn,
}) {
  // Stage 1.5 (Windows): quiesce, then an extended fs.rm budget.
  if (ctx.platform === 'win32') {
    const stage15 = await tryStage15WindowsFsRm({
      ctx,
      wtPath,
      forceRemoveBackoffMs,
      branch,
      lastReason,
      priorAttempts: rmResult.attempts,
      sleepFn,
    });
    if (stage15) return stage15;
  }
  finalizeGitWorktreeRemove(ctx);
  const errMsg =
    rmResult.error?.message || String(rmResult.error) || 'fs-rm-failed';
  const manifestEntry = recordPendingCleanupSafe(ctx, {
    storyId,
    branch,
    wtPath,
  });
  const branchCleanup = deleteBranchAfterReap(ctx, branch);
  ctx.logger.error(
    `OPERATOR ACTION REQUIRED: worktree reap exhausted Stage 1 (fs-rm-retry) after ${rmResult.attempts} ` +
      `attempts path=${wtPath} — deferred to plan-time worktree-sweep. Reason: ${errMsg}`,
  );
  return {
    removed: false,
    method: 'deferred-to-sweep',
    reason: errMsg,
    lockReason: lastReason,
    attempts: rmResult.attempts,
    pendingCleanup: manifestEntry ?? { storyId, branch, path: wtPath },
    ...branchCleanup,
  };
}

/**
 * Remove one worktree whatever it holds, unless git has it locked.
 *
 * @returns {Promise<{ removed: boolean, kept?: true, reason?: string }>}
 *   `kept` marks a worktree left alone on purpose, with the reason to report.
 */
export async function removeWorktreeWithRecovery(ctx, wtPath, opts = {}) {
  const kept = currentGitLockReason(ctx, wtPath);
  if (kept) return keptByGitLock(ctx, wtPath, kept);
  const { storyId = null, branch = null } = opts;
  const forceRemoveBackoffMs = opts.forceRemoveBackoffMs ?? 3000;
  const retryDelay = opts.retryDelay ?? 200;
  const { retryDelaysMs, sleepFn } = opts;
  const removeLoop = await runGitWorktreeRemoveLoop(ctx, wtPath, {
    ...(retryDelaysMs ? { retryDelaysMs } : {}),
    ...(sleepFn ? { sleepFn } : {}),
  });
  if (removeLoop.removed) return { removed: true };
  let { lastReason } = removeLoop;
  if (ctx.platform === 'win32' && opts.forceRemoveFallback !== false) {
    const fallback = tryForceRemoveFallback(
      ctx,
      wtPath,
      lastReason,
      forceRemoveBackoffMs,
      removeLoop.maxAttempts,
      sleepFn,
    );
    if (fallback.handled) return fallback.result;
    lastReason = fallback.lastReason;
  }
  // Callers already cleared the safety gate; only a git lock still counts.
  const rmResult = await fsRmWithRetry(ctx, wtPath, {
    maxRetries: 5,
    retryDelay,
  });
  if (rmResult.kept) return keptByGitLock(ctx, wtPath, rmResult.kept);
  if (!rmResult.success) {
    return handleFsRmFailure({
      ctx,
      wtPath,
      rmResult,
      branch,
      storyId,
      lastReason,
      forceRemoveBackoffMs,
      sleepFn,
    });
  }
  finalizeGitWorktreeRemove(ctx);
  const branchCleanup = deleteBranchAfterReap(ctx, branch);
  ctx.logger.warn(
    `worktree.reap recovered via fs-rm-retry path=${wtPath} attempts=${rmResult.attempts} lockReason=${lastReason}`,
  );
  return {
    removed: true,
    success: true,
    method: 'fs-rm-retry',
    attempts: rmResult.attempts,
    ...branchCleanup,
  };
}

/**
 * Best-effort local branch deletion after a reap: failures log and return
 * `false`, never throw; "already gone" counts as deleted.
 */
function reapDeleteLocal(ctx, branch) {
  const localDel = ctx.git.gitSpawn(ctx.repoRoot, 'branch', '-D', branch);
  if (localDel.status === 0) return true;
  const stderr = (localDel.stderr || localDel.stdout || '').trim();
  if (/not found|not match|no such/i.test(stderr)) return true;
  ctx.logger.warn(
    `worktree.reap branch -D ${branch} failed: ${stderr || 'unknown'} (continuing)`,
  );
  return false;
}

function deleteBranchAfterReap(ctx, branch) {
  return { branchDeleted: branch ? reapDeleteLocal(ctx, branch) : false };
}

function runningCodePaths() {
  const paths = [];
  const entry = process.argv[1];
  if (typeof entry === 'string' && entry !== '') paths.push(entry);
  try {
    paths.push(fileURLToPath(import.meta.url));
  } catch {
    // A non-file module URL cannot be inside a worktree.
  }
  return paths;
}

/**
 * The running-code path inside `wtPath`, or `null`. Reaping the tree the
 * running script was loaded from kills the process later, at its first lazy
 * read or dynamic `import()`; refusing only defers the tree to the next sweep.
 * Shared by every reaper (close, the boot worktree sweep, `/clean-worktrees`).
 * Both sides are canonicalised first: a short-name or symlinked spelling of
 * the same tree must still be recognised.
 *
 * @param {{ platform?: string }} ctx
 * @param {string} wtPath
 * @param {string[]} [extraPaths] Further paths to guard (e.g. `process.cwd()`).
 * @returns {string|null}
 */
export function findRunningCodeInside(ctx, wtPath, extraPaths = []) {
  const guarded = [...runningCodePaths(), ...extraPaths];
  const target = canonicalPath(wtPath);
  return (
    guarded.find(
      (p) =>
        typeof p === 'string' &&
        p !== '' &&
        isInsideWorktree(canonicalPath(p), target, ctx.platform),
    ) ?? null
  );
}

/** The ownership inputs a lifecycle `ctx` carries. */
function ownerOpts(ctx) {
  return {
    mainRoot: ctx.repoRoot,
    managed: ctx.managed ?? { root: ctx.worktreeRoot, external: false },
    platform: ctx.platform,
  };
}

function firstReapRefusal(ctx, record, wtPath) {
  if (!record)
    return { removed: false, reason: 'not-a-worktree', path: wtPath };

  const selfPath = findRunningCodeInside(ctx, wtPath);
  if (!selfPath) return null;
  ctx.logger.warn(
    `reap-skipped reason=running-from-target-tree path=${wtPath} selfPath=${selfPath} — ` +
      `the running process was loaded from this worktree; removing it would break every ` +
      `later lazy read and dynamic import in this run. Left for the next sweep. ` +
      `Invoke the script by its MAIN-checkout path to reap in-run.`,
  );
  return {
    removed: false,
    reason: 'running-from-target-tree',
    path: wtPath,
    selfPath,
  };
}

/**
 * A host-owned tree is never removed: the safety refusals keep their
 * precedence, then `host-owned`.
 */
function hostOwnedRefusal(ctx, record, wtPath) {
  if (removalRefusal(record, ownerOpts(ctx)) === null) return null;
  const safety = checkLocalSafety(ctx, wtPath);
  const reason = safety.safe ? 'host-owned' : safety.reason;
  ctx.logger.warn(`reap-skipped reason=${reason} path=${wtPath}`);
  return { removed: false, reason, path: wtPath };
}

/** No merge check: close reaps only after a confirmed merge. */
function reapRefusal(ctx, storyId, wtPath) {
  const record = findByPath(ctx, wtPath);
  return (
    firstReapRefusal(ctx, record, wtPath) ??
    hostOwnedRefusal(ctx, record, wtPath) ??
    gitLockRefusal(ctx, storyId, wtPath) ??
    unsafeTreeRefusal(ctx, storyId, wtPath)
  );
}

/** Before the safety check: a locked tree with loose files reports the lock. */
function gitLockRefusal(ctx, storyId, wtPath) {
  const reason = currentGitLockReason(ctx, wtPath);
  if (!reason) return null;
  ctx.logger.warn(`reap-skipped storyId=${storyId} path=${wtPath} — ${reason}`);
  return { removed: false, reason, path: wtPath };
}

function unsafeTreeRefusal(ctx, storyId, wtPath) {
  const safety = checkLocalSafety(ctx, wtPath);
  if (safety.safe) return null;
  ctx.logger.warn(
    `reap-skipped storyId=${storyId} reason=${safety.reason} path=${wtPath}`,
  );
  return { removed: false, reason: safety.reason, path: wtPath };
}

function escapeWorktreeCwd(ctx, wtPath) {
  if (!isInsideWorktree(process.cwd(), wtPath, ctx.platform)) return;
  try {
    process.chdir(ctx.repoRoot);
  } catch (err) {
    ctx.logger.warn(
      `worktree.reap chdir-to-root failed: ${err.message} (continuing)`,
    );
  }
}

async function postRemoveBeltSweep(ctx, wtPath) {
  if (!fs.existsSync(wtPath)) return;
  const belt = await fsRmWithRetry(ctx, wtPath, {
    maxRetries: 5,
    retryDelay: 200,
  });
  if (!belt.success) {
    ctx.logger.warn(
      `worktree.reap post-remove fs-rm-retry failed path=${wtPath}: ${belt.kept ?? belt.error?.message ?? belt.error}`,
    );
  }
  invalidateWorktreeCache(ctx);
}

function buildReapSuccess(wtPath, removeResult) {
  return {
    removed: true,
    path: wtPath,
    ...(removeResult.method ? { method: removeResult.method } : {}),
    ...(removeResult.branchDeleted !== undefined
      ? { branchDeleted: removeResult.branchDeleted }
      : {}),
  };
}

export async function reap(ctx, storyId, opts = {}) {
  if (opts.force) {
    throw new Error(
      'WorktreeManager.reap: --force is not permitted by the framework',
    );
  }
  const wtPath = pathFor(ctx, storyId);
  const refusal = reapRefusal(ctx, storyId, wtPath);
  if (refusal) return refusal;

  escapeWorktreeCwd(ctx, wtPath);

  const storyIdN = validateStoryId(storyId);
  const branch = `story-${storyIdN}`;
  const removeResult = await removeWorktreeWithRecovery(ctx, wtPath, {
    storyId: storyIdN,
    branch,
    ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    ...(opts.retryDelay !== undefined ? { retryDelay: opts.retryDelay } : {}),
    ...(opts.sleepFn ? { sleepFn: opts.sleepFn } : {}),
    ...(opts.forceRemoveBackoffMs !== undefined
      ? { forceRemoveBackoffMs: opts.forceRemoveBackoffMs }
      : {}),
  });
  if (removeResult.kept) {
    return { removed: false, reason: removeResult.reason, path: wtPath };
  }
  if (!removeResult.removed) {
    return {
      removed: false,
      reason: `remove-failed: ${removeResult.reason}`,
      path: wtPath,
      method: removeResult.method,
      pendingCleanup: removeResult.pendingCleanup,
    };
  }
  invalidateWorktreeCache(ctx);
  await postRemoveBeltSweep(ctx, wtPath);
  ctx.logger.info(`worktree.reaped storyId=${storyId} path=${wtPath}`);
  return buildReapSuccess(wtPath, removeResult);
}
