/** The base-merge stage: merge `origin/<base>` so every check scores the pushed tree. */

import { containedBase, handoffRerunSkip } from '../../git/base-sync-probe.js';
import { moveHead } from './results.js';
import { blocked, fixRequired, ran, skipped } from './shared.js';

function mergedDetail(sync, baseBranch) {
  const resolved = sync.resolvedBaselineFiles ?? [];
  const suffix =
    resolved.length > 0
      ? `; baseline-only conflict resolved to the base: ${resolved.join(', ')}`
      : '';
  return `${sync.kind} from origin/${baseBranch}${suffix}`;
}

export async function stepBaseMerge(ctx) {
  const name = 'base-merge';
  if (ctx.baseSync) return skipped(name, 'close has already synced the base');
  const skip = await handoffRerunSkip(ctx);
  if (skip) return skipped(name, skip);
  const sync = await ctx.syncFromBase({
    cwd: ctx.cwd,
    baseBranch: ctx.baseBranch,
    log: ctx.progress,
    sleepFn: ctx.retrySleep,
  });
  if (sync.synced) {
    ctx.state.baseMergeSettled = true;
    moveHead(ctx);
    ctx.baselineRef = containedBase({
      cwd: ctx.cwd,
      baseBranch: ctx.baseBranch,
      gitSpawn: ctx.git,
    });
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
