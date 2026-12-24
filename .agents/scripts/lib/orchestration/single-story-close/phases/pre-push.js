import { Logger } from '../../../Logger.js';
import { runBaseSyncPhase } from './base-sync.js';
import { runBranchCheckPhase } from './branch-check.js';
import { runWrongTreeGuardPhase } from './wrong-tree-guard.js';

const progress = Logger.createProgress('single-story-close', { stderr: true });

async function runSyncStep(ctx, deps) {
  const { options, worktreePath, baseBranch, storyBranch, storyId, setPhase } =
    ctx;
  if (options.skipSync) {
    progress('SYNC', '⏭ Skipped (--skip-sync).');
    return null;
  }
  setPhase('base-sync');
  return runBaseSyncPhase({
    cwd: options.cwd,
    worktreePath,
    baseBranch,
    baseConfirmed: ctx.baseConfirmed,
    storyBranch,
    storyId,
    provider: deps.provider,
    injectedSync: deps.sync,
    progress,
  });
}

const SKIPPED = Object.freeze({
  gates: null,
  lockWait: null,
  suiteTimings: null,
  pending: false,
  coverageDeferred: null,
});

/**
 * wrong-tree guard → base-sync → branch check. The check comes last, so the
 * tree it vouches for is the pushed tree, base-sync's merge commit included.
 *
 * @returns {Promise<import('./branch-check.js').BranchCheck>} `gates` is null
 *   when validation was skipped or `pending` on a full-suite lock wait.
 */
export async function runPrePushPhases(ctx, deps) {
  const { options, worktreePath, baseBranch, storyBranch, storyId, setPhase } =
    ctx;
  const { cwd } = options;
  setPhase('wrong-tree-guard');
  await runWrongTreeGuardPhase({
    cwd,
    worktreePath,
    baseBranch,
    storyId,
    provider: deps.provider,
    progress,
    gitSpawn: deps.gitSpawn,
  });
  ctx.baseSync = await runSyncStep(ctx, deps);
  if (options.skipValidation) {
    progress('VALIDATE', '⏭ Skipped (--skip-validation).');
    return SKIPPED;
  }
  setPhase('close-validation');
  const workCwd = worktreePath ?? cwd;
  const checked = await runBranchCheckPhase({
    cwd: workCwd,
    storyId,
    storyBranch,
    baseBranch,
    config: deps.resolveWorktreeConfig(workCwd),
    baseSync: ctx.baseSync,
    gh: deps.gh,
    gitSpawn: deps.git.gitSpawn,
    provider: deps.provider,
    runHandoff: deps.runHandoff,
    reviewOverridden: Boolean(options.overrideReviewBlock),
    onRevalidation: ctx.setRevalidation,
    progress,
  });
  ctx.setObservedGates(checked.gates);
  return checked;
}
