/**
 * phases/pull-request.js — open, reuse, or decline to open the Story's PR.
 *
 * A MERGED PR that contains the branch tip is reported as the outcome, not
 * treated as absent: a resumed close whose original PR auto-merged would
 * otherwise open a second PR and squash an empty commit onto `main`. Creation
 * is also refused on a positively empty diff; an unenumerable one fails open.
 */

import {
  readDeferralMarker,
  rewriteDeferralLines,
} from '../../../coverage-deferral.js';
import { gh as defaultGh } from '../../../gh-exec.js';
import { gitSpawn as defaultGitSpawn } from '../../../git-utils.js';
import { Logger } from '../../../Logger.js';
import { computeChangeSet as defaultComputeChangeSet } from '../../change-set.js';
import { probeContentEquivalent } from '../../git-cleanup/phases/git-probes.js';
import { resolveStoryHeadPr } from '../../story-head-pr.js';
import { buildPullRequestFields } from './normalize-pr-title.js';
import { syncRefreshLine } from './pr-body-sync.js';

/**
 * Prefers `origin/<base>`: the local ref can trail by exactly the merge that
 * makes the diff empty. Unenumerable is NOT empty.
 *
 * @returns {{ empty: boolean, baseRef: string|null }}
 */
function probeEmptyDiff({ cwd, baseBranch, storyBranch, computeChangeSet }) {
  for (const baseRef of [`origin/${baseBranch}`, baseBranch]) {
    const set = computeChangeSet({ baseRef, headRef: storyBranch, cwd });
    if (!set.enumerated) continue;
    return { empty: (set.files ?? []).length === 0, baseRef };
  }
  return { empty: false, baseRef: null };
}

/** `--pr` when an older PR merged: without it confirm would resolve none. */
function confirmCommand(storyId, mergedPr) {
  const pr = mergedPr?.number ? ` --pr ${mergedPr.number}` : '';
  return `node .agents/scripts/single-story-confirm-merge.js --story ${storyId}${pr}`;
}

function emptyDiffError({ storyBranch, baseRef, storyId, mergedPr }) {
  return new Error(
    `[single-story-close] refusing to open a pull request for ${storyBranch}: ` +
      `the head-versus-base diff (${baseRef}...${storyBranch}) contains no files. ` +
      'An empty diff has nothing to merge, and a PR opened on it can only squash an empty ' +
      'commit onto the base branch. If the work already landed, confirm the merge instead: ' +
      confirmCommand(storyId, mergedPr),
  );
}

/**
 * After a squash merge the three-dot diff still lists the merged files, so a
 * tip that adds only a base sync needs a merged-tree comparison. An
 * inconclusive probe (old git, a conflict) lets the PR open.
 */
function assertUnmergedContent({
  cwd,
  baseBranch,
  storyBranch,
  storyId,
  mergedPr,
  gitSpawnFn,
}) {
  gitSpawnFn(cwd, 'fetch', 'origin', baseBranch);
  const base = `origin/${baseBranch}`;
  const probe = probeContentEquivalent({
    cwd,
    base,
    branch: storyBranch,
    spawn: gitSpawnFn,
  });
  if (!probe.equivalent) return;
  throw new Error(
    `[single-story-close] refusing to open a pull request for ${storyBranch}: ` +
      `merging it into ${base} would change nothing, and ${mergedPr.url} already merged from this branch. ` +
      `If that PR landed this Story, confirm it: ${confirmCommand(storyId, mergedPr)}`,
  );
}

/**
 * The head's PR, or `none` when the listing fails. Throws on `unknown`: "it
 * landed" could mark unmerged work done, "it did not" could open a duplicate.
 */
async function readHeadPr({ gh, storyBranch, cwd, gitSpawnFn }) {
  let head;
  try {
    head = await resolveStoryHeadPr({
      gh,
      storyBranch,
      cwd,
      gitSpawnFn,
      fields: ['body'],
    });
  } catch (err) {
    Logger.warn?.(
      `[single-story-close] ⚠️ \`gh pr list\` probe failed (continuing to create): ${err?.message ?? err}`,
    );
    return { kind: 'none' };
  }
  if (head.kind === 'unknown') {
    throw new Error(
      `[single-story-close] cannot tell whether ${head.url} landed ${storyBranch}: ` +
        `could not read ${head.detail}. Nothing was opened or marked done; re-run close.`,
    );
  }
  return head;
}

