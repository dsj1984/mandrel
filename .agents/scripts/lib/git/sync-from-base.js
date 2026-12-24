/**
 * sync-from-base.js — merge `origin/<baseBranch>` into a worktree's branch
 * before the PR opens. Merge, not rebase (settled): a rebase force-pushes
 * away review state and spends the capture stamp just the same.
 *
 * Mutates only git refs/index. `changedPaths` tells the caller whether the
 * sync spent a capture stamp; `[]` on every non-mutating or failing outcome.
 */

import {
  BASELINE_MERGE_DRIVER_CONFIG_KEY,
  BASELINE_MERGE_DRIVER_REMEDY,
  ensureBaselineMergeDriver,
  probeBaselineMergeDriver,
} from '../bootstrap/baseline-merge-driver.js';
import {
  gitFetchWithRetry as defaultGitFetchWithRetry,
  gitSpawn as defaultGitSpawn,
} from '../git-utils.js';
import { retryTransient } from '../util/retry-transient.js';
import { keepStoryRowsIn } from './baseline-conflict-rows.js';

/**
 * Refuse when the declared baseline merge driver is unregistered: git would
 * text-merge generated baselines and silently land a wrong one on `main`.
 *
 * @param {{ declared: boolean, command: string }} driver
 * @returns {{ synced: false, kind: 'merge-driver-missing', stderr: string, remedy: string }|null}
 */
function refuseWithoutMergeDriver({ declared, command }) {
  if (!declared || command.length > 0) return null;
  return {
    synced: false,
    kind: 'merge-driver-missing',
    stderr:
      `.gitattributes routes baselines/*.json through the mandrel-baseline merge ` +
      `driver, but ${BASELINE_MERGE_DRIVER_CONFIG_KEY} is unset in this clone. ` +
      'Merging origin now would text-merge generated baselines, which conflicts on ' +
      'adjacent rows and can splice rows neither branch scored. Register the ' +
      `driver, then re-run:\n  ${BASELINE_MERGE_DRIVER_REMEDY}\n` +
      '  (or: npm run baselines:merge-driver)',
    remedy: BASELINE_MERGE_DRIVER_REMEDY,
  };
}

/** Writes only the per-clone config key, never `.gitattributes`. */
function defaultRegisterMergeDriver(projectRoot) {
  return ensureBaselineMergeDriver({ projectRoot, configOnly: true });
}

/**
 * Probe the driver; a declared-but-unset key is registered once and
 * re-probed, so only a key that reads back non-empty clears the refusal.
 * `--local` config lives in the common git dir, which every linked worktree
 * of the clone shares.
 */
async function probeOrRegisterDriver({
  cwd,
  gitSpawn,
  registerMergeDriver,
  log,
}) {
  const probe = () =>
    probeBaselineMergeDriver({
      projectRoot: cwd,
      runGit: (args) => gitSpawn(cwd, ...args),
    });
  const driver = await probe();
  if (!driver.declared || driver.command.length > 0) return driver;
  try {
    registerMergeDriver(cwd);
  } catch {
    return driver;
  }
  const registered = await probe();
  if (registered.command.length > 0) {
    log(
      'SYNC',
      "Registered the mandrel-baseline merge driver in this clone's git config.",
    );
  }
  return registered;
}

/**
 * @param {typeof defaultGitSpawn} gitSpawn
 */
function readHead(gitSpawn, cwd) {
  const head = gitSpawn(cwd, 'rev-parse', 'HEAD');
  if (head.status !== 0) return null;
  const sha = (head.stdout ?? '').toString().trim();
  return sha.length > 0 ? sha : null;
}

/**
 * A failed probe answers `[]` so the stamp warning never cries wolf.
 *
 * @param {typeof defaultGitSpawn} gitSpawn
 */
