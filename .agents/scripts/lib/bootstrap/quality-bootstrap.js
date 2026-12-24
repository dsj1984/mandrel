/**
 * Opt-in installer for the local quality surface: the pre-commit hook, the
 * preview npm script and the baseline merge driver. Idempotent and additive.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ensureBaselineMergeDriver } from './baseline-merge-driver.js';
import { readJsonIfExists, writeJson } from './json-io.js';

/** The hook the uninstall command compares byte for byte before it deletes. */
export const DOWNSTREAM_PRE_COMMIT = `# Stabilized quality gates (Epic #1386 / Story #1401):
# catch MI/CRAP drift at git-commit time so the agent refactors before the
# diff is closed. quality:preview wraps both gates with --changed-since HEAD
# --staged and exits non-zero on any threshold violation, blocking the
# commit and rendering the per-file delta table to stderr.
node .agents/scripts/quality-preview.js --changed-since HEAD --staged
`;

/** Detects an installed quality-preview line, whatever else the hook runs. */
export const PRE_COMMIT_MARKER =
  'node .agents/scripts/quality-preview.js --changed-since HEAD --staged';

export const QUALITY_NPM_SCRIPTS = Object.freeze({
  'quality:preview':
    'node .agents/scripts/quality-preview.js --changed-since HEAD',
});

/** Seeded by older versions; an upgrade and an uninstall both remove them. */
export const RETIRED_NPM_SCRIPTS = Object.freeze({
  'quality:watch': 'node .agents/scripts/quality-watch.js',
});

/**
 * Create the hook when absent; an existing hook without the marker is never
 * overwritten — `custom-hook-skip` hands the operator the snippet to merge.
 */
function ensurePreCommitHook(ctx) {
  const huskyDir = path.join(ctx.projectRoot, '.husky');
  const hookPath = path.join(huskyDir, 'pre-commit');
  if (!fs.existsSync(hookPath)) {
    fs.mkdirSync(huskyDir, { recursive: true });
    fs.writeFileSync(hookPath, DOWNSTREAM_PRE_COMMIT, 'utf8');
    return {
      action: 'created',
      path: hookPath,
      snippet: PRE_COMMIT_MARKER,
    };
  }
  const existing = fs.readFileSync(hookPath, 'utf8');
  if (existing.includes(PRE_COMMIT_MARKER)) {
    return {
      action: 'already-present',
      path: hookPath,
      snippet: PRE_COMMIT_MARKER,
    };
  }
  return {
    action: 'custom-hook-skip',
    path: hookPath,
    snippet: DOWNSTREAM_PRE_COMMIT,
    notice:
      'Custom .husky/pre-commit detected — leaving untouched. Append the snippet above so quality:preview runs at commit time.',
  };
}

/** Add missing quality npm scripts; existing values always win. */
function ensureQualityNpmScripts(ctx) {
  const pkgPath = path.join(ctx.projectRoot, 'package.json');
  const pkg = readJsonIfExists(pkgPath);
  if (!pkg) {
    return { action: 'missing-package-json', path: pkgPath, scripts: {} };
  }
  pkg.scripts = pkg.scripts ?? {};
  const outcomes = {};
  let mutated = false;
  for (const [name, cmd] of Object.entries(QUALITY_NPM_SCRIPTS)) {
    if (typeof pkg.scripts[name] === 'string' && pkg.scripts[name].length > 0) {
      outcomes[name] = 'already-present';
    } else {
      pkg.scripts[name] = cmd;
      outcomes[name] = 'added';
      mutated = true;
    }
  }
  if (mutated) writeJson(pkgPath, pkg);
  return {
    action: mutated ? 'updated' : 'no-change',
    path: pkgPath,
    scripts: outcomes,
  };
}

/**
 * @param {object} ctx
 * @param {string} ctx.projectRoot
 * @param {Function} [ctx.spawnImpl] The merge driver's git runner.
 */
export function applyQualityBootstrap(ctx) {
  return {
    hook: ensurePreCommitHook(ctx),
    scripts: ensureQualityNpmScripts(ctx),
    mergeDriver: ensureBaselineMergeDriver(ctx),
  };
}
