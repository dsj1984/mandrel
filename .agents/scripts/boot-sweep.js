#!/usr/bin/env node
/* node:coverage ignore file -- CLI shell over tested sweep libs */

/**
 * boot-sweep.js — non-interactive *protected* merged-branch sweep over
 * `sweepMergedBranches` (flags: see HELP). Unlike `clean-git --branches` it
 * always skips a branch with unpushed work, a dirty worktree or an open
 * parent Story. Best-effort: failures land in the envelope, exit is always 0.
 *
 * After the branch sweep it runs the closed-Story worktree sweep
 * (`sweepStaleStoryWorktrees`) under the same lock: it removes the
 * Mandrel-owned tree of an `agent::done` Story, and of a closed one unless
 * the tree holds work that has not landed. An open Story's tree, a
 * host-owned tree and the tree this process runs from always stay.
 *
 * Then it flips closed Stories stranded at `agent::closing` to
 * `agent::done` (`closingReconcile`), and reports — never touches — open
 * `agent::executing` Stories stalled with no open PR (`stalledExecuting`).
 *
 * `content-merged` branches (merge-tree equivalence — no merge check ever
 * validated their exact diff) are never reaped here, only reported for
 * `/clean-git`.
 */

import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { tempRootFrom } from './lib/config/temp-paths.js';
import { PROJECT_ROOT, resolveConfig } from './lib/config-resolver.js';
import { parseStoryBranch } from './lib/git-utils.js';
import { Logger } from './lib/Logger.js';
import { sweepStaleStoryWorktrees } from './lib/orchestration/plan-runner/worktree-sweep.js';
import { createProvider } from './lib/provider-factory.js';
import { buildProtectionCtx } from './lib/single-story-sweep/protection-ctx.js';
import { reconcileStrandedClosing } from './lib/single-story-sweep/reconcile-closing.js';
import { reportStalledExecuting } from './lib/single-story-sweep/report-stalled-executing.js';
import {
  acquireSweepLock,
  resolveSweepLockPath,
} from './lib/single-story-sweep/sweep-lock.js';
import { sweepMergedBranches } from './lib/single-story-sweep.js';
import { sweepTempRetention } from './lib/temp-retention.js';

/**
 * Story ids from reaped branch names — only exact `story-<id>`, so a purge is
 * never triggered by a name this framework did not create.
 */
export function storyIdsFromBranches(branches) {
  const ids = [];
  for (const branch of Array.isArray(branches) ? branches : []) {
    const id = parseStoryBranch(String(branch));
    if (id !== null) ids.push(id);
  }
  return ids;
}

const HELP = `Usage: node .agents/scripts/boot-sweep.js [options]

Runs the protected merged-branch boot sweep non-interactively: reaps every
local branch whose PR is MERGED and whose HEAD matches the merged headRefOid,
skipping any candidate the protection partition flags (unpushed work, dirty
worktree, still-open parent Story), then fast-forwards the base branch.
Then removes the Mandrel-owned worktree of every agent::done Story, and of
every closed one unless it holds uncommitted files, a commit on no remote or
a live process and no merged PR covers its branch (never an open Story's,
never a host-owned checkout, never the tree this process runs from). Each
kept tree is listed with its reason under "worktreeSweep".
With delivery.worktreeIsolation.reapOnSuccess: false neither sweep removes a
Story worktree or the branch checked out in one.
Then flips closed Stories still labelled agent::closing or agent::blocked
whose story-<id> PR is MERGED to agent::done (at most 10 per run, closed in
the last 14 days; closeout-audit.js --story <id> repairs an older one); the
outcome lands under "closingReconcile".
Then reports (read-only) open agent::executing Stories whose issue and
story-<id> origin head are older than the stall threshold and that have no
open PR,
each with its deliver-recover.js command (at most 20 probed per run); the
outcome lands under "stalledExecuting".
Branches detected only via the weaker content-equivalence signal
(detectedBy: 'content-merged') are never reaped here — they are reported
under "contentMerged" (and a routing hint in the summary line) for the
operator to send to /clean-git.

A skipped candidate is listed under protected[] with its reason:
unpushed-work (its HEAD is not the commit its PR merged), dirty-tree,
ticket-not-done, reap-disabled, or the read that failed.
Up to 10 matching branches are looked up one by one, more in one bulk PR
listing; with no matching branch no PR is read.
The branch and worktree sweeps take <tempRoot>/merged-branch-sweep.lock
first: on contention they are skipped, and a lock not refreshed for 60
seconds (delivery.worktreeIsolation.sweepLockMs) counts as expired.
A failed or skipped sweep is reported and the exit code stays 0.
/mandrel-deliver starts this once per run with --no-fast-forward, because the
fast-forward may check out the base branch in the main checkout; /git-deliver
runs it with its own --include list.

Options:
  --include <glob>     Branch glob to sweep (repeatable). Default: story-*
  --exclude <glob>     Branch glob to exclude (repeatable).
  --current <branch>   A branch to always exclude (e.g. the active story).
  --base <branch>      Base branch to fast-forward. Default: project baseBranch.
  --no-fast-forward    Skip the base-branch fast-forward step.
  --stalled-after-hours <n>
                       Stall threshold in hours (positive). Default: 6.
  --json               Emit the result envelope as JSON.
`;

