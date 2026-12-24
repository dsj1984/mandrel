/**
 * Whether a tree's local state permits removal: missing path, dirty tree,
 * detached HEAD. A git probe that fails refuses.
 */

import fs from 'node:fs';
import { readTreeStatus } from '../removal-guards.js';

/**
 * `path-missing` is safe: nothing on disk needs cleanup.
 *
 * @returns {{ safe: boolean, reason?: string }}
 */
export function checkLocalSafety(ctx, wtPath) {
  if (!fs.existsSync(wtPath)) {
    return { safe: true, reason: 'path-missing' };
  }
  const dirty = checkWorktreeDirty(ctx, wtPath);
  return dirty.safe ? checkOnBranch(ctx, wtPath) : dirty;
}

/** @returns {{ safe: boolean, reason?: string }} */
export function checkWorktreeDirty(ctx, wtPath) {
  const status = readTreeStatus(wtPath, ctx.git.gitSpawn);
  if (!status.ok) return { safe: false, reason: status.reason };
  return status.dirty
    ? { safe: false, reason: 'uncommitted-changes' }
    : { safe: true };
}

/**
 * A detached HEAD refuses: no branch would keep its commits.
 *
 * @returns {{ safe: boolean, reason?: string }}
 */
export function checkOnBranch(ctx, wtPath) {
  const headRes = ctx.git.gitSpawn(wtPath, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (headRes.status !== 0) {
    return { safe: false, reason: `rev-parse-failed: ${headRes.stderr}` };
  }
  return headRes.stdout === 'HEAD'
    ? { safe: false, reason: 'detached-head' }
    : { safe: true };
}
