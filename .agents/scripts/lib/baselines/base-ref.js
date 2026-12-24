// Which ref a diff-mode run compares its rows with, and whether this checkout
// can reach it.

import fs from 'node:fs';
import path from 'node:path';
import { remoteBaseRef } from '../changed-files.js';
import { EXIT_CONFIG } from './exit-codes.js';
import { gitLine } from './git-base.js';
import { resolveScope } from './scope.js';

function commitExists(ref, opts) {
  const args = ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`];
  return gitLine(args, opts) !== null;
}

/**
 * Whether `cwd` belongs to a repository, readable or not: git also refuses
 * one it does not trust, and that must not pass for a folder without one.
 */
function insideRepository(opts) {
  if (gitLine(['rev-parse', '--git-dir'], opts) !== null) return true;
  for (let dir = path.resolve(opts.cwd ?? process.cwd()); ; ) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** The fetch that makes `ref` (a remote-tracking name or a commit) resolve. */
function fetchFor(ref, opts) {
  const shallow =
    gitLine(['rev-parse', '--is-shallow-repository'], opts) === 'true';
  const branch = ref.startsWith('origin/') ? ref.slice('origin/'.length) : null;
  const refspec = branch
    ? `+refs/heads/${branch}:refs/remotes/origin/${branch}`
    : ref;
  return `git fetch ${shallow ? '--unshallow ' : ''}origin ${refspec}`;
}

function unresolvedBaseError(problem, ref, opts) {
  const err = new Error(
    `[check-baselines] ${problem}, so there is no base to compare with. ` +
      'Check out with full history (actions/checkout: `fetch-depth: 0`), or ' +
      `run \`${fetchFor(ref, opts)}\`, or point BASELINE_REF at a commit ` +
      'this checkout has.',
  );
  err.code = 'EXIT_CONFIG';
  err.exitCode = EXIT_CONFIG;
  err.baseRef = ref;
  return err;
}

/**
 * The ref a diff-mode run compares with. A named `envRef` is used as given.
 * Else it is the merge base of `HEAD` and `origin/<baseBranch>` (the local
 * branch when there is no such remote ref), so a branch that is behind is
 * not blamed for rows its base improved since.
 *
 * A folder with no repository keeps the bare name: the read then finds no
 * baseline and the gate reports the skip.
 *
 * @param {{ envRef?: string|null, baseBranch?: string, cwd?: string }} args
 * @returns {string}
 * @throws {Error} `EXIT_CONFIG` when a repository cannot resolve it.
 */
function resolveBaseRef({ envRef, baseBranch = 'main', cwd }) {
  const opts = { cwd };
  const names = envRef ? [envRef] : [remoteBaseRef(baseBranch), baseBranch];
  const name = names.find((ref) => commitExists(ref, opts));
  if (!name) return unresolvedName(names, opts);
  return envRef || resolveMergeBase(name, opts);
}

/**
 * The merge base of `HEAD` and `ref`.
 *
 * @param {string} ref
 * @param {{ cwd?: string }} opts
 * @returns {string}
 * @throws {Error} `EXIT_CONFIG` when this checkout has none.
 */
export function resolveMergeBase(ref, opts) {
  const mergeBase = gitLine(['merge-base', 'HEAD', ref], opts);
  if (mergeBase) return mergeBase;
  throw unresolvedBaseError(
    `HEAD and ${ref} have no merge base in this checkout`,
    ref,
    opts,
  );
}

function unresolvedName(names, opts) {
  if (!insideRepository(opts)) return names.at(-1);
  throw unresolvedBaseError(
    `the base ref ${names[0]} does not resolve in this checkout`,
    names[0],
    opts,
  );
}

/**
 * Whether the tree at `ref` lists `file`: a `null` read of a listed file is
 * a blob git could not produce, not an absent baseline.
 *
 * @param {{ cwd?: string }} [opts]
 */
export function isListedAtRef(ref, file, opts = {}) {
  const args = ['ls-tree', '--full-tree', '--name-only', ref, '--', file];
  return Boolean(gitLine(args, opts));
}

/**
 * The one scope every gate of a run shares, its base ref resolved: a base
 * that a repository cannot resolve throws `EXIT_CONFIG` before any gate runs.
 *
 * @param {{ env?: object, baseBranch?: string, cwd?: string }} args
 */
export function resolveRunScope({ env, baseBranch, cwd }) {
  const scope = resolveScope({
    envScope: env?.BASELINE_SCOPE,
    envRef: env?.BASELINE_REF,
  });
  if (scope.mode === 'full') return scope;
  const ref = resolveBaseRef({ envRef: scope.ref, baseBranch, cwd });
  return Object.freeze({ ...scope, ref });
}
