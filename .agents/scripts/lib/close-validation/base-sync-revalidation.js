/**
 * What a base merge means for a branch the handoff had checked: leave the
 * merged tree to the base's required checks, or check it again. A clean merge
 * is left to CI when a `ready` handoff, or an earlier deferral, covers the
 * content it was merged into and the base has a required check.
 */

import { gh as defaultGh } from '../gh-exec.js';
import { gitSpawn as defaultGitSpawn } from '../git-utils.js';
import { Logger } from '../Logger.js';
import {
  checkedIdentity,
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

/** @typedef {{ storyId: number, config: object, baseBranch: string, cwd: string, gitSpawn: typeof defaultGitSpawn }} Where */

/** @param {Where} where @param {string} [ref] */
const identityAt = ({ cwd, baseBranch, config, gitSpawn }, ref) =>
  checkedIdentity({ cwd, ref, baseBranch, config, git: gitSpawn });

/** What vouches for the content at `commit`, `null` when nothing does. */
function coverOf(where, commit) {
  if (!commit) return null;
  const { storyId, config } = where;
  const identity = identityAt(where, commit);
  return (
    readCloseDeferral(storyId, config, identity) ??
    readReadyHandoff(storyId, config, identity)
  );
}

/** Record HEAD as left to CI. A failed write costs a re-run its shortcut only. */
function record(where, ciChecks, { gates, coverageReason }) {
  try {
    const checked = identityAt(where);
    if (!checked) return;
    const deferral = { gates, ciChecks, coverageReason };
    recordCloseDeferral(where.storyId, where.config, checked, deferral);
  } catch (err) {
    Logger.warn(
      `[single-story-close] the CI deferral was not recorded (${err.message}); a close run again over this content runs the handoff`,
    );
  }
}

/**
 * Record the merge wait's own merge of the base as left to CI, so a close run
 * again at it starts no gate. Nothing is recorded when neither a handoff nor
 * a deferral covers `mergedInto`.
 *
 * @param {{ storyId: number, config: object, baseBranch: string, cwd: string,
 *   mergedInto: string|null, ciChecks: string[], gitSpawn?: typeof defaultGitSpawn }} args
 */
export function rememberDeferral({
  mergedInto,
  ciChecks,
  gitSpawn = defaultGitSpawn,
  ...rest
}) {
  const where = { ...rest, gitSpawn };
  const cover = coverOf(where, mergedInto);
  if (cover) record(where, ciChecks, cover);
}

const checkAgain = (reason, detail) => ({
  applied: 'full',
  reason,
  ...(detail ? { detail: detail.slice(0, DETAIL_LIMIT) } : {}),
  ciChecks: [],
});

const deferTo = (reason, ciChecks, { gates, coverageReason }) => ({
  applied: DEFERRED_TO_CI,
  reason,
  ciChecks,
  gates,
  coverageReason,
});

/** The deferral an earlier close recorded for HEAD's content. */
function repeatedDeferral(where) {
  const { storyId, config } = where;
  const prior = readCloseDeferral(storyId, config, identityAt(where));
  return prior && deferTo('already-deferred', prior.ciChecks, prior);
}

/**
 * The GitHub read comes last: a close with no `ready` handoff never makes it.
 *
 * @param {{ baseSync: object|null, storyId: number, config: object, baseBranch: string,
 *   cwd: string, gh?: { api: Function }, gitSpawn?: typeof defaultGitSpawn }} args
 * @returns {Promise<{ applied: 'deferred-to-ci'|'full', reason: string, detail?: string,
 *   ciChecks: string[], gates?: Record<string, string>, coverageReason?: string|null }|null>}
 *   `null` when nothing was merged and HEAD's content was not deferred. `gates`
 *   and `coverageReason` are the handoff's: each gate's outcome, and why it had
 *   already left coverage to CI.
 */
export async function decideRevalidation({
  baseSync,
  storyId,
  config,
  baseBranch,
  cwd,
  gh,
  gitSpawn = defaultGitSpawn,
}) {
  const where = { storyId, config, baseBranch, cwd, gitSpawn };
  if (!mergedBase(baseSync)) return repeatedDeferral(where);
  const rows = resolvedRows(baseSync);
  if (rows.length > 0) return checkAgain('conflict-resolved', rows.join(', '));
  const cover = coverOf(where, baseSync.creditedCommit);
  if (!cover) return checkAgain('no-ready-handoff');
  const { ciChecks, unreadable } = await readRequiredChecks({ baseBranch, gh });
  if (unreadable) return checkAgain('required-checks-unreadable', unreadable);
  if (ciChecks.length === 0) return checkAgain('no-required-checks');
  record(where, ciChecks, cover);
  return deferTo('conflict-free-merge', ciChecks, cover);
}
