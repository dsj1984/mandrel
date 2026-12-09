/**
 * The one place a Story's checkout is located. Path shape is never
 * consulted for an existing checkout: git allows a branch in one worktree
 * only, so the worktree on `story-<id>` is the Story's wherever it lives.
 */

import path from 'node:path';
import {
  managedStoryPath,
  resolveWorktreeRoot,
} from '../config/worktree-root.js';
import { isStoryBranch } from '../git-utils.js';
import { canonicalPath } from './canonical-path.js';
import {
  findStoryRecord,
  parseWorktreePorcelain,
  samePath,
} from './inspector.js';
import { worktreeOwner } from './ownership.js';

export { findStoryRecord };

export const WORKTREE_PATH_ENV = 'MANDREL_WORKTREE_PATH';

/** `git worktree list --porcelain` of the main checkout; `[]` on failure. */
export function listRegistered(mainRoot, git) {
  const res = git.gitSpawn(mainRoot, 'worktree', 'list', '--porcelain');
  return res.status === 0 ? parseWorktreePorcelain(res.stdout ?? '') : [];
}

function reachableFromBase(dir, baseBranch, git) {
  return [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`].some(
    (ref) =>
      git.gitSpawn(dir, 'merge-base', '--is-ancestor', 'HEAD', ref).status ===
      0,
  );
}

/**
 * The registered record for `checkout` when it may be adopted for a Story,
 * else the failed check. `records[0]` is the main checkout, as git lists it.
 *
 * @param {{ records: object[], baseBranch: string, git: { gitSpawn: Function }, platform: NodeJS.Platform }} opts
 * @returns {{ record: object } | { problem: string }}
 */
export function checkAdoptable(
  checkout,
  { records, baseBranch, git, platform },
) {
  const actual = canonicalPath(checkout);
  const index = records.findIndex((r) =>
    samePath(canonicalPath(r.path), actual, platform),
  );
  if (index === -1) {
    return { problem: 'not a linked worktree of this repository' };
  }
  if (index === 0) return { problem: 'is the main checkout' };
  const record = records[index];
  const status = git.gitSpawn(record.path, 'status', '--porcelain');
  if (status.status !== 0 || (status.stdout ?? '').trim() !== '') {
    return { problem: 'has uncommitted changes' };
  }
  if (isStoryBranch(record.branch)) {
    return { problem: `is already on ${record.branch}` };
  }
  if (!reachableFromBase(record.path, baseBranch, git)) {
    return { problem: `carries commits not reachable from ${baseBranch}` };
  }
  return { record };
}

function sessionToplevel(sessionCwd, git) {
  const res = git.gitSpawn(sessionCwd, 'rev-parse', '--show-toplevel');
  const top = (res.stdout ?? '').trim();
  return res.status === 0 && top ? top : null;
}

function adoptCandidate({ env, sessionCwd, adoptOpts, git }) {
  const explicit = env?.[WORKTREE_PATH_ENV];
  if (explicit) {
    const verdict = checkAdoptable(path.resolve(explicit), adoptOpts);
    if (verdict.problem) {
      throw new Error(
        `${WORKTREE_PATH_ENV}=${explicit} cannot be adopted: ${verdict.problem}`,
      );
    }
    return verdict.record;
  }
  const session = sessionCwd ? sessionToplevel(sessionCwd, git) : null;
  return session ? (checkAdoptable(session, adoptOpts).record ?? null) : null;
}

/**
 * Decide, without mutating anything, which checkout a Story runs in.
 * `locate` stops at a registered match (else `null`); `create` falls through
 * to a new managed worktree; `init` (init only) first tries an explicit
 * `MANDREL_WORKTREE_PATH`, which fails closed, then the session checkout.
 *
 * @param {{
 *   mainRoot: string, storyId: number, mode?: 'locate'|'create'|'init',
 *   config?: object, managed?: { root: string, external: boolean },
 *   env?: NodeJS.ProcessEnv, sessionCwd?: string|null, baseBranch?: string,
 *   git: { gitSpawn: Function }, platform?: NodeJS.Platform, records?: object[],
 * }} opts
 * @returns {{ path: string, owner: 'mandrel'|'host', source: 'registered'|'adopted'|'created' }|null}
 */
export function resolveStoryCheckout({
  mainRoot,
  storyId,
  mode = 'create',
  config,
  managed,
  env = process.env,
  sessionCwd = null,
  baseBranch = 'main',
  git,
  platform = process.platform,
  records,
}) {
  const all = records ?? listRegistered(mainRoot, git);
  const root = managed ?? resolveWorktreeRoot({ mainRoot, config, env });
  const registered = findStoryRecord(all, storyId);
  if (registered) {
    const owner = worktreeOwner(registered, {
      mainRoot,
      managed: root,
      platform,
    });
    return { path: registered.path, owner, source: 'registered' };
  }
  if (mode === 'locate') return null;
  if (mode === 'init') {
    const adoptOpts = { records: all, baseBranch, git, platform };
    const adopted = adoptCandidate({ env, sessionCwd, adoptOpts, git });
    if (adopted)
      return { path: adopted.path, owner: 'host', source: 'adopted' };
  }
  return {
    path: managedStoryPath({ mainRoot, managed: root, storyId }),
    owner: 'mandrel',
    source: 'created',
  };
}
