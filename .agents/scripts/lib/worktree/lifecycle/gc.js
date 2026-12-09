/**
 * Sweep abandoned worktrees: enumerate every worktree git knows about on a
 * `story-<id>` branch (or marked with a Story id), drop the ones in
 * `openStoryIds`, and forward each candidate to `reap`, which applies the
 * ownership invariant. Never touches state outside `ctx`.
 */

import { parseStoryBranch } from '../../git-utils.js';
import { readOwnership } from '../ownership.js';
import { reap } from './reap.js';
import { list } from './registry-sync.js';
import { validateStoryId } from './shared.js';

function storyIdOf(wt) {
  return parseStoryBranch(wt.branch) ?? readOwnership(wt.path)?.storyId ?? null;
}

export async function gc(ctx, openStoryIds, opts = {}) {
  const open = new Set((openStoryIds ?? []).map((x) => validateStoryId(x)));
  const worktrees = await list(ctx);
  const reaped = [];
  const skipped = [];

  for (const wt of worktrees) {
    const id = storyIdOf(wt);
    if (id === null) continue;
    if (open.has(id)) continue;

    const result = await reap(ctx, id, {
      epicBranch: opts.epicBranch ?? null,
      worktrees,
      discardAfterMerge: opts.discardAfterMerge,
    });
    if (result.removed) {
      reaped.push({
        storyId: id,
        path: wt.path,
        ...(result.discardedPaths
          ? { discardedPaths: result.discardedPaths }
          : {}),
      });
    } else {
      skipped.push({
        storyId: id,
        path: wt.path,
        reason: result.reason ?? 'unknown',
      });
    }
  }

  return { reaped, skipped };
}
