/**
 * The contract both full-tier runners (`run-tests.js`, `run-coverage.js`)
 * share: the `node --test` flag set and the per-tier preflight. A flag
 * divergence (e.g. module mocks) makes a suite pass under one runner and fail
 * under the other, so neither restates a literal.
 *
 * The preflight is invoked by the runners, never an npm `pre*` hook:
 * `.npmrc`'s `ignore-scripts=true` (CWE-1357 defence) suppresses those.
 */

import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { gitSpawn } from './git-utils.js';
import { Logger } from './Logger.js';

export const TEST_CONCURRENCY_MIN = 1;
export const TEST_CONCURRENCY_MAX = 16;

export function resolveTestConcurrency(
  parallelism = os.availableParallelism(),
) {
  return Math.min(
    TEST_CONCURRENCY_MAX,
    Math.max(TEST_CONCURRENCY_MIN, parallelism),
  );
}

/** The single `node --test` flag declaration for every runner spawn. */
export const TEST_RUNNER_FLAGS = Object.freeze([
  '--experimental-test-module-mocks',
  '--test',
  `--test-concurrency=${resolveTestConcurrency()}`,
]);

const SKILLS_VALIDATOR = '.agents/scripts/validate-skills.js';

/** Distinct from 1, a failing suite. */
const PREFLIGHT_REFUSED_EXIT_CODE = 2;

/**
 * A `core.bare=true` checkout breaks every git call that needs a worktree, so
 * no tier may start in one. An unreadable answer is not a refusal.
 *
 * @param {typeof gitSpawn} git
 */
function isMarkedBare(repoRoot, git) {
  const { status, stdout } = git(repoRoot, 'config', '--get', 'core.bare');
  return status === 0 && stdout === 'true';
}

/**
 * Refuse a `core.bare=true` checkout for every tier; the `full` tier
 * (release-shaped, also the coverage tier) then runs the skills validator.
 *
 * @param {'full' | 'quick' | 'integration' | 'e2e'} [opts.tier]
 * @param {typeof spawnSync} [opts.spawn]
 * @param {typeof gitSpawn} [opts.git]
 * @returns {number} the exit code to stop with, `0` to start the tier.
 */
export function runTierPreflight({
  tier = 'full',
  repoRoot = process.cwd(),
  spawn = spawnSync,
  execPath = process.execPath,
  git = gitSpawn,
} = {}) {
  if (isMarkedBare(repoRoot, git)) {
    Logger.error(
      `[preflight] refusing to start the tests: core.bare=true in ${repoRoot}. Fix it and retry:\n  $ git config --unset core.bare`,
    );
    return PREFLIGHT_REFUSED_EXIT_CODE;
  }
  if (tier !== 'full') return 0;
  const run = spawn(execPath, [path.join(repoRoot, SKILLS_VALIDATOR)], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (run.error) throw run.error;
  // A signal-killed child reports `status: null`.
  return run.status ?? 1;
}
