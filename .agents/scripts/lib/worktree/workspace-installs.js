/**
 * Whether a monorepo checkout holds dependencies outside its root
 * `node_modules`. Placing only the root folder in a worktree would leave such
 * a workspace package unable to resolve them, while the completed-install
 * check, which reads the root alone, still passes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';
import { globMatcher } from '../util/glob-match.js';

/** `null` when the file is absent or unparseable. */
function readManifest(file, parse) {
  try {
    return parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** `package.json#workspaces` (array or `{ packages }`) and pnpm's `packages`. */
function workspaceGlobs(root) {
  const ws = readManifest(
    path.join(root, 'package.json'),
    JSON.parse,
  )?.workspaces;
  const pnpm = readManifest(path.join(root, 'pnpm-workspace.yaml'), load);
  return [ws, ws?.packages, pnpm?.packages]
    .filter(Array.isArray)
    .flat()
    .filter((glob) => typeof glob === 'string');
}

function isInside(dir, parent) {
  const rel = path.relative(parent, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Workspace package directories, relative and `/`-separated. The root itself
 * (`.`, `**`) is not one, and dot folders such as `.worktrees/` never match.
 */
function workspacePackageDirs(root) {
  const globs = workspaceGlobs(root);
  const negated = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  const isNegated = globMatcher(negated);
  return globs
    .filter((g) => !g.startsWith('!'))
    .flatMap((glob) =>
      fs.globSync(path.posix.join(glob, 'package.json'), {
        cwd: root,
        exclude: (name) => name === 'node_modules',
      }),
    )
    .map((file) => path.dirname(file).replaceAll(path.sep, '/'))
    .filter((dir) => dir !== '.' && !isNegated(dir));
}

/** A folder holding only dot entries (`.vite`, `.bin`) is a cache. */
function holdsPackages(nodeModules) {
  try {
    return fs.readdirSync(nodeModules).some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}

/**
 * The first workspace package of `root` with packages installed in its own
 * `node_modules`, or `null`.
 *
 * @param {string} root
 * @param {{ worktreeRoot?: string }} [opts] Trees under it are other Stories'.
 * @returns {string|null}
 */
export function findNestedInstall(root, { worktreeRoot } = {}) {
  // Not when `root` is itself a worktree there: all of it would be skipped.
  const skipRoot =
    worktreeRoot && !isInside(root, worktreeRoot) ? worktreeRoot : null;
  const nested = workspacePackageDirs(root).find((dir) => {
    const abs = path.join(root, dir);
    if (skipRoot && isInside(abs, skipRoot)) return false;
    return holdsPackages(path.join(abs, 'node_modules'));
  });
  return nested ?? null;
}
