/**
 * The two trees the duplication gate compares, each scanned in this run: the
 * files in the checkout, and a commit's tree laid out in a temp folder.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toPosix } from '../util/paths.js';
import {
  readLineCount,
  relativeToCwd,
  scanDuplication,
} from './duplication-scanner.js';
import {
  extractTreeFiles,
  gitLine,
  listTreeFiles,
  readRenamesFromGit,
} from './git-base.js';

/** The gate's folders relative to `cwd`; `.` is the whole tree. */
function targetDirsOf({ targetDirs }, cwd) {
  return relativeToCwd(targetDirs, cwd).map(
    (dir) => toPosix(path.relative(cwd, path.resolve(cwd, dir))) || '.',
  );
}

function scanTree(gateBlock, root, dirs, ignoreGlobs) {
  return scanDuplication({
    // A folder the tree does not have holds no files.
    targetDirs: dirs.filter((dir) => existsSync(path.join(root, dir))),
    cwd: root,
    ignoreGlobs,
    additionalFormats: gateBlock.additionalFormats,
  });
}

function nulList(out) {
  return (out ?? '').split('\u0000').filter(Boolean);
}

/** A glob that matches the path itself, or all it holds when it is a folder. */
function globOf(file, isFolder) {
  const literal = file.replace(/[*?[\]{}]/g, '[$&]');
  return isFolder ? `${literal.replace(/\/$/, '')}/**` : literal;
}

/**
 * Globs for the files of the checkout no commit of this repository holds: the
 * ones git ignores, and submodules. The base tree has none of them, so a
 * clone they share with a tracked file would read as a rise.
 */
function foreignGlobs(dirs, cwd) {
  const list = (...args) =>
    nulList(gitLine(['ls-files', '-z', ...args, '--', ...dirs], { cwd }));
  const ignored = list(
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  );
  const submodules = list('--stage').filter((e) => e.startsWith('160000 '));
  return [
    ...ignored.map((file) => globOf(file, file.endsWith('/'))),
    ...submodules.map((e) => globOf(e.slice(e.indexOf('\t') + 1), true)),
  ];
}

/**
 * Rows for the files in the checkout, each with its clone partners.
 *
 * @param {{ targetDirs: string[], ignoreGlobs?: string[], additionalFormats?: string[] }} gateBlock
 * @param {string} cwd
 */
export function scanCheckout(gateBlock, cwd) {
  const dirs = targetDirsOf(gateBlock, cwd);
  return scanTree(gateBlock, cwd, dirs, [
    ...(gateBlock.ignoreGlobs ?? []),
    ...foreignGlobs(dirs, cwd),
  ]);
}

/**
 * Rows for the tree at `commit`, laid out under the names its files have at
 * `HEAD`: a branch that only renames files then scans the same tree twice. A
 * `headRows` file that is there without a clone gets a zero row, so only a
 * file the tree does not have is left without one.
 *
 * @param {object} gateBlock as {@link scanCheckout} takes it
 * @param {{ commit: string, cwd: string, headRows: Array<{ path: string }> }} args
 * @returns {{ rows: object[], renames: Map<string, string> }} `renames` maps
 *   a file's name at `HEAD` to its name at `commit`.
 * @throws when git cannot read or write the tree
 */
export function scanCommit(gateBlock, { commit, cwd, headRows }) {
  const dirs = targetDirsOf(gateBlock, cwd);
  const renames = readRenamesFromGit(commit, { cwd });
  const headNames = new Map([...renames].map(([to, from]) => [from, to]));
  const files = listTreeFiles(commit, { cwd })
    .map((file) => ({ ...file, path: headNames.get(file.path) ?? file.path }))
    .filter((file) =>
      dirs.some((dir) => dir === '.' || file.path.startsWith(`${dir}/`)),
    );
  const temp = mkdtempSync(path.join(tmpdir(), 'mandrel-duplication-'));
  try {
    const root = path.join(temp, 'tree');
    mkdirSync(root);
    extractTreeFiles(files, root, { cwd });
    // Relative to the checkout, a glob holds in this copy of it too.
    const globs = relativeToCwd(gateBlock.ignoreGlobs ?? [], cwd);
    const rows = scanTree(gateBlock, root, dirs, globs);
    return {
      rows: [...rows, ...cleanRows(headRows, rows, files, root)],
      renames,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function cleanRows(headRows, rows, files, root) {
  const scored = new Set(rows.map((row) => row.path));
  const present = new Set(files.map((file) => file.path));
  return headRows
    .map((row) => row.path)
    .filter((file) => present.has(file) && !scored.has(file))
    .map((file) => ({
      path: file,
      duplicatedLines: 0,
      totalLines: readLineCount(path.join(root, file)),
      percentage: 0,
      partners: [],
    }));
}

/**
 * Whether the checkout adds no line below the gate's folders since `commit`.
 * Deleting code can still raise a count: it joins two fragments, or drops the
 * file jscpd had paired the others with.
 *
 * @param {object} gateBlock as {@link scanCheckout} takes it
 * @param {{ commit: string, cwd: string }} args
 */
export function onlyDeletes(gateBlock, { commit, cwd }) {
  const dirs = targetDirsOf(gateBlock, cwd);
  const stat = gitLine(['diff', '--numstat', '-M', commit, '--', ...dirs], {
    cwd,
  });
  const untracked = gitLine(
    ['ls-files', '--others', '--exclude-standard', '--', ...dirs],
    { cwd },
  );
  return (
    stat !== null &&
    untracked === '' &&
    stat.split('\n').every((line) => line === '' || line.startsWith('0\t'))
  );
}
