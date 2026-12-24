/**
 * phases/push.js — push the Story branch to origin.
 *
 * `git push` exits 0 only once origin accepted the ref, so the throw is the
 * origin assertion every later phase depends on. It runs from the worktree:
 * `core.hooksPath` is relative, so the invocation directory decides which
 * tree `pre-push` measures (the main checkout gave false greens). With no
 * worktree, the main checkout is the pushed tree.
 * A no-op push still starts `pre-push`, so origin already at the tip skips.
 * No push bypasses the hook. One of a tree close checked, or left to CI, tells
 * it so with the marker the handoff's push sets, `MANDREL_HANDOFF_STEP=push`.
 */

import { remoteBranchSha } from '../../../git-branch-lifecycle.js';
import {
  gitSpawn as defaultGitSpawn,
  gitSyncWithEnv as defaultGitSyncWithEnv,
} from '../../../git-utils.js';

function localTip(cwd, branch, gitSpawn) {
  const res = gitSpawn(cwd, 'rev-parse', `refs/heads/${branch}`);
  return res?.status === 0 ? `${res.stdout ?? ''}`.trim() || null : null;
}

function originAtLocalTip(cwd, branch, gitSpawn) {
  try {
    const sha = localTip(cwd, branch, gitSpawn);
    const remote = sha && remoteBranchSha(cwd, branch, gitSpawn);
    return Boolean(remote?.reachable && remote.sha === sha);
  } catch {
    return false;
  }
}

/** Unmarked also strips an inherited marker, so the whole hook runs. */
const hookEnv = (treeSettled) => ({
  MANDREL_HANDOFF_STEP: treeSettled ? 'push' : undefined,
});

function push(cwd, storyBranch, { env, gitSyncWithEnv, progress }) {
  progress('GIT', `Pushing ${storyBranch} to origin...`);
  try {
    gitSyncWithEnv(env, cwd, 'push', '-u', 'origin', storyBranch);
    progress('GIT', `✅ Pushed ${storyBranch}.`);
  } catch (err) {
    throw new Error(
      `[single-story-close] git push failed for ${storyBranch}: ${err?.message ?? err}`,
    );
  }
  return { outcome: 'pushed' };
}

function settlePush({
  pushCwd,
  storyBranch,
  skipValidation,
  treeSettled,
  ...git
}) {
  if (skipValidation || !originAtLocalTip(pushCwd, storyBranch, git.gitSpawn)) {
    // Under `--skip-validation`, `pre-push` is the only gate.
    const env = hookEnv(treeSettled && !skipValidation);
    return push(pushCwd, storyBranch, { ...git, env });
  }
  git.progress(
    'GIT',
    `⏭  origin/${storyBranch} already at HEAD — push skipped.`,
  );
  return { outcome: 'skipped-already-at-head' };
}

/**
 * @param {{
 *   cwd: string,
 *   worktreePath?: string|null,
 *   storyBranch: string,
 *   skipValidation?: boolean,
 *   treeSettled?: boolean,
 *   gitSyncWithEnv?: typeof defaultGitSyncWithEnv,
 *   gitSpawn?: typeof defaultGitSpawn,
 *   progress: (tag: string, msg: string) => void,
 * }} args `treeSettled`: close's gates passed on this tree, or it was left to
 *   the base branch's required checks.
 * @returns {{ outcome: 'pushed'|'skipped-already-at-head' }}
 */
export function pushStoryBranch({
  cwd,
  worktreePath = null,
  storyBranch,
  skipValidation = false,
  treeSettled = false,
  gitSyncWithEnv = defaultGitSyncWithEnv,
  gitSpawn = defaultGitSpawn,
  progress,
}) {
  return settlePush({
    pushCwd: worktreePath ?? cwd,
    storyBranch,
    skipValidation,
    treeSettled,
    gitSyncWithEnv,
    gitSpawn,
    progress,
  });
}
