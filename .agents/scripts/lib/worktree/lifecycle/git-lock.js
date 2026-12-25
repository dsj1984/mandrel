/**
 * `git worktree lock`: the operator's word that a worktree stays. Read from
 * the `locked` line of `git worktree list --porcelain`, never from an error
 * text, which git translates. An operating system file lock is something
 * else: see `isWorktreeLockFailure` in `shared.js`.
 */

import { canonicalPath } from '../canonical-path.js';
import {
  isInsideWorktree,
  parseWorktreePorcelain,
  samePath,
} from '../inspector.js';

function describeGitLock(record, isTarget) {
  const what = isTarget
    ? 'locked with git worktree lock'
    : 'holds a worktree locked with git worktree lock';
  // One line: the reason is free text and lands in logs and a table.
  const why = (record.lockReason ?? '').replace(/\s+/g, ' ').trim();
  return `${what}${why ? ` (reason: ${why})` : ''} — unlock it with: git worktree unlock "${record.path}"`;
}

/**
 * Why deleting `wtPath` would break a git lock, or `null`. A locked worktree
 * nested below `wtPath` counts: deleting the folder would take it along.
 *
 * @param {ReturnType<typeof parseWorktreePorcelain>} records
 * @param {string} wtPath
 * @param {NodeJS.Platform} [platform]
 * @returns {string|null}
 */
export function gitLockReason(records, wtPath, platform = process.platform) {
  const locked = records.filter((r) => r.locked);
  if (locked.length === 0) return null;
  const target = canonicalPath(wtPath);
  const isTarget = (r) => samePath(canonicalPath(r.path), target, platform);
  const own = locked.find(isTarget);
  if (own) return describeGitLock(own, true);
  const nested = locked.find((r) =>
    isInsideWorktree(canonicalPath(r.path), target, platform),
  );
  return nested ? describeGitLock(nested, false) : null;
}

/**
 * {@link gitLockReason} on git's record as it is now, for the moment of a
 * removal. When git cannot answer, the worktree is kept.
 *
 * @param {{ git: { gitSpawn: Function }, repoRoot: string, platform?: NodeJS.Platform }} ctx
 * @param {string} wtPath
 * @returns {string|null}
 */
export function currentGitLockReason({ git, repoRoot, platform }, wtPath) {
  const res = git.gitSpawn(repoRoot, 'worktree', 'list', '--porcelain');
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim() || 'unknown';
    return `kept because git could not say whether it is locked: git worktree list failed: ${detail}`;
  }
  return gitLockReason(
    parseWorktreePorcelain(res.stdout ?? ''),
    wtPath,
    platform,
  );
}
