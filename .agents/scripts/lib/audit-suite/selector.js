/**
 * Change-set matching over `audit-rules.json`: the sensitive-path classes that
 * route review depth, and whether a change touches a screen.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveConfig } from '../config-resolver.js';
import { resolveNavConfig } from '../orchestration/plan-navigation.js';
import { globMatcher } from '../util/glob-match.js';
import { readAuditRulesSync } from './audit-rules-reader.js';
import { resolveSensitivePaths } from './sensitive-paths.js';

/**
 * `sensitivePaths` classes the change set touches (review depth and plan
 * routing): the shipped manifest merged with the consumer's own classes.
 *
 * @param {{
 *   changedFiles?: string[],
 *   injectedRules?: { sensitivePaths?: Record<string, { filePatterns?: string[] }> },
 *   injectedConfig?: object,
 * }} [params]
 * @returns {string[]} The matched class names, in effective-map order.
 */
export function selectSensitivePathClasses({
  changedFiles,
  injectedRules,
  injectedConfig,
} = {}) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  if (files.length === 0) return [];

  const effective = resolveSensitivePaths({
    rules: injectedRules ?? readAuditRulesSync(),
    config: injectedConfig ?? resolveConfig(),
  });
  const matched = [];
  for (const [name, entry] of Object.entries(effective)) {
    if (matchesAnyFilePattern(entry.filePatterns, files)) {
      matched.push(name);
    }
  }
  return matched;
}

/** Matched segment-wise against dependency names (`@angular/core` → `angular`). */
const WEB_FRAMEWORK_PACKAGES = Object.freeze([
  'react',
  'next',
  'vue',
  'svelte',
  'sveltekit',
  'astro',
  'nuxt',
  'remix',
  'remix-run',
  'gatsby',
  'angular',
]);

const WEB_ASSET_EXTENSIONS = Object.freeze(['.html', '.css', '.jsx', '.tsx']);

/**
 * A dependency's or fixture's asset says nothing about the consumer's own
 * surface — nor does the synced Mandrel payload (`.agents/`), whose beta mods
 * ship `.tsx` hook modules.
 */
const WEB_SCAN_SKIP_DIRS = Object.freeze([
  '.agents',
  'node_modules',
  '.git',
  '.worktrees',
  'dist',
  'build',
  'out',
  'coverage',
  'temp',
  'tmp',
  'tests',
  'test',
  '__tests__',
  '__mocks__',
  'spec',
  'e2e',
  'fixtures',
]);

const WEB_SCAN_MAX_DEPTH = 6;
const WEB_SCAN_MAX_ENTRIES = 4000;

/**
 * Filesystem half only, so a different config never reads a stale answer.
 *
 * @type {Map<string, boolean>}
 */
const _webSurfaceFsCache = new Map();

/** Test-only. */
export function _resetWebSurfaceCache() {
  _webSurfaceFsCache.clear();
}

/**
 * Tri-state: `null` when the manifest exists but is unreadable/unparseable
 * (callers fail open); an absent manifest is a determinate `false`.
 */
function declaresWebFramework(root) {
  let raw;
  try {
    raw = readFileSync(path.join(root, 'package.json'), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    return null;
  }
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch {
    return null;
  }
  const names = [
    ...Object.keys(pkg?.dependencies ?? {}),
    ...Object.keys(pkg?.devDependencies ?? {}),
  ];
  return names.some((name) =>
    name
      .replace(/^@/, '')
      .split('/')
      .some((segment) => WEB_FRAMEWORK_PACKAGES.includes(segment)),
  );
}

/**
 * `null` on an unreadable root or exhausted budget: a half-walked tree must
 * not report "no web surface".
 */
function scanForWebAssets(root) {
  let budget = WEB_SCAN_MAX_ENTRIES;
  const queue = [{ dir: root, depth: 0 }];
  let rootRead = false;

  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // An unreadable subdirectory is skipped; an unreadable root is indeterminate.
      if (dir === root) return null;
      continue;
    }
    if (dir === root) rootRead = true;

    for (const entry of entries) {
      if (budget-- <= 0) return null; // truncated ⇒ indeterminate
      if (entry.isDirectory()) {
        if (WEB_SCAN_SKIP_DIRS.includes(entry.name)) continue;
        if (depth + 1 <= WEB_SCAN_MAX_DEPTH) {
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
        continue;
      }
      if (WEB_ASSET_EXTENSIONS.includes(path.extname(entry.name))) return true;
    }
  }
  return rootRead ? false : null;
}

/**
 * Whether the checkout has a rendered frontend at all: route globs, a web
 * framework dependency, or a web asset. Fails OPEN when indeterminate — an
 * extra app check is recoverable, a silently skipped one is not.
 *
 * @param {{ config?: object|null, projectRoot?: string }} [params]
 * @returns {boolean}
 */
function hasWebSurface({ config, projectRoot = PROJECT_ROOT } = {}) {
  if (resolveNavConfig(config).routeGlobs.length > 0) return true;

  if (_webSurfaceFsCache.has(projectRoot)) {
    return _webSurfaceFsCache.get(projectRoot);
  }

  const declared = declaresWebFramework(projectRoot);
  // `null` is indeterminate, not false — fail open.
  const result =
    declared === null || declared === true
      ? true
      : scanForWebAssets(projectRoot) !== false;

  _webSurfaceFsCache.set(projectRoot, result);
  return result;
}

export function matchesAnyFilePattern(patterns, files) {
  if (!patterns?.length || !files?.length) return false;
  const matchers = patterns.map((p) => globMatcher(p, { dot: true }));
  return files.some((file) => matchers.some((m) => m(file)));
}

function probeWebSurface(probe) {
  try {
    return probe();
  } catch {
    return true;
  }
}

function matchWebPaths(files) {
  if (!Array.isArray(files)) return { matchedPaths: [], indeterminate: true };
  try {
    const { filePatterns } = readAuditRulesSync().webSurface;
    return {
      matchedPaths: files.filter((f) =>
        matchesAnyFilePattern(filePatterns, [f]),
      ),
      indeterminate: false,
    };
  } catch {
    return { matchedPaths: [], indeterminate: true };
  }
}

/**
 * Whether a change touches a screen: a web-capable project AND a path
 * matching a `webSurface.filePatterns` glob. Planning's `/prototype` offer and
 * delivery's app check share it. Both arms fail OPEN: an unreadable manifest
 * or a `null` file list is `indeterminate` and still `detected` on a
 * web-capable project.
 *
 * @param {{ files?: string[]|null, config?: object|null, projectRoot?: string, hasWebSurfaceFn?: typeof hasWebSurface }} params
 * @returns {{ detected: boolean, webSurface: boolean, matchedPaths: string[], indeterminate: boolean }}
 */
export function matchWebSurface({
  files = [],
  config,
  projectRoot = PROJECT_ROOT,
  hasWebSurfaceFn = hasWebSurface,
}) {
  const webSurface = probeWebSurface(() =>
    hasWebSurfaceFn({ config, projectRoot }),
  );
  const { matchedPaths, indeterminate } = matchWebPaths(files);
  return {
    detected: webSurface && (indeterminate || matchedPaths.length > 0),
    webSurface,
    matchedPaths,
    indeterminate,
  };
}
