/**
 * WorktreeManager — the single authority over per-story git worktrees, a
 * facade over `lib/worktree/*`. No other script may call `git worktree`.
 * The managed root is validated, never required to sit inside `repoRoot`,
 * and callers cannot request force removal.
 */

import path from 'node:path';
import {
  managedProjectDir,
  resolveWorktreeRoot,
} from './config/worktree-root.js';
import * as defaultGit from './git-utils.js';
import { Logger } from './Logger.js';
import { DEFAULT_WORKSPACE_FILES } from './workspace-provisioner.js';
import { copyBootstrapFiles } from './worktree/bootstrapper.js';
import { materializeGitHooks } from './worktree/git-hooks.js';
import {
  isInsideWorktree,
  maybeWarnWindowsPath,
  parseWorktreePorcelain,
  samePath,
} from './worktree/inspector.js';
import {
  ensure,
  gc,
  isSafeToRemove,
  list,
  pathFor,
  prune,
  reap,
  sweepStaleLocks,
} from './worktree/lifecycle-manager.js';

export {
  readOwnership,
  removalRefusal,
  worktreeOwner,
  writeOwnership,
} from './worktree/ownership.js';
export {
  checkAdoptable,
  findStoryRecord,
  listRegistered,
  resolveStoryCheckout,
  WORKTREE_PATH_ENV,
} from './worktree/resolve-checkout.js';
export { isInsideWorktree, parseWorktreePorcelain, samePath };

export class WorktreeManager {
  /**
   * @param {object} opts
   * @param {object} [opts.config]        Resolved `orchestration.worktreeIsolation` config.
   * @param {object} [opts.git]           Injected `{ gitSync, gitSpawn }`.
   * @param {NodeJS.Platform} [opts.platform]
   * @param {(phase: 'worktree-create'|'bootstrap'|'install') => void} [opts.onPhase]
   *   Fired before each `ensure()` phase, for wall-clock attribution.
   * @param {NodeJS.ProcessEnv} [opts.env] Source of `MANDREL_WORKTREE_ROOT`.
   */
  constructor({
    repoRoot,
    config = {},
    logger,
    git = defaultGit,
    platform = process.platform,
    fsRm,
    onPhase,
    env = process.env,
  }) {
    if (!repoRoot || typeof repoRoot !== 'string') {
      throw new Error('WorktreeManager: repoRoot is required');
    }
    this.repoRoot = path.resolve(repoRoot);
    this.config = {
      root: '.worktrees',
      nodeModulesStrategy: 'per-worktree',
      bootstrapFiles: DEFAULT_WORKSPACE_FILES.slice(),
      ...config,
    };
    this.logger = logger ?? {
      info: (m) => Logger.info(`[WorktreeManager] ${m}`),
      warn: (m) => Logger.warn(`[WorktreeManager] ⚠️ ${m}`),
      error: (m) => Logger.error(`[WorktreeManager] ❌ ${m}`),
    };
    this.git = git;
    this.platform = platform;
    this.fsRm = fsRm;
    this.onPhase = typeof onPhase === 'function' ? onPhase : null;

    this.env = env;
    const mainRoot = this.repoRoot;
    this.managed = resolveWorktreeRoot({ mainRoot, config: this.config, env });
    this.worktreeRoot = managedProjectDir({ mainRoot, managed: this.managed });

    /** @type {{ list: Array|null, ts: number }} */
    this._worktreeListCache = { list: null, ts: 0 };
  }

  /**
   * Rebuilt per call so config mutations are seen; the cache slot is stable.
   */
  _ctx() {
    return {
      repoRoot: this.repoRoot,
      config: this.config,
      logger: this.logger,
      git: this.git,
      platform: this.platform,
      worktreeRoot: this.worktreeRoot,
      managed: this.managed,
      env: this.env,
      listCache: this._worktreeListCache,
      fsRm: this.fsRm,
      onPhase: this.onPhase,
      maybeWarnWindowsPath: (wtPath) =>
        maybeWarnWindowsPath(
          {
            platform: this.platform,
            // Windows MAX_PATH minus headroom; not an operator knob.
            threshold: 240,
            logger: this.logger,
          },
          wtPath,
        ),
      copyBootstrapFiles: (wtPath) =>
        copyBootstrapFiles(
          { repoRoot: this.repoRoot, config: this.config, logger: this.logger },
          wtPath,
        ),
      provisionGitHooks: (wtPath) => {
        const result = materializeGitHooks({
          repoRoot: this.repoRoot,
          worktree: wtPath,
          gitImpl: this.git,
        });
        this.logger.info(
          result.action === 'materialized'
            ? `worktree.bootstrap hooks materialized path=${result.target} hooks=${result.hooks.length}`
            : `worktree.bootstrap hooks skipped reason=${result.reason}`,
        );
        return result;
      },
    };
  }

  /** The Story's registered checkout wherever it lives, else its managed path. */
  pathFor(storyId) {
    return pathFor(this._ctx(), storyId);
  }

  /**
   * When disabled, mutating methods return no-op shapes and never touch fs or
   * git, whatever the caller's gating.
   */
  _isDisabled() {
    return this.config?.enabled === false;
  }

  /**
   * Idempotent. `opts.adopt` (init only) lets the run adopt an explicit
   * `MANDREL_WORKTREE_PATH` or the clean session checkout in place.
   *
   * @param {{ adopt?: boolean, sessionCwd?: string, baseBranch?: string }} [opts]
   */
  ensure(storyId, branch, opts) {
    if (this._isDisabled()) {
      return {
        path: null,
        created: false,
        skipped: true,
        reason: 'isolation-disabled',
      };
    }
    return ensure(this._ctx(), storyId, branch, opts);
  }

  list() {
    return list(this._ctx());
  }

  isSafeToRemove(wtPath, opts) {
    return isSafeToRemove(this._ctx(), wtPath, opts);
  }

  prune() {
    return prune(this._ctx());
  }

  /** Rejects caller-requested force. */
  reap(storyId, opts) {
    if (this._isDisabled()) {
      return {
        removed: false,
        skipped: true,
        reason: 'isolation-disabled',
        path: null,
      };
    }
    return reap(this._ctx(), storyId, opts);
  }

  gc(openStoryIds, opts) {
    if (this._isDisabled()) {
      return { reaped: [], skipped: [], skippedReason: 'isolation-disabled' };
    }
    return gc(this._ctx(), openStoryIds, opts);
  }

  sweepStaleLocks(opts) {
    if (this._isDisabled()) {
      return { removed: [], skipped: [], skippedReason: 'isolation-disabled' };
    }
    return sweepStaleLocks(this._ctx(), opts);
  }
}
