/**
 * Argument validators and stderr predicates reused by every lifecycle
 * submodule. Pure: no fs, no git, no ctx.
 */

import { isStoryBranch } from '../../git-utils.js';

const WORKTREE_LOCK_RE =
  /(permission denied|access is denied|directory not empty|resource busy|device or resource busy|sharing violation|used by another process|EACCES|EBUSY|ENOTEMPTY)/i;

/** True when a worktree-removal stderr carries an OS file-lock signature. */
export function isWorktreeLockFailure(stderr) {
  return WORKTREE_LOCK_RE.test(stderr ?? '');
}

export function validateStoryId(storyId) {
  const n =
    typeof storyId === 'number' ? storyId : Number.parseInt(storyId, 10);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`WorktreeManager: invalid storyId: ${storyId}`);
  }
  return n;
}

export function validateBranch(branch) {
  if (!isStoryBranch(branch)) {
    throw new Error(
      `WorktreeManager: branch must match /^story-\\d+$/, got: ${branch}`,
    );
  }
  return branch;
}
