/**
 * plan-runner/worktree-sweep.js — boot sweep that removes Mandrel-owned Story
 * worktrees whose work has landed, after retrying the pending-cleanup
 * manifest. Called by `runWorktreeSweep` (`boot-sweep.js`) under the shared
 * merged-branch sweep lock.
 *
 * `storyTreeKeepReason` decides whether a Story's tree may go; a landed one
 * goes with its leftovers. The tree the running process was loaded from or is
 * working in (`findRunningCodeInside`) and a host-owned one (`removalRefusal`)
 * always stay, as does one under `git worktree lock`, and
 * `reapOnSuccess: false` keeps them all.
 *
 * Removal goes through `removeWorktreeWithRecovery`, which discards whatever
 * the tree holds: every check runs here first. Branches are never deleted
 * here (the merged-branch sweep owns them) and no process is terminated.
 */

import path from 'node:path';
import { keepsStoryWorktrees } from '../../config/worktree-isolation.js';
import {
  managedProjectDir,
  resolveWorktreeRoot,
} from '../../config/worktree-root.js';
import * as defaultGit from '../../git-utils.js';
import { NOOP_LOGGER } from '../../Logger.js';
import { concurrentMap } from '../../util/concurrent-map.js';
import { currentGitLockReason } from '../../worktree/lifecycle/git-lock.js';
import {
  drainPendingCleanup,
  readManifest,
  removePendingCleanup,
} from '../../worktree/lifecycle/pending-cleanup.js';
import {
  findRunningCodeInside,
  removeWorktreeWithRecovery,
} from '../../worktree/lifecycle/reap.js';
import { removalRefusal, worktreeStoryId } from '../../worktree/ownership.js';
import {
  listProcessCwds,
  storyStanding,
  storyTreeKeepReason,
} from '../../worktree/removal-guards.js';
import { parseWorktreePorcelain } from '../../worktree-manager.js';

const TICKET_READ_CONCURRENCY = 8;

function sweepConfig(opts) {
  return opts.config ?? opts.ctx?.config;
}

function resolveManaged(opts, repoRoot) {
  if (opts.worktreeRoot) {
    return { root: path.resolve(opts.worktreeRoot), external: false };
  }
  return resolveWorktreeRoot({
    mainRoot: repoRoot,
    config: sweepConfig(opts),
    env: opts.env ?? process.env,
  });
}

/** The process list costs an `lsof` run on macOS: built on first use, once. */
function lazyProcessCwds(opts, platform) {
  const list = opts.listProcessCwdsFn ?? listProcessCwds;
  let cached;
  return () => {
    if (cached === undefined) cached = list({ platform });
    return cached;
  };
}

function resolveSweepOptions(opts) {
  const ctx = opts.ctx;
  const provider = opts.provider ?? ctx?.provider;
  const repoRoot = opts.repoRoot ?? ctx?.cwd;
  if (!provider || typeof provider.getTicket !== 'function') {
    throw new Error(
      'sweepStaleStoryWorktrees: provider with getTicket(id) is required',
    );
  }
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('sweepStaleStoryWorktrees: repoRoot is required');
  }
  const platform = opts.platform ?? process.platform;
  const managed = resolveManaged(opts, repoRoot);
  return {
    provider,
    repoRoot,
    platform,
    git: opts.git ?? defaultGit,
    gh: opts.gh,
    onlyStoryId: opts.onlyStoryId ?? null,
    keepAll: keepsStoryWorktrees(sweepConfig(opts)),
    processCwds: lazyProcessCwds(opts, platform),
    logger: opts.logger ?? ctx?.logger ?? NOOP_LOGGER,
    fsRm: opts.fsRm,
    sleepFn: opts.sleepFn,
    managed,
    worktreeRoot: managedProjectDir({ mainRoot: repoRoot, managed }),
    guardPaths: [process.cwd(), ...(opts.runningPaths ?? [])],
  };
}

/**
 * Read every Story worktree's ticket; each mapper captures its own error so
 * one provider hiccup cannot abort the sweep via concurrentMap's
 * first-rejection-wins policy.
 */
function readStoryTickets(entries, o) {
  return concurrentMap(
    entries,
    async (entry) => {
      const wtPath = entry.path;
      const storyId = wtPath ? worktreeStoryId(entry) : null;
      if (storyId === null) return { kind: 'non-story' };
      try {
        const ticket = await o.provider.getTicket(storyId);
        return { kind: 'ok', wtPath, storyId, ticket, entry };
      } catch (err) {
        return { kind: 'provider-error', wtPath, storyId, error: err };
      }
    },
    { concurrency: TICKET_READ_CONCURRENCY },
  );
}

async function verdict(r, o) {
  const reason = await storyTreeKeepReason({
    rec: r.entry,
    storyId: r.storyId,
    ticket: r.ticket,
    repoRoot: o.repoRoot,
    git: o.git,
    gh: o.gh,
    processCwds: o.processCwds,
    platform: o.platform,
  });
  if (reason) {
    o.logger.warn(
      `worktree-sweep: kept the worktree of closed Story #${r.storyId} path=${r.wtPath} — ${reason}`,
    );
  }
  return reason;
}

/** Before the verdict: a locked tree with loose files reports the lock. */
function gitLockVerdict(r, o) {
  const reason = currentGitLockReason(o, r.wtPath);
  if (reason) {
    o.logger.warn(
      `worktree-sweep: kept the worktree of Story #${r.storyId} path=${r.wtPath} — ${reason}`,
    );
  }
  return reason;
}

