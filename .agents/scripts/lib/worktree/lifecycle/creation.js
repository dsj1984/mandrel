/**
 * `ensure` — idempotently provision the Story's checkout on `branch`: reuse
 * the worktree registered on it wherever it lives, adopt the session
 * checkout in place (init only), or create one under the managed root.
 * Cross-cutting work (workspace bootstrap, Windows long-path warning) is
 * supplied via callbacks on `ctx` so this submodule never reaches into
 * `WorktreeManager` instance state directly.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  applyNodeModulesStrategy,
  installDependencies,
  probeReusedInstall,
} from '../node-modules-strategy.js';
import { writeOwnership } from '../ownership.js';
import { resolveStoryCheckout } from '../resolve-checkout.js';
import { removePendingCleanup } from './pending-cleanup.js';
import {
  findByPath,
  getWorktreeList,
  invalidateWorktreeCache,
} from './registry-sync.js';
import { validateBranch, validateStoryId } from './shared.js';

function phaseFn(ctx) {
  // Invoked even on reuse so story-init's phase timer records non-null
  // `worktree-create`/`bootstrap`/`install` entries; reuse yields near-zero
  // rows, which is the correct observability signal.
  return (name) => {
    if (typeof ctx.onPhase === 'function') ctx.onPhase(name);
  };
}

/**
 * Reuse must not blindly skip the install: a prior failed or interrupted
 * install would never be retried. Probe, and on a failed probe install.
 */
function reuseInstallStatus(ctx, wtPath) {
  const strategy = ctx.config?.nodeModulesStrategy ?? 'per-worktree';
  const probe = probeReusedInstall(strategy, wtPath);
  if (probe.status !== 'failed') return probe;
  ctx.logger.warn(
    `worktree.reuse install probe failed (${probe.reason}) — retrying install in ${wtPath}`,
  );
  // `ctx.installDependencies` is a test-injection seam.
  return (ctx.installDependencies ?? installDependencies)(ctx, wtPath);
}

/**
 * Best-effort: an unmarked tree at its managed path is still Mandrel's, and
 * an unmarked adopted tree reads as the host's, so a failed write never
 * widens what Mandrel may remove.
 */
function markOwner(ctx, wtPath, record) {
  try {
    writeOwnership(wtPath, record);
  } catch (err) {
    ctx.logger.info(`worktree.ownership not recorded: ${err.message}`);
  }
}

/**
 * Bootstrap a checkout that has just been placed on the Story branch. A
 * checkout without hooks accepts commits no gate ever sees, so hooks are
 * materialized for every created or adopted tree and a failure throws.
 */
function bootstrap(ctx, wtPath, phase, { reuseInstall }) {
  if (ctx.platform === 'win32') {
    ctx.git.gitSpawn(wtPath, 'config', '--local', 'core.longpaths', 'true');
  }
  if (!reuseInstall) applyNodeModulesStrategy(ctx, wtPath);
  phase('bootstrap');
  ctx.copyBootstrapFiles(wtPath);
  ctx.provisionGitHooks(wtPath);
  phase('install');
  return reuseInstall
    ? reuseInstallStatus(ctx, wtPath)
    : installDependencies(ctx, wtPath);
}