function diffPaths(gitSpawn, cwd, fromSha) {
  if (!fromSha) return [];
  const diff = gitSpawn(cwd, 'diff', '--name-only', fromSha, 'HEAD');
  if (diff.status !== 0) return [];
  return (diff.stdout ?? '')
    .toString()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The paths `.gitattributes` routes through the driver: `baselines/*.json`. */
const DRIVER_OWNED_BASELINE = /^baselines\/[^/]+\.json$/;

/**
 * The baselines among `files` that the base deleted while the branch changed
 * them: unmerged, with no stage 3. An unreadable index lists none.
 *
 * @param {typeof defaultGitSpawn} gitSpawn
 * @returns {string[]}
 */
function baselinesDeletedByBase(gitSpawn, cwd, files) {
  const baselines = files.filter((f) => DRIVER_OWNED_BASELINE.test(f));
  if (baselines.length === 0) return [];
  const stagesOf = new Map();
  const listed = gitSpawn(cwd, 'ls-files', '--unmerged', '--', ...baselines);
  for (const line of `${listed.stdout ?? ''}`.split(/\r?\n/)) {
    const [, stage, file] = /^\S+ \S+ ([123])\t(.+)$/.exec(line) ?? [];
    if (file) stagesOf.set(file, `${stagesOf.get(file) ?? ''}${stage}`);
  }
  return baselines.filter((f) => stagesOf.get(f)?.includes('3') === false);
}

/**
 * Remove each of `deleted` (the baselines the base retired), take
 * `origin/<base>`'s whole file for each of `wholeFile` (the ones that could
 * not be row-merged), stage the rest and commit the merge. False on any
 * failed step.
 *
 * @param {typeof defaultGitSpawn} gitSpawn
 * @param {{ kept: string[], wholeFile: string[], deleted: string[] }} files
 *   `kept`: every conflicted baseline that still exists on the base.
 */
function resolveBaselinesToBase(
  gitSpawn,
  cwd,
  baseBranch,
  { kept, wholeFile, deleted },
) {
  const steps = [
    ...wholeFile.map((file) => [
      'checkout',
      `origin/${baseBranch}`,
      '--',
      file,
    ]),
    ...(deleted.length > 0 ? [['rm', '-q', '-f', '--', ...deleted]] : []),
    ...(kept.length > 0 ? [['add', '--', ...kept]] : []),
    ['commit', '--no-edit'],
  ];
  return steps.every((args) => gitSpawn(cwd, ...args).status === 0);
}

function unmergedPaths(gitSpawn, cwd) {
  const unmerged = gitSpawn(cwd, 'diff', '--name-only', '--diff-filter=U');
  return (unmerged.stdout ?? '')
    .toString()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * A baseline-only conflict resolves row by row, base winning, and a baseline
 * the base deleted is deleted here too (`resolvedBaselineFiles`);
 * any other conflict is aborted for the caller to surface.
 *
 * @param {object} opts
 * @param {string} opts.cwd Branch must already be checked out.
 * @param {string} opts.baseBranch
 * @param {(tag: string, msg: string) => void} [opts.log]
 * @param {typeof defaultGitFetchWithRetry} [opts.gitFetchWithRetry]
 * @param {typeof defaultGitSpawn} [opts.gitSpawn]
 * @param {(ms: number) => Promise<void>} [opts.sleepFn] Backoff between
 *   retries of a transport-class fetch failure.
 * @param {(projectRoot: string) => unknown} [opts.registerMergeDriver]
 *   Registers a declared-but-unset driver; its own seam because the
 *   registration spawns through `spawnImpl`, not `gitSpawn`.
 *
 * @returns {Promise<
 *   | { synced: true, kind: 'noop-already-current', changedPaths: string[] }
 *   | { synced: true, kind: 'fast-forward', changedPaths: string[], preSyncHead: string|null }
 *   | { synced: true, kind: 'merge-commit', changedPaths: string[], preSyncHead: string|null, resolvedBaselineFiles?: string[] }
 *   | { synced: false, kind: 'fetch-failed', stderr: string }
 *   | { synced: false, kind: 'conflict', conflictFiles: string[] }
 *   | { synced: false, kind: 'merge-failed', stderr: string }
 * >}
 */
export async function syncBranchFromBase({
  cwd,
  baseBranch,
  log = () => {},
  gitFetchWithRetry = defaultGitFetchWithRetry,
  gitSpawn = defaultGitSpawn,
  registerMergeDriver = defaultRegisterMergeDriver,
  sleepFn,
} = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new TypeError('syncBranchFromBase: cwd must be a non-empty string');
  }
  if (typeof baseBranch !== 'string' || baseBranch.length === 0) {
    throw new TypeError(
      'syncBranchFromBase: baseBranch must be a non-empty string',
    );
  }

  const driver = await probeOrRegisterDriver({
    cwd,
    gitSpawn,
    registerMergeDriver,
    log,
  });
  const driverGap = refuseWithoutMergeDriver(driver);
  if (driverGap) {
    log('SYNC', driverGap.stderr);
    return driverGap;
  }

  log('SYNC', `Fetching origin/${baseBranch}...`);
  const fetch = await retryTransient(
    () => gitFetchWithRetry(cwd, 'origin', baseBranch),
    {
      failureOf: (res) => (res.status === 0 ? null : `${res.stderr ?? ''}`),
      sleepFn,
    },
  );
  if (fetch.status !== 0) {
    return {
      synced: false,
      kind: 'fetch-failed',
      stderr: (fetch.stderr ?? '').toString(),
    };
  }

  const originAlreadyMerged = gitSpawn(
    cwd,
    'merge-base',
    '--is-ancestor',
    `origin/${baseBranch}`,
    'HEAD',
  );
  if (originAlreadyMerged.status === 0) {
    log('SYNC', `origin/${baseBranch} already merged into HEAD — no-op.`);
    return { synced: true, kind: 'noop-already-current', changedPaths: [] };
  }

  // Must be read before the merge.
  const preMergeHead = readHead(gitSpawn, cwd);

  const headBehindOrigin = gitSpawn(
    cwd,
    'merge-base',
    '--is-ancestor',
    'HEAD',
    `origin/${baseBranch}`,
  );
  const willFastForward = headBehindOrigin.status === 0;

  log(
    'SYNC',
    willFastForward
      ? `Fast-forwarding to origin/${baseBranch}...`
      : `Merging origin/${baseBranch} into current branch...`,
  );
  const merge = gitSpawn(cwd, 'merge', '--no-edit', `origin/${baseBranch}`);
  if (merge.status === 0) {
    return {
      synced: true,
      kind: willFastForward ? 'fast-forward' : 'merge-commit',
      changedPaths: diffPaths(gitSpawn, cwd, preMergeHead),
      preSyncHead: preMergeHead,
    };
  }

  const conflictFiles = unmergedPaths(gitSpawn, cwd);
  const resolved = resolveBaselineOnlyConflict({
    gitSpawn,
    cwd,
    baseBranch,
    driver,
    conflictFiles,
    preMergeHead,
    log,
  });
  if (resolved) return resolved;

  // A half-merged worktree blocks the next recovery.
  gitSpawn(cwd, 'merge', '--abort');
  return failedMergeResult(conflictFiles, merge);
}

/**
 * The resolved merge-commit result, or null for any other conflict. A deletion
 * needs no merge driver, so it resolves in a repo that never declared one.
 */
function resolveBaselineOnlyConflict({
  gitSpawn,
  cwd,
  baseBranch,
  driver,
  conflictFiles,
  preMergeHead,
  log,
}) {
  const deleted = baselinesDeletedByBase(gitSpawn, cwd, conflictFiles);
  const surviving = conflictFiles.filter((f) => !deleted.includes(f));
  const baselineOnly =
    conflictFiles.length > 0 &&
    surviving.every((f) => driver.declared && DRIVER_OWNED_BASELINE.test(f));
  if (!baselineOnly) return null;
  const { kept, wholeFile } = keepStoryRowsIn(gitSpawn, cwd, surviving);
  const files = { kept: surviving, wholeFile, deleted };
  if (!resolveBaselinesToBase(gitSpawn, cwd, baseBranch, files)) return null;
  const removed =
    deleted.length > 0 ? `; removed with the base: ${deleted.join(', ')}` : '';
  log(
    'SYNC',
    `Resolved baseline-only conflict to origin/${baseBranch} (${kept} Story-only row(s) kept): ${conflictFiles.join(', ')}${removed}`,
  );
  return {
    synced: true,
    kind: 'merge-commit',
    changedPaths: diffPaths(gitSpawn, cwd, preMergeHead),
    preSyncHead: preMergeHead,
    resolvedBaselineFiles: conflictFiles,
  };
}

function failedMergeResult(conflictFiles, merge) {
  if (conflictFiles.length > 0) {
    return { synced: false, kind: 'conflict', conflictFiles };
  }
  return {
    synced: false,
    kind: 'merge-failed',
    stderr: (merge.stderr ?? '').toString(),
  };
}
