/**
 * story-head-pr.js — the one answer to "did a PR on `story-<id>` land this
 * Story?". A re-delivered Story reuses its branch name, so a MERGED row alone
 * may belong to the previous delivery: it counts only when the merged head
 * contains every surviving branch tip.
 */

import { gh as defaultGh } from '../gh-exec.js';
import { gitSpawn as defaultGitSpawn } from '../git-utils.js';
import { parsePrNumberFromUrl } from '../github-url.js';
import { probeAncestry } from './git-cleanup/phases/merged-tip.js';

const HEAD_PR_FIELDS = Object.freeze([
  'url',
  'state',
  'mergedAt',
  'headRefOid',
]);

const rowState = (row) => {
  const state = String(row?.state ?? '').toUpperCase();
  if (state === 'MERGED' || (state !== 'OPEN' && row?.mergedAt))
    return 'MERGED';
  // No recognizable state reads as live: guessing "no PR" opens a duplicate.
  return state === 'CLOSED' ? 'CLOSED' : 'OPEN';
};

/** Newest row per state; `gh pr list` answers newest first. */
function newestByState(rows) {
  const newest = {};
  for (const [index, row] of (Array.isArray(rows) ? rows : []).entries()) {
    const url = String(row?.url ?? '').trim();
    const number = Number(row?.number) || parsePrNumberFromUrl(url);
    if (!url && !number) continue;
    newest[rowState(row)] ??= { index, row, url, number };
  }
  return newest;
}

function firstSha(stdout) {
  return String(stdout ?? '')
    .trim()
    .split(/\s+/)[0];
}

/**
 * Surviving tips, local then origin. Only `ls-remote`'s "no such ref" (exit
 * 2) proves the remote gone; an unreadable tip is `''`.
 */
function survivingTips({ cwd, storyBranch, spawn }) {
  const ref = `refs/heads/${storyBranch}`;
  const tips = [];
  const local = spawn(cwd, 'show-ref', '--verify', ref);
  if (local.status === 0) tips.push({ from: ref, sha: firstSha(local.stdout) });
  const remote = spawn(cwd, 'ls-remote', '--exit-code', 'origin', ref);
  if (remote.status !== 2) {
    const sha = remote.status === 0 ? firstSha(remote.stdout) : '';
    tips.push({ from: `origin ${ref}`, sha });
  }
  return tips;
}

/** Ancestry, fetching the PR head and branch once when an object is absent. */
function tipAncestry({ cwd, storyBranch, spawn, tip, merged }) {
  const probe = () =>
    probeAncestry({
      cwd,
      ancestorSha: tip.sha,
      descendantSha: merged.row.headRefOid,
      spawn,
    });
  const first = probe();
  if (first.outcome !== 'error') return first;
  for (const ref of [
    `refs/pull/${merged.number}/head`,
    `refs/heads/${storyBranch}`,
  ]) {
    spawn(cwd, 'fetch', '--no-tags', 'origin', ref);
  }
  return probe();
}

/** @returns {{ kind: 'landed'|'superseded'|'unknown', detail?: string }} */
function classifyMerged(args) {
  const { merged } = args;
  let unreadable = null;
  for (const tip of survivingTips(args)) {
    if (!tip.sha) {
      unreadable ??= `the tip of ${tip.from}`;
      continue;
    }
    if (!merged.row.headRefOid) {
      unreadable ??= `the head commit of PR #${merged.number}`;
      continue;
    }
    if (tip.sha === merged.row.headRefOid) continue;
    const { outcome, reason } = tipAncestry({ ...args, tip });
    // Past the merged head, or rewritten: work that PR never carried.
    if (outcome === 'not-ancestor') return { kind: 'superseded' };
    if (outcome === 'error') {
      unreadable ??= `whether PR #${merged.number} contains ${tip.from} (${reason})`;
    }
  }
  return unreadable
    ? { kind: 'unknown', detail: unreadable }
    : { kind: 'landed' };
}

/**
 * Classify the PRs on a Story branch. OPEN wins, then the newest MERGED, then
 * the newest CLOSED. `landed` is the only kind that proves the Story merged:
 *
 * - `superseded`: a surviving tip holds work the merged PR does not.
 * - `unknown`: `detail` names the tip or head that could not be read.
 *
 * `closed` on those two is a CLOSED PR newer than the merged one, if any.
 * Throws when the PR listing fails.
 *
 * @param {{ gh: object, storyBranch: string, cwd: string, fields?: string[], gitSpawnFn?: typeof defaultGitSpawn }} args
 * @returns {Promise<{ kind: 'none'|'open'|'landed'|'superseded'|'unknown'|'closed', url?: string, number?: number|null, row?: object, closed?: object|null, detail?: string }>}
 */
export async function resolveStoryHeadPr({
  gh,
  storyBranch,
  cwd,
  fields = [],
  gitSpawnFn = defaultGitSpawn,
}) {
  const rows = await gh.pr.list(
    ['--head', storyBranch, '--state', 'all'],
    [...HEAD_PR_FIELDS, ...fields],
  );
  const { OPEN, MERGED, CLOSED } = newestByState(rows);
  if (OPEN) return { kind: 'open', ...OPEN };
  if (!MERGED) return CLOSED ? { kind: 'closed', ...CLOSED } : { kind: 'none' };
  const verdict = classifyMerged({
    cwd,
    storyBranch,
    spawn: gitSpawnFn,
    merged: MERGED,
  });
  const closed = CLOSED && CLOSED.index < MERGED.index ? CLOSED : null;
  return { ...MERGED, ...verdict, closed };
}

/**
 * The PR that landed a close context's Story, or `null`.
 *
 * @param {{ storyBranch: string, options: { cwd: string } }} ctx
 * @param {{ gh?: object, git?: { gitSpawn: Function } }} deps
 */
export async function resolveLandedPr({ storyBranch, options }, { gh, git }) {
  const head = await resolveStoryHeadPr({
    gh: gh ?? defaultGh,
    storyBranch,
    cwd: options.cwd,
    gitSpawnFn: git?.gitSpawn,
  });
  return head.kind === 'landed' ? head : null;
}
