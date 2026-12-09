/**
 * The managed worktree root every stage resolves the same way, and where a
 * Mandrel-created Story worktree sits under it. A root may lie outside the
 * repository; only unsafe locations are refused.
 */

import os from 'node:os';
import path from 'node:path';
import { SHELL_INJECTION_RE_STRICT } from '../config-schema-shared.js';
import { canonicalPath } from '../worktree/canonical-path.js';
import { WORKTREE_ISOLATION_DEFAULTS } from './worktree-isolation.js';

/** The default managed root, and the legacy one, relative to the main checkout. */
export const LEGACY_WORKTREE_DIR = WORKTREE_ISOLATION_DEFAULTS.root;
const WORKTREE_ROOT_ENV = 'MANDREL_WORKTREE_ROOT';
const ROOT_KEY = 'delivery.worktreeIsolation.root';

function expandHome(value, home) {
  if (value === '~') return home;
  return /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value;
}

function fold(p, platform) {
  return platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Why `value` cannot be a managed root, or `null`. Lying outside the
 * repository is not a problem.
 *
 * @param {{ baseDir: string, home?: string, platform?: NodeJS.Platform }} opts
 */
export function worktreeRootProblem(
  value,
  { baseDir, home = os.homedir(), platform = process.platform },
) {
  if (typeof value !== 'string' || value.trim() === '') return 'is empty';
  if (SHELL_INJECTION_RE_STRICT.test(value)) {
    return 'contains shell meta-characters';
  }
  const abs = fold(
    canonicalPath(path.resolve(baseDir, expandHome(value, home))),
    platform,
  );
  if (abs === fold(path.parse(abs).root, platform)) {
    return 'resolves to the filesystem root';
  }
  if (abs === fold(canonicalPath(home), platform)) {
    return 'resolves to the home directory';
  }
  if (abs.split(path.sep).includes('.git')) {
    return 'resolves inside a .git directory';
  }
  return containsCheckout(abs, fold(canonicalPath(baseDir), platform));
}

/** A root at or above the checkout would make the checkout itself managed. */
function containsCheckout(abs, checkout) {
  const rel = path.relative(abs, checkout);
  const above = rel === '' || !(rel.startsWith('..') || path.isAbsolute(rel));
  return above ? 'resolves to or above the main checkout' : null;
}

function rootValue(config, env) {
  const fromEnv = env?.[WORKTREE_ROOT_ENV];
  if (fromEnv) return { value: fromEnv, source: 'env', key: WORKTREE_ROOT_ENV };
  const wi =
    config?.delivery?.worktreeIsolation ??
    config?.worktreeIsolation ??
    config ??
    {};
  return wi.root == null
    ? { value: LEGACY_WORKTREE_DIR, source: 'default', key: ROOT_KEY }
    : { value: wi.root, source: 'config', key: ROOT_KEY };
}

/**
 * The managed root: `MANDREL_WORKTREE_ROOT`, else the merged config value
 * (`.agentrc.local.json` already overlays `.agentrc.json`), else the
 * default. A relative value resolves against the MAIN checkout, so a run
 * started inside a linked worktree never nests one in it.
 *
 * @param {{ mainRoot: string, config?: object, env?: NodeJS.ProcessEnv, home?: string, platform?: NodeJS.Platform }} opts
 * @returns {{ root: string, external: boolean, source: 'env'|'config'|'default' }}
 * @throws {Error} naming the key when the value fails `worktreeRootProblem`.
 */
export function resolveWorktreeRoot({
  mainRoot,
  config,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
}) {
  const { value, source, key } = rootValue(config, env);
  const problem = worktreeRootProblem(value, {
    baseDir: mainRoot,
    home,
    platform,
  });
  if (problem) throw new Error(`${key} ${problem}: ${value}`);
  const root = path.resolve(mainRoot, expandHome(value, home));
  const rel = path.relative(canonicalPath(mainRoot), canonicalPath(root));
  const external =
    rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return { root, external, source };
}

/**
 * Where Mandrel creates a Story's worktree: `<root>/story-<id>` in-repo,
 * `<root>/<main checkout dir name>/story-<id>` for an external root shared
 * by several projects.
 *
 * @param {{ mainRoot: string, managed: { root: string, external: boolean }, storyId: number|string }} opts
 */
export function managedStoryPath({ mainRoot, managed, storyId }) {
  return path.join(
    managedProjectDir({ mainRoot, managed }),
    `story-${storyId}`,
  );
}

/** The directory this project's managed Story worktrees sit in. */
export function managedProjectDir({ mainRoot, managed }) {
  return managed.external
    ? path.join(managed.root, path.basename(path.resolve(mainRoot)))
    : managed.root;
}

export function legacyStoryPath(mainRoot, storyId) {
  return path.join(mainRoot, LEGACY_WORKTREE_DIR, `story-${storyId}`);
}