/**
 * The closed-Story worktree sweep under the shared sweep lock; never throws.
 * A contended lock skips it — the next run's sweep picks the trees up.
 *
 * @param {{
 *   root: string,
 *   provider: object,
 *   lockPath: string,
 *   lockTimeoutMs: number,
 *   sweepFn?: Function,
 *   acquireLockFn?: Function,
 *   logger: object,
 *   config?: object,
 * }} args
 * @returns {Promise<object>} `{ ok, reaped, skipped, reason?, error? }`.
 */
async function runWorktreeSweep({
  root,
  provider,
  lockPath,
  lockTimeoutMs,
  sweepFn = sweepStaleStoryWorktrees,
  acquireLockFn = acquireSweepLock,
  logger,
  config,
}) {
  const lock = acquireLockFn({ lockPath, timeoutMs: lockTimeoutMs });
  if (!lock.acquired) {
    return { ok: true, reason: `lock-${lock.reason}`, reaped: [], skipped: [] };
  }
  try {
    const result = await sweepFn({
      provider,
      repoRoot: root,
      config,
      logger: {
        info: (m) => logger.info?.(`[boot-sweep] ${m}`),
        warn: (m) => logger.warn?.(`[boot-sweep] ${m}`),
        error: (m) => logger.warn?.(`[boot-sweep] ${m}`),
      },
    });
    return { ok: true, ...result };
  } catch (err) {
    const msg = err?.message ?? String(err);
    logger.warn?.(`[boot-sweep] worktree sweep threw (host continues): ${msg}`);
    return { ok: false, error: msg, reaped: [], skipped: [] };
  } finally {
    lock.release();
  }
}

/**
 * Run the protected boot sweep; never throws.
 *
 * @param {{
 *   cwd?: string,
 *   base?: string,
 *   include?: string[],
 *   exclude?: string[],
 *   current?: string,
 *   fastForward?: boolean,
 *   injectedConfig?: object,
 *   injectedProvider?: object,
 *   injectedSweep?: Function,
 *   worktreeSweepFn?: Function,
 *   acquireLockFn?: Function,
 *   purgeFn?: Function,
 *   closingReconcileFn?: Function,
 *   stalledExecutingFn?: Function,
 *   stalledAfterHours?: unknown,
 *   logger?: { info?: Function, warn?: Function },
 * }} [args]
 * @returns {Promise<object>} the {@link sweepMergedBranches} envelope plus
 *   `worktreeSweep`, `closingReconcile`, `stalledExecuting` and `tempPurge`.
 */