/**
 * A reused PR must carry this run's deferral marker, or confirm-merge skips
 * the CI ratchet. A null reason may mean "not measured", so no strip.
 */
export async function syncDeferralMarker({ gh, url, body, coverageDeferred }) {
  if (!coverageDeferred || readDeferralMarker(body) === coverageDeferred) {
    return;
  }
  try {
    await gh.pr.edit(url, [
      '--body',
      rewriteDeferralLines(body, coverageDeferred),
    ]);
  } catch (err) {
    throw new Error(
      `[single-story-close] could not write \`Coverage-deferred: ${coverageDeferred}\` onto ${url}: ${err?.message ?? err}`,
    );
  }
}

/**
 * Bring a reused open PR's key lines in step with this run.
 *
 * @returns {Promise<{ url: string, alreadyMerged: false, created: false }>}
 */
async function reuseOpenPullRequest({ gh, url, row, coverageDeferred, read }) {
  const body = await syncRefreshLine({ gh, url, body: row?.body, read });
  await syncDeferralMarker({ gh, url, body, coverageDeferred });
  return { url, alreadyMerged: false, created: false };
}

/**
 * @param {{
 *   cwd: string,
 *   storyId: number,
 *   storyTitle: string,
 *   storyBody?: string,
 *   storyBranch: string,
 *   baseBranch: string,
 *   config?: object,
 *   gh?: ReturnType<typeof import('../../../gh-exec.js').createGh>,
 *   computeChangeSetFn?: typeof defaultComputeChangeSet,
 *   gitSpawnFn?: typeof defaultGitSpawn,
 *   progress?: (tag: string, msg: string) => void,
 *   coverageDeferred?: 'over-budget'|'suite-of-record-ci'|'base-sync-ci'|null,
 * }} args
 * @returns {Promise<{ url: string, alreadyMerged: boolean, created: boolean }>}
 */
export async function ensurePullRequestWith({
  cwd = process.cwd(),
  storyId,
  storyTitle,
  storyBody = '',
  storyBranch,
  baseBranch,
  config,
  gh = defaultGh,
  computeChangeSetFn = defaultComputeChangeSet,
  gitSpawnFn = defaultGitSpawn,
  progress = () => {},
  coverageDeferred = null,
}) {
  // `gh-exec` spawns `gh` in the process cwd, not `cwd`.
  const head = await readHeadPr({ gh, storyBranch, cwd, gitSpawnFn });
  if (head.kind === 'open') {
    progress('PR', `Reusing existing PR: ${head.url}`);
    return reuseOpenPullRequest({
      gh,
      url: head.url,
      row: head.row,
      coverageDeferred,
      read: { storyBranch, baseBranch, cwd, config },
    });
  }
  if (head.kind === 'landed') {
    progress(
      'PR',
      `✅ PR for ${storyBranch} is already MERGED: ${head.url} — ` +
        'reporting that outcome instead of opening a second PR.',
    );
    return { url: head.url, alreadyMerged: true, created: false };
  }

  const mergedPr = head.kind === 'superseded' ? head : null;
  if (mergedPr) {
    progress(
      'PR',
      `${mergedPr.url} merged an earlier delivery; ${storyBranch} has moved past it.`,
    );
    assertUnmergedContent({
      cwd,
      baseBranch,
      storyBranch,
      storyId,
      mergedPr,
      gitSpawnFn,
    });
  }
  const emptyDiff = probeEmptyDiff({
    cwd,
    baseBranch,
    storyBranch,
    computeChangeSet: computeChangeSetFn,
  });
  if (emptyDiff.empty) {
    throw emptyDiffError({
      storyBranch,
      baseRef: emptyDiff.baseRef,
      storyId,
      mergedPr,
    });
  }

  progress('PR', `Opening PR for ${storyBranch} → ${baseBranch}...`);
  const { title, body } = buildPullRequestFields({
    storyTitle,
    storyId,
    storyBody,
    storyBranch,
    baseBranch,
    cwd,
    config,
    progress,
    coverageDeferred,
  });
  try {
    const createResult = await gh.pr.create([
      '--base',
      baseBranch,
      '--head',
      storyBranch,
      '--title',
      title,
      '--body',
      body,
    ]);
    const url = (createResult?.stdout ?? '').trim();
    progress('PR', `✅ Opened: ${url}`);
    return { url, alreadyMerged: false, created: true };
  } catch (err) {
    throw new Error(
      `[single-story-close] \`gh pr create\` failed: ${err?.message ?? err}`,
    );
  }
}
