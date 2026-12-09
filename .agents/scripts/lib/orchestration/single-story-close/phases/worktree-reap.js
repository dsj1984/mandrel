/**
 * phases/worktree-reap.js — best-effort reap of the per-Story worktree, run
 * only by the post-land tail. `reap` refuses by RETURNING
 * `{ removed: false }`, so report what happened, not that nothing threw.
 */

import { gitSpawn as defaultGitSpawn } from '../../../git-utils.js';
import { Logger } from '../../../Logger.js';
import { WorktreeManager as DefaultWorktreeManager } from '../../../worktree-manager.js';

function skippedOutcome(worktreePath) {
  const reason = worktreePath ? 'reap-disabled' : 'no-worktree';
  return { removed: false, skipped: true, reason };
}

function reapOutcome(result) {
  const removed = result?.removed === true;
  return {
    removed,
    skipped: result?.skipped === true,
    reason: result?.reason ?? null,
  };
}

function failedOutcome(err) {
  const reason = String(err?.message ?? err);
  Logger.error(`[worktree-reap] ⚠️ Failed to reap worktree: ${reason}`);
  return { removed: false, skipped: false, reason };
}

function reportHostOwned(_outcome, { worktreePath, progress }) {
  progress(
    'WORKTREE',
    `↩️  ${worktreePath} is host-owned — left in place, detached at the base tip.`,
  );
}

function reportReap(outcome, args) {
  if (outcome.removed) {
    args.progress('WORKTREE', `🧹 Reaped worktree for story-${args.storyId}.`);
    return;
  }
  (outcome.skipped ? reportHostOwned : reportRefused)(outcome, args);
}

function reportRefused(outcome, { storyId, worktreePath, progress }) {
  progress(
    'WORKTREE',
    `⚠️ Worktree for story-${storyId} not reaped (${outcome.reason ?? 'unknown reason'}) — ` +
      `${worktreePath} left in place for the next sweep.`,
  );
}

function createManager({ WorktreeManager, cwd, wtIsolation, progress }) {
  return new WorktreeManager({
    repoRoot: cwd,
    config: wtIsolation,
    logger: {
      info: (m) => progress('WORKTREE', m),
      warn: (m) => progress('WORKTREE', `⚠️ ${m}`),
      error: (m) => Logger.error(`[worktree-reap] ${m}`),
    },
  });
}

/**
 * A clean host-owned checkout stays where the host put it, detached at the
 * base tip so the merged `story-<id>` branch can still be deleted.
 */
function detachHostCheckout({ worktreePath, baseBranch = 'main', gitSpawn }) {
  const spawn = gitSpawn ?? defaultGitSpawn;
  const detached = [`origin/${baseBranch}`, baseBranch].some(
    (ref) => spawn(worktreePath, 'checkout', '--detach', ref).status === 0,
  );
  return {
    removed: false,
    skipped: detached,
    reason: detached ? 'host-owned' : 'host-owned: detach failed',
  };
}

function settle(reaped, args) {
  return reaped.reason === 'host-owned' ? detachHostCheckout(args) : reaped;
}

async function reapNow(args) {
  const wm = createManager(args);
  // NO base ref: a squash merge never makes the branch reachable from the
  // base. Safe because the work is merged; a dirty tree is still refused.
  const outcome = settle(reapOutcome(await wm.reap(args.storyId)), args);
  reportReap(outcome, args);
  return outcome;
}

/**
 * `skipped`: nothing to do (no worktree, reap disabled, isolation off).
 *
 * @returns {Promise<{ removed: boolean, skipped: boolean, reason: string|null }>}
 */
export function reapWorktreePhase({
  WorktreeManager = DefaultWorktreeManager,
  ...args
}) {
  if (!args.worktreePath || args.wtIsolation?.reapOnSuccess === false) {
    return Promise.resolve(skippedOutcome(args.worktreePath));
  }
  return reapNow({ ...args, WorktreeManager }).catch(failedOutcome);
}
