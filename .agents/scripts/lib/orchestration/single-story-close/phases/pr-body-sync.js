/**
 * pr-body-sync.js — the baseline kinds a Story branch deliberately refreshed,
 * and the PR-body `Baseline-refresh:` line that carries them through a squash.
 */

import {
  REFRESH_TAG,
  readRefreshKinds,
  refreshLines,
  rewriteRefreshLine,
} from '../../../baselines/refresh-line.js';
import { getQuality } from '../../../config/quality.js';
import { gitSpawn as defaultGitSpawn } from '../../../git-utils.js';
import { Logger as DefaultLogger } from '../../../Logger.js';
import {
  KNOWN_KINDS,
  resolveBaselinePath,
} from '../../check-baselines/phases/parse-args.js';

const RECORD_SEP = '\u0000';

function baselineKindsByPath(config) {
  const gates = getQuality(config)?.gates ?? {};
  const byPath = new Map();
  for (const kind of KNOWN_KINDS) {
    const baselinePath = resolveBaselinePath(kind, gates[kind]);
    if (baselinePath) byPath.set(baselinePath, kind);
  }
  return byPath;
}

/** The kinds that commit no baseline file, so a commit body has to name them. */
function filelessKinds(config) {
  const withFile = new Set(baselineKindsByPath(config).values());
  return KNOWN_KINDS.filter((kind) => !withFile.has(kind));
}

/**
 * Kinds whose baseline file a branch commit with the refresh tag in its
 * subject changed, and the kinds without a file that the body line of one of
 * the branch's own commits names, sorted. `null` when git cannot answer, so a
 * reused PR's line is left as it is rather than stripped.
 *
 * @param {{ storyBranch: string, baseBranch: string, cwd?: string,
 *   gitSpawn?: typeof defaultGitSpawn, config?: object,
 *   logger?: { warn?: Function } }} args
 * @returns {string[]|null}
 */
function readRefreshedKinds({
  storyBranch,
  baseBranch,
  cwd = process.cwd(),
  gitSpawn = defaultGitSpawn,
  config,
  logger = DefaultLogger,
}) {
  if (!storyBranch || !baseBranch) return null;
  const byPath = baselineKindsByPath(config);
  const range = `${baseBranch}..${storyBranch}`;
  const log = (...args) => {
    let result;
    try {
      result = gitSpawn(cwd, 'log', ...args);
    } catch (err) {
      result = { status: 'n/a', stderr: err?.message ?? err };
    }
    if (result?.status === 0) return String(result.stdout ?? '');
    logger?.warn?.(
      `[pr-body-sync] git log ${range} for baseline refreshes failed (status=${result?.status ?? 'n/a'}); leaving the Baseline-refresh line unset.`,
    );
    return null;
  };
  const refreshes = log(
    '--format=%x00%s',
    '--name-only',
    range,
    '--',
    ...byPath.keys(),
  );
  // First parents only: a merged base commit may carry a line of its own.
  const bodies = log('--first-parent', '--format=%b', range);
  if (refreshes === null || bodies === null) return null;
  const named = readRefreshKinds(bodies);
  const fileless = filelessKinds(config).filter((k) => named.includes(k));
  return [...kindsFromLog(refreshes, byPath), ...fileless].sort();
}

/** `--format=%x00%s --name-only` records: a subject line, then its files. */
function kindsFromLog(stdout, byPath) {
  const kinds = new Set();
  for (const record of stdout.split(RECORD_SEP)) {
    const [subject = '', ...files] = record.split('\n');
    if (!subject.includes(REFRESH_TAG)) continue;
    for (const file of files) {
      const kind = byPath.get(file.trim());
      if (kind) kinds.add(kind);
    }
  }
  return kinds;
}

/** The new PR body's `Baseline-refresh:` block; empty when none or unreadable. */
export function refreshBlock(read) {
  return refreshLines(readRefreshedKinds(read) ?? []);
}

/**
 * A reused PR's `Baseline-refresh:` line must match the branch, or a squash
 * from the body is ejected by the baseline gate. An unreadable branch leaves
 * it as it is; a failed edit fails close.
 *
 * @param {{ gh: { pr: { edit: Function } }, url: string, body?: string,
 *   read: Parameters<typeof readRefreshedKinds>[0] }} args
 * @returns {Promise<string|undefined>} the body the PR now carries.
 */
export async function syncRefreshLine({ gh, url, body, read }) {
  const kinds = readRefreshedKinds(read);
  if (kinds === null) return body;
  if (readRefreshKinds(body).join(',') === kinds.join(',')) return body;
  const next = rewriteRefreshLine(body, kinds);
  try {
    await gh.pr.edit(url, ['--body', next]);
  } catch (err) {
    throw new Error(
      `[single-story-close] could not sync the \`Baseline-refresh:\` line on ${url}: ${err?.message ?? err}`,
    );
  }
  return next;
}
