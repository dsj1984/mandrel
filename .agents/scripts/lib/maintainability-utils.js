import path from 'node:path';
import { canonicalise as canonicalisePath } from './baselines/path-canon.js';
import { isScorableSourceFile } from './source-extensions.js';
import { globMatcher, isGlobMatch } from './util/glob-match.js';
import { walkFiles } from './util/paths.js';

/**
 * Directory names `scanDirectory` never descends into — the CRAP and
 * cyclomatic walk. Exported so the baseline-audit lens judges a dead
 * `ignoreGlobs` entry against this exact walk instead of a copy of it.
 */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'temp',
  '.worktrees',
  'coverage',
  '.next',
]);

/**
 * Compiled matchers plus a per-path verdict memo, keyed on the pattern list:
 * `isGlobMatch()` recompiles per call, and the gates ask about the
 * same path once per CRAP row. Inputs are immutable config, so it is bounded.
 * `\u0000` is the join separator because it cannot occur in a glob, so two
 * different lists cannot collide onto one key.
 *
 * @type {Map<string, {matchers: ((path: string) => boolean)[], verdicts: Map<string, boolean>}>}
 */
const IGNORE_MATCHER_CACHE = new Map();

/**
 * Non-string patterns are dropped rather than compiled.
 *
 * @returns {{matchers: ((path: string) => boolean)[], verdicts: Map<string, boolean>}}
 */
function ignoreMatcherEntry(ignoreGlobs) {
  const key = ignoreGlobs.join('\u0000');
  let entry = IGNORE_MATCHER_CACHE.get(key);
  if (entry) return entry;
  entry = {
    matchers: ignoreGlobs
      .filter((g) => typeof g === 'string')
      .map((g) => globMatcher(g, { dot: true })),
    verdicts: new Map(),
  };
  IGNORE_MATCHER_CACHE.set(key, entry);
  return entry;
}

/**
 * The single ignore-glob test: the full-scope walk and the diff-scope refresh
 * both funnel through it, or an ignored file could poison the
 * `rollup["*"].min` floor in one scope. `{ dot: true }` lets `.agents/`
 * match.
 *
 * @param {string} filePath absolute or relative path to the source file
 * @param {string[]} ignoreGlobs glob patterns; empty/absent is a no-op
 * @param {string} [cwd] root for repo-relative resolution; defaults to cwd
 * @returns {boolean} true when the file matches at least one ignore glob
 */
function canonicalRelPath(filePath, matchCwd) {
  const absFilePath = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(matchCwd, filePath);
  const rawRel = path.relative(matchCwd, absFilePath).replace(/\\/g, '/');
  return canonicalisePath(rawRel);
}

/**
 * @param {{matchers: ((path: string) => boolean)[], verdicts: Map<string, boolean>}} entry
 */
function memoisedIgnoreVerdict(entry, relPath) {
  const memoised = entry.verdicts.get(relPath);
  if (memoised !== undefined) return memoised;
  const verdict = entry.matchers.some((isMatch) => isMatch(relPath));
  entry.verdicts.set(relPath, verdict);
  return verdict;
}

export function isIgnoredByGlobs(filePath, ignoreGlobs = [], cwd) {
  if (!Array.isArray(ignoreGlobs) || ignoreGlobs.length === 0) return false;
  const matchCwd = cwd ?? process.cwd();
  return memoisedIgnoreVerdict(
    ignoreMatcherEntry(ignoreGlobs),
    canonicalRelPath(filePath, matchCwd),
  );
}

function skipVanishedDir(err) {
  if (err?.code !== 'ENOENT') throw err;
}

/**
 * Recursively collect scorable source files, using the shared extension set
 * so the walk and coverage freshness cannot drift apart.
 *
 * @param {{ ignoreGlobs?: string[], cwd?: string }} [opts]
 */
export function scanDirectory(dir, fileList = [], opts = {}) {
  const { ignoreGlobs = [], cwd: optsCwd } = opts;
  const matchCwd = optsCwd ?? process.cwd();
  const found = walkFiles(dir, {
    skipDirs: IGNORED_DIRS,
    filter: (abs, dirent) =>
      dirent.isFile() &&
      isScorableSourceFile(dirent.name) &&
      !isIgnoredByGlobs(abs, ignoreGlobs, matchCwd),
    onError: skipVanishedDir,
  });
  for (const file of found) fileList.push(file);
  return fileList;
}