export async function runBootSweep({
  cwd,
  base,
  include,
  exclude,
  current,
  fastForward = true,
  injectedConfig,
  injectedProvider,
  injectedSweep,
  worktreeSweepFn = sweepStaleStoryWorktrees,
  acquireLockFn = acquireSweepLock,
  purgeFn = sweepTempRetention,
  closingReconcileFn = reconcileStrandedClosing,
  stalledExecutingFn = reportStalledExecuting,
  stalledAfterHours,
  logger = Logger,
} = {}) {
  const root = path.resolve(cwd ?? PROJECT_ROOT);
  try {
    // Inside the try: a bad config must also degrade to `ok:false`, exit 0.
    const config = injectedConfig ?? resolveConfig({ cwd: root });
    const provider = injectedProvider ?? createProvider(config);
    const baseBranch = base ?? config.project?.baseBranch ?? 'main';

    const includeGlobs =
      Array.isArray(include) && include.length > 0 ? include : ['story-*'];
    const excludeGlobs = Array.isArray(exclude) ? [...exclude] : [];
    if (typeof current === 'string' && current.length > 0) {
      excludeGlobs.push(current);
    }

    // One lock path for every sweep in this checkout, `closeout-audit.js`
    // included, or two of them race to delete each other's plans.
    const tempRoot = tempRootFrom(config);
    const lockPath = resolveSweepLockPath({ cwd: root, tempRoot });
    const lockTimeoutMs =
      config.delivery?.worktreeIsolation?.sweepLockMs ?? 60_000;

    const sweepFn = injectedSweep ?? sweepMergedBranches;
    const result = await sweepFn({
      cwd: root,
      baseBranch,
      include: includeGlobs,
      exclude: excludeGlobs,
      fastForward,
      logTag: '[boot-sweep]',
      logger: {
        info: (m) => logger.info?.(m),
        warn: (m) => logger.warn?.(m),
      },
      protectionCtx: buildProtectionCtx({ cwd: root, provider, config }),
      lockPath,
      lockTimeoutMs,
    });

    const worktreeSweep = await runWorktreeSweep({
      root,
      provider,
      lockPath,
      lockTimeoutMs,
      sweepFn: worktreeSweepFn,
      acquireLockFn,
      logger,
      config,
    });

    const closingReconcile = await closingReconcileFn({
      provider,
      config,
      cwd: root,
      logger: {
        info: (m) => logger.info?.(`[boot-sweep] ${m}`),
        warn: (m) => logger.warn?.(`[boot-sweep] ${m}`),
      },
    });

    const stalledExecuting = await stalledExecutingFn({
      provider,
      config,
      stalledAfterHours,
      excludeStoryIds: [parseStoryBranch(current)],
      logger: {
        info: (m) => logger.info?.(`[boot-sweep] ${m}`),
        warn: (m) => logger.warn?.(`[boot-sweep] ${m}`),
      },
    });

    // Temp-retention catch-up: reaped branches are confirmed merges, so their
    // artifacts are spent; the age floor collects the rest.
    const purge = await purgeFn({
      config,
      mergedStoryIds: storyIdsFromBranches(result?.reaped),
      label: 'boot-sweep',
      logger,
    });
    return {
      ...result,
      worktreeSweep,
      closingReconcile,
      stalledExecuting,
      tempPurge: purge,
    };
  } catch (err) {
    const msg = err?.message ?? String(err);
    logger.warn?.(`[boot-sweep] sweep threw (host continues): ${msg}`);
    return {
      ok: false,
      skipped: true,
      error: msg,
      candidates: 0,
      localDeleted: 0,
      remoteDeleted: 0,
      protected: [],
      contentMerged: [],
      failures: [],
    };
  }
}

function countSuffix(list, render) {
  const count = list?.length ?? 0;
  return count > 0 ? `; ${render(count)}` : '';
}

/**
 * One-line summary; a nonzero `contentMerged` count adds a `/clean-git` hint.
 *
 * @param {{ localDeleted: number, remoteDeleted: number, protected?: Array, contentMerged?: Array }} result
 */
export function buildSummaryLine(result) {
  const protectedCount = result.protected?.length ?? 0;
  const suffixes = [
    countSuffix(
      result.worktreeSweep?.reaped,
      (n) => `removed ${n} closed-Story worktree(s)`,
    ),
    countSuffix(
      result.closingReconcile?.reconciled,
      (n) => `flipped ${n} stranded agent::closing Story(ies) to agent::done`,
    ),
    countSuffix(
      result.stalledExecuting?.stalled,
      (n) =>
        `${n} agent::executing Story(ies) idle over ${result.stalledExecuting.thresholdHours}h with no open PR — run ${result.stalledExecuting.stalled
          .map((s) => `deliver-recover.js --story ${s.storyId}`)
          .join(', ')}`,
    ),
    countSuffix(
      result.contentMerged,
      (n) => `${n} content-merged branch(es) left for /clean-git`,
    ),
  ].join('');
  return `[boot-sweep] reaped ${result.localDeleted} local + ${result.remoteDeleted} remote; protected ${protectedCount}${suffixes}.`;
}

/**
 * @param {{ runBootSweepImpl?: typeof runBootSweep, logger?: { info: Function } }} [deps]
 */
export async function runBootSweepCli(
  argv = process.argv.slice(2),
  { runBootSweepImpl = runBootSweep, logger = Logger } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      cwd: { type: 'string' },
      include: { type: 'string', multiple: true, default: [] },
      exclude: { type: 'string', multiple: true, default: [] },
      current: { type: 'string' },
      'no-fast-forward': { type: 'boolean', default: false },
      'stalled-after-hours': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    strict: false,
  });

  if (values.help) {
    logger.info(HELP);
    return undefined;
  }

  const result = await runBootSweepImpl({
    cwd: typeof values.cwd === 'string' ? values.cwd : undefined,
    base: typeof values.base === 'string' ? values.base : undefined,
    include: Array.isArray(values.include) ? values.include : [],
    exclude: Array.isArray(values.exclude) ? values.exclude : [],
    current: typeof values.current === 'string' ? values.current : undefined,
    fastForward: values['no-fast-forward'] !== true,
    stalledAfterHours: values['stalled-after-hours'],
  });

  if (values.json) {
    logger.info(JSON.stringify(result, null, 2));
  } else {
    logger.info(buildSummaryLine(result));
  }
  return result;
}

async function main() {
  await runBootSweepCli();
}

runAsCli(import.meta.url, main, {
  source: 'boot-sweep',
  ownsRateLimit: true,
  usage: HELP,
});
