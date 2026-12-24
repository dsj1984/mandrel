/**
 * plan-runner/worktree-sweep.js — boot sweep that removes Mandrel-owned Story
 * worktrees whose work has landed, after retrying the pending-cleanup
 * manifest. Called by `runWorktreeSweep` (`boot-sweep.js`) under the shared
 * merged-branch sweep lock.
 *
 * `agent::done` proves the work landed, so that tree goes with its leftovers.
 * A Story that is only closed proves nothing: its tree goes when it holds no
 * unique work and no live process, or when a merged PR holds everything on
 * its branch. An open Story's tree, the one the running process was loaded
 * from or is working in (`findRunningCodeInside`) and a host-owned one
 * (`removalRefusal`) always stay, and `reapOnSuccess: false` keeps them all.
 *
 * Removal goes through `removeWorktreeWithRecovery`, which discards whatever
 * the tree holds: every check runs here first. Branches are never deleted
 * here (the merged-branch sweep owns them) and no process is terminated.
 */

import fs from 'node:fs';
import path from 'node:path';
import { keepsStoryWorktrees } from '../../config/worktree-isolation.js';
import {
  managedProjectDir,
  resolveWorktreeRoot,
} from '../../config/worktree-root.js';
import { gh as defaultGh } from '../../gh-exec.js';
import * as defaultGit from '../../git-utils.js';
import { NOOP_LOGGER } from '../../Logger.js';
import { AGENT_LABELS } from '../../label-constants.js';
import { concurrentMap } from '../../util/concurrent-map.js';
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
  liveProcessReason,
  uniqueWorkReason,
} from '../../worktree/removal-guards.js';
import { parseWorktreePorcelain } from '../../worktree-manager.js';
import { resolveStoryHeadPr } from '../story-head-pr.js';

const TICKET_READ_CONCURRENCY = 8;

function hasDoneLabel(ticket) {
  const labels = Array.isArray(ticket?.labels) ? ticket.labels : [];
  return labels.includes(AGENT_LABELS.DONE);
}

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
    gh: opts.gh ?? defaultGh,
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

/**
 * Whether a merged PR holds everything on the Story's branch, asked only once
 * a guard has tripped. The PR speaks for the branch, so a tree on any other
 * commit is not covered by it.
 *
 * @returns {Promise<{ landed: boolean, unread?: string }>}
 */
async function landedByPr(r, o) {
  const storyBranch = defaultGit.getStoryBranch(r.storyId);
  try {
    const head = await resolveStoryHeadPr({
      gh: o.gh,
      storyBranch,
      cwd: o.repoRoot,
      gitSpawnFn: o.git.gitSpawn,
    });
    if (head.kind === 'unknown') return { landed: false, unread: head.detail };
    const covered =
      r.entry.branch === storyBranch || r.entry.head === head.row?.headRefOid;
    return { landed: head.kind === 'landed' && covered };
  } catch (err) {
    return { landed: false, unread: err?.message ?? String(err) };
  }
}

/** Why a closed Story's tree stays, or `null` when nothing would be lost. */
async function unlandedReason(r, o) {
  // Already gone from disk: only the registration is left to remove.
  if (!fs.existsSync(r.wtPath)) return null;
  const tripped =
    uniqueWorkReason(r.entry, o.git) ??
    liveProcessReason(r.wtPath, o.processCwds(), o.platform);
  if (!tripped) return null;
  const { landed, unread } = await landedByPr(r, o);
  if (landed) return null;
  const reason = unread ? `${tripped}; pr-lookup-failed: ${unread}` : tripped;
  o.logger.warn(
    `worktree-sweep: kept the worktree of closed Story #${r.storyId} path=${r.wtPath} — ${reason}`,
  );
  return reason;
}

async function keepReason(r, o) {
  if (r.kind === 'provider-error') {
    o.logger.warn(
      `worktree-sweep: provider.getTicket(#${r.storyId}) failed: ${r.error.message}`,
    );
    return `provider-error: ${r.error.message}`;
  }
  const done = hasDoneLabel(r.ticket);
  if (!done && r.ticket?.state !== 'closed') return 'story-open';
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
  return refusal ?? (done ? null : unlandedReason(r, o));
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
  return res.removed
    ? null
    : `remove-failed: ${res.reason ?? 'worktree-remove-failed'}`;
}

/**
 * Retry the removals earlier runs could not finish. A row naming a tree in use
 * is stale: the Story was taken up again, and draining it would delete live
 * work.
 */
function drainPending(o) {
  for (const row of readManifest(o.worktreeRoot)) {
    if (row.path && findRunningCodeInside(o, row.path, o.guardPaths)) {
      removePendingCleanup(o.worktreeRoot, row.storyId);
    }
  }
  return drainPendingCleanup({
    repoRoot: o.repoRoot,
    worktreeRoot: o.worktreeRoot,
    git: o.git,
    fsRm: o.fsRm,
    logger: o.logger,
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

  const entries = parseWorktreePorcelain(listRes.stdout || '');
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
  };
}
