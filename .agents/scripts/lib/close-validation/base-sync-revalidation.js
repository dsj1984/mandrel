/**
 * What close does with its gates once the base branch was merged: leave them
 * all to the base's required checks, or run every one. A clean merge is left
 * to CI when a `ready` handoff, or an earlier deferral, covers the commit it
 * was merged into and the base has a required check.
 */

import { gh as defaultGh } from '../gh-exec.js';
import { gitSpawn as defaultGitSpawn } from '../git-utils.js';
import { Logger } from '../Logger.js';
import {
  readCloseDeferral,
  readReadyHandoff,
  recordCloseDeferral,
} from '../orchestration/handoff-state.js';
import { MERGE_WAIT_GH_TIMEOUT_MS } from '../orchestration/merge-poll.js';
import { readBaseRequiredNames } from '../orchestration/required-checks.js';

const DEFERRED_TO_CI = 'deferred-to-ci';
const DETAIL_LIMIT = 200;

/** @param {{ applied?: string }|null|undefined} revalidation */
export const isDeferredToCi = (revalidation) =>
  revalidation?.applied === DEFERRED_TO_CI;

/** @param {{ kind?: string }|null|undefined} sync */
const mergedBase = (sync) =>
  sync?.kind === 'merge-commit' || sync?.kind === 'fast-forward';

const resolvedRows = (sync) => sync.resolvedBaselineFiles ?? [];

/**
 * The checks that take a deferred tree over: none for a sync that merged
 * nothing or chose baseline rows after a conflict, for a base that requires
 * none, and when they cannot be read.
 *
 * @param {{ sync: object, baseBranch: string, gh?: { api: Function }, timeoutMs?: number }} args
 * @returns {Promise<string[]>}
 */
export async function takeoverChecks({ sync, ...read }) {
  if (!mergedBase(sync) || resolvedRows(sync).length > 0) return [];
  return (await readRequiredChecks(read)).ciChecks;
}

/** @returns {Promise<{ ciChecks: string[], unreadable?: string }>} */
async function readRequiredChecks({
  baseBranch,
  gh = defaultGh,
  timeoutMs = MERGE_WAIT_GH_TIMEOUT_MS,
}) {
  try {
    const names = await readBaseRequiredNames({
      api: gh.api,
      base: baseBranch,
      timeoutMs,
    });
    return { ciChecks: [...names].sort() };
  } catch (err) {
    return { ciChecks: [], unreadable: err.message };
  }
}

const coverOf = (storyId, config, head) =>
  readCloseDeferral(storyId, config, head) ??
  readReadyHandoff(storyId, config, head);

function headOf(cwd, gitSpawn) {
  const res = gitSpawn(cwd, 'rev-parse', 'HEAD');
  return res.status === 0 ? res.stdout.trim() || null : null;
}

/** Record HEAD as left to CI. A failed write costs a re-run its shortcut only. */
function record(
  { storyId, config, cwd, gitSpawn },
  { ciChecks, coverageReason },
) {
  try {
    const head = headOf(cwd, gitSpawn);
    if (!head) return;
    recordCloseDeferral(storyId, config, { head, ciChecks, coverageReason });
  } catch (err) {
    Logger.warn(
      `[single-story-close] the CI deferral was not recorded (${err.message}); a close run again at this commit runs every gate`,
    );
  }
}

/**
 * Record the merge wait's own merge of the base as left to CI, so a close run
 * again at it starts no gate. Nothing is recorded when neither a handoff nor
 * a deferral covers `mergedInto`.
 *
 * @param {{ storyId: number, config: object, cwd: string, mergedInto: string|null,
 *   ciChecks: string[], gitSpawn?: typeof defaultGitSpawn }} args
 */
export function rememberDeferral({
  mergedInto,
  ciChecks,
  gitSpawn = defaultGitSpawn,
  ...where
}) {
  const cover = coverOf(where.storyId, where.config, mergedInto);
  if (!cover) return;
  const { coverageReason } = cover;
  record({ ...where, gitSpawn }, { ciChecks, coverageReason });
}

const everyGate = (reason, detail) => ({
  applied: 'full',
  reason,
  ...(detail ? { detail: detail.slice(0, DETAIL_LIMIT) } : {}),
  ciChecks: [],
});

/** The deferral an earlier close recorded at HEAD, when nothing was merged. */
function repeatedDeferral({ storyId, config, cwd, gitSpawn }) {
  const prior = readCloseDeferral(storyId, config, headOf(cwd, gitSpawn));
  if (!prior) return null;
  const { ciChecks, coverageReason } = prior;
  return {
    applied: DEFERRED_TO_CI,
    reason: 'already-deferred',
    ciChecks,
    coverageReason,
  };
}

/**
 * The GitHub read comes last: a close with no `ready` handoff never makes it.
 *
 * @param {{ baseSync: object|null, storyId: number, config: object, baseBranch: string,
 *   cwd: string, gh?: { api: Function }, gitSpawn?: typeof defaultGitSpawn }} args
 * @returns {Promise<{ applied: 'deferred-to-ci'|'full', reason: string, detail?: string,
 *   ciChecks: string[], coverageReason?: string|null }|null>} `null` when nothing
 *   was merged and HEAD was not deferred. `coverageReason` is why the handoff
 *   had already left coverage to CI.
 */
export async function decideRevalidation({
  baseSync,
  baseBranch,
  gh,
  gitSpawn = defaultGitSpawn,
  ...where
}) {
  if (!mergedBase(baseSync)) return repeatedDeferral({ ...where, gitSpawn });
  const rows = resolvedRows(baseSync);
  if (rows.length > 0) return everyGate('conflict-resolved', rows.join(', '));
  const cover = coverOf(where.storyId, where.config, baseSync.creditedCommit);
  if (!cover) return everyGate('no-ready-handoff');
  const { ciChecks, unreadable } = await readRequiredChecks({ baseBranch, gh });
  if (unreadable) return everyGate('required-checks-unreadable', unreadable);
  if (ciChecks.length === 0) return everyGate('no-required-checks');
  const { coverageReason } = cover;
  record({ ...where, gitSpawn }, { ciChecks, coverageReason });
  return {
    applied: DEFERRED_TO_CI,
    reason: 'conflict-free-merge',
    ciChecks,
    coverageReason,
  };
}