async function keepReason(r, o) {
  if (r.kind === 'provider-error') {
    o.logger.warn(
      `worktree-sweep: provider.getTicket(#${r.storyId}) failed: ${r.error.message}`,
    );
    return `provider-error: ${r.error.message}`;
  }
  if (storyStanding(r.ticket) === 'open') return 'story-open';
  const selfPath = findRunningCodeInside(o, r.wtPath, o.guardPaths);
  if (selfPath) {
    o.logger.warn(
      `worktree-sweep: skipped storyId=${r.storyId} path=${r.wtPath} — the running process uses it (${selfPath})`,
    );
    return 'running-from-target-tree';
  }
  const refusal = removalRefusal(r.entry, {
    mainRoot: o.repoRoot,
    managed: o.managed,
    platform: o.platform,
  });
  return refusal ?? gitLockVerdict(r, o) ?? verdict(r, o);
}

async function removeOne(r, o) {
  const ctx = {
    repoRoot: o.repoRoot,
    git: o.git,
    logger: o.logger,
    platform: o.platform,
    worktreeRoot: o.worktreeRoot,
    managed: o.managed,
    listCache: { list: null, ts: 0 },
    fsRm: o.fsRm,
  };
  const res = await removeWorktreeWithRecovery(ctx, r.wtPath, {
    storyId: r.storyId,
    ...(o.sleepFn ? { sleepFn: o.sleepFn, retryDelay: 0 } : {}),
  });
  if (res.kept) return res.reason;
  return res.removed
    ? null
    : `remove-failed: ${res.reason ?? 'worktree-remove-failed'}`;
}

function inScope(storyId, o) {
  return o.onlyStoryId === null || storyId === o.onlyStoryId;
}

/**
 * Retry the removals earlier runs could not finish. A row naming a tree in use
 * is stale: the Story was taken up again, and draining it would delete live
 * work.
 */
function drainPending(o) {
  for (const row of readManifest(o.worktreeRoot)) {
    if (!inScope(row.storyId, o)) continue;
    if (row.path && findRunningCodeInside(o, row.path, o.guardPaths)) {
      removePendingCleanup(o.worktreeRoot, row.storyId);
    }
  }
  return drainPendingCleanup({
    repoRoot: o.repoRoot,
    worktreeRoot: o.worktreeRoot,
    onlyStoryId: o.onlyStoryId,
    git: o.git,
    fsRm: o.fsRm,
    logger: o.logger,
    platform: o.platform,
  });
}

function keepEvery(entries) {
  const skipped = entries
    .map((entry) => ({ storyId: worktreeStoryId(entry), path: entry.path }))
    .filter((row) => row.storyId !== null)
    .map((row) => ({ ...row, reason: 'reap-disabled' }));
  return { reaped: [], skipped };
}

/**
 * Remove the Story worktrees that hold nothing unlanded; report every other
 * one with the reason it stays.
 *
 * @param {object} opts
 * @param {object} opts.provider    Only `getTicket(id)` is required.
 * @param {object} [opts.config]    `reapOnSuccess: false` removes nothing and
 *   leaves the pending-cleanup manifest alone.
 * @param {string[]} [opts.runningPaths] Extra paths the running process owns.
 * @param {object} [opts.gh]        Looks up a closed Story's merged PR.
 * @param {number} [opts.onlyStoryId] Look at this Story's tree and pending
 *   removal only.
 * @param {typeof listProcessCwds} [opts.listProcessCwdsFn]
 * @returns {Promise<{
 *   reaped: Array<{ storyId: number, path: string }>,
 *   skipped: Array<{ storyId: number|null, path: string, reason: string }>,
 * }>}
 */
export async function sweepStaleStoryWorktrees(opts = {}) {
  const o = resolveSweepOptions(opts);

  // First, so a removal a released lock now allows is not listed again below.
  const drainResult = o.keepAll ? null : await drainPending(o);

  const reaped = [];
  const skipped = [];

  const listRes = o.git.gitSpawn(o.repoRoot, 'worktree', 'list', '--porcelain');
  if (listRes.status !== 0) {
    o.logger.warn(
      `worktree-sweep: git worktree list failed: ${listRes.stderr || listRes.stdout || 'unknown'}`,
    );
    return { reaped, skipped };
  }

  const entries = parseWorktreePorcelain(listRes.stdout || '').filter((entry) =>
    inScope(worktreeStoryId(entry), o),
  );
  if (o.keepAll) return keepEvery(entries);
  const reads = await readStoryTickets(entries, o);

  // Removes stay sequential: they mutate .git/worktrees/, and racing git's
  // locking on Windows can leave a partial admin dir the next remove trips on.
  for (const r of reads) {
    if (r.kind === 'non-story') continue;
    const reason = (await keepReason(r, o)) ?? (await removeOne(r, o));
    if (reason) {
      skipped.push({ storyId: r.storyId, path: r.wtPath, reason });
      continue;
    }
    reaped.push({ storyId: r.storyId, path: r.wtPath });
    o.logger.info(
      `worktree-sweep: reaped stale worktree storyId=${r.storyId} path=${r.wtPath}`,
    );
  }

  o.git.gitSpawn(o.repoRoot, 'worktree', 'prune');

  return {
    reaped,
    skipped,
    drainedPending: drainResult.drained,
    persistentPending: drainResult.persistent,
    stillPending: drainResult.stillPending,
    keptPending: drainResult.kept,
  };
}
