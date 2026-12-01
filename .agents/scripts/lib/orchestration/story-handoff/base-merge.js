/** The base-merge stage: merge `origin/<base>` so every check scores the pushed tree. */

import { handoffRerunSkip } from '../../git/base-sync-probe.js';
import { reviewAtMerge } from './review.js';
import { blocked, fixRequired, headSha, ran, skipped } from './shared.js';

/** A baseline-only conflict the shared sync resolved is named. */
function mergedDetail(sync, baseBranch) {
  const resolved = sync.resolvedBaselineFiles ?? [];
  const suffix =
    resolved.length > 0
      ? `; baseline-only conflict resolved to the base: ${resolved.join(', ')}`
      : '';
  return `${sync.kind} from origin/${baseBranch}${suffix}`;
}

/** @param {object} ctx @returns {Promise<StepResult>} */
export async function stepBaseMerge(ctx) {
  const name = 'base-merge';
  const skip = await handoffRerunSkip(ctx);
  if (skip) {
    reviewAtMerge(ctx);
    return skipped(name, skip);
  }
  const sync = await ctx.syncFromBase({
    cwd: ctx.cwd,
    baseBranch: ctx.baseBranch,
    log: ctx.progress,
    sleepFn: ctx.retrySleep,
  });
  if (sync.synced) {
    ctx.state.baseMergeSettled = true;
    ctx.head = headSha(ctx) ?? ctx.head;
    reviewAtMerge(ctx);
    return sync.kind === 'noop-already-current'
      ? skipped(name, `origin/${ctx.baseBranch} already merged`)
      : ran(name, mergedDetail(sync, ctx.baseBranch));
  }
  if (sync.kind === 'merge-driver-missing') {
    return blocked(name, 'merge-driver-unregistered', sync.stderr);
  }
  if (sync.kind === 'fetch-failed') {
    return blocked(
      name,
      'base-branch-unconfirmed',
      `could not fetch origin/${ctx.baseBranch}: ${sync.stderr}`.trim(),
    );
  }
  if (sync.kind === 'conflict') {
    return fixRequired(
      name,
      `merging origin/${ctx.baseBranch} conflicts; the merge was aborted, so the tree is clean — merge it yourself, resolve, commit, re-run`,
      { conflictFiles: sync.conflictFiles, cause: 'base-merge-conflict' },
    );
  }
  return fixRequired(name, `merge failed: ${sync.stderr}`.trim(), {
    cause: 'base-merge-failed',
  });
}