function branchExists(ctx, br) {
  return (
    ctx.git.gitSpawn(
      ctx.repoRoot,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${br}`,
    ).status === 0
  );
}

/**
 * A row left by an earlier failed removal makes the next sweep delete this
 * Story's checkout and branch, so it goes before the checkout is used. A
 * failure throws: init is safe to re-run, a deleted tree is not recoverable.
 */
function dropPendingRow(ctx, id) {
  removePendingCleanup(ctx.worktreeRoot, id);
}

function reuse(ctx, wtPath, id, owner, phase) {
  dropPendingRow(ctx, id);
  phase('worktree-create');
  phase('bootstrap');
  phase('install');
  return {
    path: wtPath,
    created: false,
    owner,
    source: 'registered',
    installStatus: reuseInstallStatus(ctx, wtPath),
  };
}

function adopt(ctx, wtPath, id, br, phase) {
  phase('worktree-create');
  const args = branchExists(ctx, br) ? [br] : ['-b', br];
  const res = ctx.git.gitSpawn(wtPath, 'checkout', ...args);
  if (res.status !== 0) {
    throw new Error(
      `WorktreeManager: could not check out ${br} in ${wtPath}: ${res.stderr || res.stdout || ''}`,
    );
  }
  dropPendingRow(ctx, id);
  invalidateWorktreeCache(ctx);
  markOwner(ctx, wtPath, { owner: 'host', storyId: id });
  const installStatus = bootstrap(ctx, wtPath, phase, {
    reuseInstall: fs.existsSync(path.join(wtPath, 'node_modules')),
  });
  ctx.logger.info(`worktree.adopted storyId=${id} path=${wtPath}`);
  return {
    path: wtPath,
    created: false,
    owner: 'host',
    source: 'adopted',
    installStatus,
  };
}

function addWorktree(ctx, wtPath, id, br) {
  const addArgs = branchExists(ctx, br)
    ? ['worktree', 'add', wtPath, br]
    : ['worktree', 'add', '-b', br, wtPath];
  const res = ctx.git.gitSpawn(ctx.repoRoot, ...addArgs);
  if (res.status === 0) return null;
  const stderr = res.stderr || res.stdout || '';
  if (/already (exists|checked out)/.test(stderr) && findByPath(ctx, wtPath)) {
    ctx.logger.info(
      `worktree.ensure race: worktree appeared concurrently for story-${id}, reusing`,
    );
    return 'raced';
  }
  throw new Error(
    `WorktreeManager: git worktree add failed for story-${id}: ${stderr}`,
  );
}

function create(ctx, wtPath, id, br, phase) {
  const existing = findByPath(ctx, wtPath);
  if (existing) {
    if (existing.branch && existing.branch !== br) {
      throw new Error(
        `WorktreeManager: worktree at ${wtPath} is on branch ${existing.branch}, expected ${br}`,
      );
    }
    return reuse(ctx, wtPath, id, 'mandrel', phase);
  }
  if (fs.existsSync(wtPath)) {
    throw new Error(
      `WorktreeManager: ${wtPath} exists but is not a registered worktree of this repository`,
    );
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const windowsPathWarning = ctx.maybeWarnWindowsPath(wtPath);
  phase('worktree-create');
  dropPendingRow(ctx, id);
  if (addWorktree(ctx, wtPath, id, br) === 'raced') {
    return {
      path: wtPath,
      created: false,
      owner: 'mandrel',
      source: 'registered',
      installStatus: reuseInstallStatus(ctx, wtPath),
    };
  }
  invalidateWorktreeCache(ctx);
  markOwner(ctx, wtPath, { owner: 'mandrel', storyId: id });
  const installStatus = bootstrap(ctx, wtPath, phase, { reuseInstall: false });
  ctx.logger.info(`worktree.created storyId=${id} path=${wtPath}`);
  return {
    path: wtPath,
    created: true,
    owner: 'mandrel',
    source: 'created',
    installStatus,
    ...(windowsPathWarning ? { windowsPathWarning } : {}),
  };
}

/**
 * @param {{ adopt?: boolean, sessionCwd?: string|null, baseBranch?: string }} [opts]
 * @returns {Promise<{ path: string, created: boolean, owner: 'mandrel'|'host',
 *   source: 'registered'|'adopted'|'created', installStatus: object }>}
 */
export async function ensure(ctx, storyId, branch, opts = {}) {
  const id = validateStoryId(storyId);
  const br = validateBranch(branch);
  if (br !== `story-${id}`) {
    throw new Error(
      `WorktreeManager: branch ${br} does not match storyId ${id}`,
    );
  }
  const phase = phaseFn(ctx);
  const target = resolveStoryCheckout({
    mainRoot: ctx.repoRoot,
    storyId: id,
    mode: opts.adopt ? 'init' : 'create',
    managed: ctx.managed ?? { root: ctx.worktreeRoot, external: false },
    env: ctx.env ?? process.env,
    sessionCwd: opts.sessionCwd ?? null,
    baseBranch: opts.baseBranch ?? 'main',
    git: ctx.git,
    platform: ctx.platform,
    records: getWorktreeList(ctx),
  });
  if (target.source === 'registered') {
    return reuse(ctx, target.path, id, target.owner, phase);
  }
  if (target.source === 'adopted')
    return adopt(ctx, target.path, id, br, phase);
  return create(ctx, target.path, id, br, phase);
}
