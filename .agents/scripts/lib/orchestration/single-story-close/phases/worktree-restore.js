/**
 * phases/worktree-restore.js — the Story worktree a close or a `--wait`
 * resume runs in, recreated from `story-<id>` when missing. Never falls back
 * to the main checkout while isolation is enabled.
 */

import nodeFs from 'node:fs';

import { resolveWorktreeEnabled } from '../../../config/runtime.js';
import { gitSpawn as defaultGitSpawn } from '../../../git-utils.js';
import { Logger } from '../../../Logger.js';
import {
  findStoryRecord,
  listRegistered,
} from '../../../worktree/resolve-checkout.js';
import { WorktreeManager as DefaultWorktreeManager } from '../../../worktree-manager.js';
import { catchUpWithOrigin } from './story-branch-catch-up.js';

/**
 * The checkout registered on `story-<id>` wherever it lives, when it is on
 * disk; `null` otherwise. `cwd` is the MAIN checkout.
 */
export function existingWorktreePath({
  cwd,
  storyId,
  gitSpawn = defaultGitSpawn,
  existsSync = nodeFs.existsSync,
}) {
  const record = findStoryRecord(listRegistered(cwd, { gitSpawn }), storyId);
  return record && existsSync(record.path) ? record.path : null;
}

/** Fetch `story-<id>` from origin when no local ref exists; throws on failure. */
function ensureLocalStoryRef({ cwd, storyBranch, gitSpawn, progress }) {
  const local = gitSpawn(
    cwd,
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${storyBranch}`,
  );
  if (local.status === 0) return;
  progress('WORKTREE', `Fetching origin ${storyBranch} (no local ref)...`);
  const fetched = gitSpawn(
    cwd,
    'fetch',
    'origin',
    `${storyBranch}:${storyBranch}`,
  );
  if (fetched.status !== 0) {
    throw new Error(
      `[worktree-restore] cannot recreate the ${storyBranch} worktree: no local ref, ` +
        `and \`git fetch origin ${storyBranch}\` failed: ${String(fetched.stderr ?? '').trim() || '(no stderr)'}`,
    );
  }
}

function createManager({ WorktreeManager, cwd, wtIsolation, progress }) {
  return new WorktreeManager({
    repoRoot: cwd,
    config: wtIsolation,
    logger: {
      info: (m) => progress('WORKTREE', m),
      warn: (m) => progress('WORKTREE', `⚠️ ${m}`),
      error: (m) => Logger.error(`[worktree-restore] ${m}`),
    },
  });
}

/**
 * A deleted-but-registered worktree makes `ensure` take its reuse branch and
 * return a path that is not there, so the stale entry is pruned first.
 */
async function ensureFresh(args) {
  const wm = createManager(args);
  await wm.prune();
  return await wm.ensure(args.storyId, args.storyBranch);
}

function onDisk(ensured, existsSync = nodeFs.existsSync) {
  return Boolean(ensured?.path) && existsSync(ensured.path);
}

function notRecreated(storyBranch, ensured) {
  return new Error(
    `[worktree-restore] worktree isolation is enabled but the ${storyBranch} worktree ` +
      `could not be recreated (${ensured?.reason ?? 'no path on disk'}) — refusing to run in the main checkout.`,
  );
}

async function recreateWorktree(args) {
  const { storyBranch, progress } = args;
  ensureLocalStoryRef(args);
  const ensured = await ensureFresh(args);
  if (!onDisk(ensured, args.existsSync))
    throw notRecreated(storyBranch, ensured);
  progress(
    'WORKTREE',
    `♻️  Recreated the missing ${storyBranch} worktree at ${ensured.path}.`,
  );
  return ensured.path;
}

/**
 * The existing worktree, a recreated one, or `null` when isolation is off
 * and none exists. `cwd` is the MAIN checkout.
 *
 * @returns {Promise<string|null>}
 */
export async function resolveStoryWorktree({
  gitSpawn = defaultGitSpawn,
  WorktreeManager = DefaultWorktreeManager,
  existsSync,
  env = process.env,
  ...args
}) {
  const wtIsolation = args.config?.delivery?.worktreeIsolation;
  const existing = existingWorktreePath({
    cwd: args.cwd,
    storyId: args.storyId,
    gitSpawn,
    ...(existsSync ? { existsSync } : {}),
  });
  if (!existing && !resolveWorktreeEnabled({ config: args.config }, env)) {
    return null;
  }
  const worktreePath =
    existing ??
    (await recreateWorktree({
      ...args,
      wtIsolation,
      gitSpawn,
      WorktreeManager,
      ...(existsSync ? { existsSync } : {}),
    }));
  return catchUpWithOrigin({ ...args, worktreePath, gitSpawn });
}
