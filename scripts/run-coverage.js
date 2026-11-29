#!/usr/bin/env node
/**
 * Cross-platform driver for `npm run test:coverage`.
 *
 * Why this exists: setting `NODE_V8_COVERAGE` directly in a package.json
 * script string (`NODE_V8_COVERAGE=... node ...`) is bash-only — Windows
 * cmd.exe (npm's default script-shell on Windows) treats it as a literal
 * argument and node never sees the env var. Wrapping the run in this
 * Node script keeps the env injection portable.
 *
 * Pipeline:
 *   0. Run the full tier's preflight (`runTierPreflight`). Story #4936: this
 *      used to be a `pretest:coverage` npm script that CI had to name
 *      explicitly, because `.npmrc`'s `ignore-scripts=true` (CWE-1357
 *      defence, which stays) suppresses every `pre*` hook. The runner
 *      invokes it now, so it executes however the coverage run is started.
 *   1. Run the test suite under `NODE_V8_COVERAGE` so each worker writes
 *      raw V8 dumps under `coverage/tmp/`. The suite targets are the
 *      shared `FULL_TIER_GLOBS` from `lib/test-tiers.js` — the same set
 *      `run-tests.js` walks — so the measured surface and `npm test`'s
 *      surface are the same set by construction.
 *   2. `c8 report` post-processes the dumps into `coverage/coverage-final.json`
 *      plus the printed text table. Include/exclude scope from `.c8rc.cjs`
 *      is passed explicitly because `c8 report` does not auto-load the
 *      config file.
 *   3. `check-baselines.js --gate coverage` compares the per-file
 *      lines/branches/functions percentages in `coverage-final.json`
 *      against the recorded floors in `baselines/coverage.json` and
 *      fails on any regression. Update the baseline with
 *      `npm run coverage:update` when you intentionally change scope.
 *
 * CI splits the pipeline: `--shard <i>/<n>` runs steps 0-1 for one shard and
 * leaves its raw dumps unscored; `--report-only` runs steps 2-3 over the
 * dumps the shards produced. A bare run is all four steps.
 *
 * The previous shape of this script wrapped tests in `c8 <cmd>`. A
 * one-off A/B benchmark (now retired) showed the NODE_V8_COVERAGE +
 * `c8 report` path is ~19% faster end-to-end on a Windows dev host
 * while producing an identical `coverage-final.json` artifact for the
 * CRAP gate.
 *
 * Test-runner flags: the suite spawn reuses `TEST_RUNNER_FLAGS` from
 * `lib/test-runner-contract.js` — the single source of truth for the
 * `node --test` flag set, including the host-derived
 * `--test-concurrency` value clamped to `[TEST_CONCURRENCY_MIN,
 * TEST_CONCURRENCY_MAX]`. Story #4936: sharing the whole flag set (not
 * just the concurrency number) is what stops this runner and
 * `run-tests.js` disagreeing about whether a test can execute at all —
 * `--experimental-test-module-mocks` decides whether `t.mock.module`
 * works, and this is the *required* CI job.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanupRepoTestTempArtifacts } from '../.agents/scripts/cleanup-repo-test-temp.js';
import { runAsCli } from '../.agents/scripts/lib/cli-utils.js';
import { armGitGuard } from '../.agents/scripts/lib/git-test-guard.js';
import { buildWebhookSafeTestEnv } from '../.agents/scripts/lib/test-env.js';
import {
  runTierPreflight,
  TEST_RUNNER_FLAGS,
} from '../.agents/scripts/lib/test-runner-contract.js';
import { FULL_TIER_GLOBS } from '../.agents/scripts/lib/test-tiers.js';
import { extractShard } from '../.agents/scripts/run-tests.js';
import { C8_CLI } from './lib/c8-cli-path.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const C8_CONFIG = require('../.c8rc.cjs');

/**
 * Build the `node --test` argv for the coverage suite spawn.
 *
 * Reuses two shared constants so the coverage path cannot drift from
 * `run-tests.js`:
 *
 *   - `TEST_RUNNER_FLAGS` — the single source of truth for the host-aware,
 *     clamped `--test-concurrency` value.
 *   - `FULL_TIER_GLOBS` — the single source of truth for *which files the
 *     full tier runs*. Story #4922: this script used to restate
 *     `tests/**\/*.test.js` on its own, so the 47 colocated `__tests__`
 *     suites under `lib/` and `.agents/scripts/` executed under `npm test`
 *     but never under the measuring run — the coverage and CRAP numbers
 *     were computed over code the coverage run had not executed.
 *
 * Both parameters are injected in tests so the argv can be asserted without
 * touching the OS.
 *
 * @param {object} [opts]
 * @param {readonly string[]} [opts.runnerFlags]
 * @param {readonly string[]} [opts.testGlobs]
 * @param {{ index: number, total: number } | null} [opts.shard] Adds Node's
 *   native `--test-shard`, which partitions the resolved glob list itself.
 * @returns {string[]}
 */
export function buildCoverageTestArgs({
  runnerFlags = TEST_RUNNER_FLAGS,
  testGlobs = FULL_TIER_GLOBS,
  shard = null,
} = {}) {
  return [...runnerFlags, ...testShardArgs(shard), ...testGlobs];
}

function testShardArgs(shard) {
  if (!shard) return [];
  return [`--test-shard=${shard.index}/${shard.total}`];
}

const MODE_ERROR =
  '[run-coverage] accepted: --shard <i>/<n> (1 ≤ i ≤ n) or --report-only, not both';

/**
 * Parse the runner's argv. Positionals are ignored (they would run as tests); a typo'd
 * flag throws rather than falling through to an unsharded run.
 *
 * @param {string[]} argv
 * @returns {{ shard: { index: number, total: number } | null, reportOnly: boolean }}
 */
export function parseCoverageArgv(argv) {
  let parsed;
  try {
    parsed = extractShard(argv);
  } catch {
    throw new Error(`${MODE_ERROR}; malformed --shard value`);
  }
  const flags = parsed.argv.filter((a) => a.startsWith('--'));
  const reportOnly = flags.includes('--report-only');
  const unknown = flags.filter((a) => a !== '--report-only');
  if (unknown.length > 0) {
    throw new Error(`${MODE_ERROR}; unrecognized: ${unknown.join(', ')}`);
  }
  if (reportOnly && parsed.shard) throw new Error(MODE_ERROR);
  return { shard: parsed.shard, reportOnly };
}

/** Steps 2-3: `c8 report` over `v8Tmp`, then the gate; first non-zero wins. */
function reportAndGate({ spawn, repoRoot, v8Tmp }) {
  const includeArgs = (C8_CONFIG.include ?? []).flatMap((p) => [
    '--include',
    p,
  ]);
  const excludeArgs = (C8_CONFIG.exclude ?? []).flatMap((p) => [
    '--exclude',
    p,
  ]);

  // `c8 report` does not auto-load `.c8rc.cjs`, so every scope knob it needs
  // is forwarded explicitly from the config object — including `all`, which
  // is what puts a 0 % row on a source file no test ever loaded (Story
  // #4922). Reading it off the config keeps `.c8rc.cjs` the one declaration.
  const allArgs = C8_CONFIG.all ? ['--all'] : [];

  const reportRun = spawn(
    process.execPath,
    [
      C8_CLI,
      'report',
      '--reporter=json',
      '--reporter=text',
      ...allArgs,
      '--temp-directory',
      v8Tmp,
      ...includeArgs,
      ...excludeArgs,
    ],
    { cwd: repoRoot, stdio: 'inherit', shell: false },
  );

  const checkRun = spawn(
    process.execPath,
    [
      path.join(repoRoot, '.agents', 'scripts', 'check-baselines.js'),
      '--gate',
      'coverage',
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  return reportRun.status !== 0
    ? (reportRun.status ?? 1)
    : (checkRun.status ?? 1);
}

/**
 * Execute the coverage pipeline: run the full tier's preflight, run the
 * suite under `NODE_V8_COVERAGE`, post-process the dumps with `c8 report`,
 * then gate on the coverage baseline. Returns the first non-zero exit code
 * across the stages (or the baseline check's status when the prior stages
 * pass); a refused preflight short-circuits before anything is spawned or
 * removed.
 *
 * Every collaborator is injected so the pipeline's wiring — above all
 * *that the preflight actually runs, and runs first* — is assertable
 * without spawning the real suite.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.argv] CLI flags; see `parseCoverageArgv`.
 * @param {typeof spawnSync} [opts.spawn]
 * @param {(opts: { tier: string, repoRoot: string }) => number} [opts.preflight]
 * @param {(opts: { repoRoot: string }) => unknown} [opts.cleanup]
 * @param {string} [opts.repoRoot]
 * @param {(line: string) => unknown} [opts.writeErr]
 * @returns {number}
 */
export function runCoveragePipeline({
  argv = [],
  spawn = spawnSync,
  preflight = runTierPreflight,
  cleanup = cleanupRepoTestTempArtifacts,
  repoRoot = ROOT,
  writeErr = (line) => process.stderr.write(line),
} = {}) {
  const coverageDir = path.join(repoRoot, 'coverage');
  const v8Tmp = path.join(coverageDir, 'tmp');

  const mode = resolveMode(argv, writeErr);
  if (!mode) return 2;
  if (mode.reportOnly)
    return runReportOnly({ spawn, repoRoot, v8Tmp, writeErr });

  const preflightStatus = preflight({ tier: 'full', repoRoot });
  if (preflightStatus !== 0) return preflightStatus;

  const testStatus = runSuite({
    spawn,
    repoRoot,
    coverageDir,
    v8Tmp,
    shard: mode.shard,
  });
  cleanup({ repoRoot });
  return scoreRun({ spawn, repoRoot, v8Tmp, shard: mode.shard, testStatus });
}

/** Steps 2-3 after a suite run; the suite's status wins over the tail's. */
function scoreRun({ spawn, repoRoot, v8Tmp, shard, testStatus }) {
  // One shard's dumps are a partial measurement: never score them.
  if (shard) return testStatus;
  const tailStatus = reportAndGate({ spawn, repoRoot, v8Tmp });
  return testStatus !== 0 ? testStatus : tailStatus;
}

function resolveMode(argv, writeErr) {
  try {
    return parseCoverageArgv(argv);
  } catch (err) {
    writeErr(`${err.message}\n`);
    return null;
  }
}

function runReportOnly({ spawn, repoRoot, v8Tmp, writeErr }) {
  if (!existsSync(v8Tmp) || readdirSync(v8Tmp).length === 0) {
    writeErr(`[run-coverage] --report-only: no V8 dumps in ${v8Tmp}\n`);
    return 1;
  }
  return reportAndGate({ spawn, repoRoot, v8Tmp });
}

/** Step 1: a fresh `coverage/tmp`, then the suite writing dumps into it. */
function runSuite({ spawn, repoRoot, coverageDir, v8Tmp, shard }) {
  rmSync(coverageDir, { recursive: true, force: true });
  mkdirSync(v8Tmp, { recursive: true });
  const testRun = spawn(process.execPath, buildCoverageTestArgs({ shard }), {
    cwd: repoRoot,
    stdio: 'inherit',
    // GIT_*-scrubbed: under a husky pre-push from a linked worktree the
    // inherited GIT_DIR poisons fixture `git init` runs.
    env: {
      ...armGitGuard(buildWebhookSafeTestEnv(process.env), process.env),
      NODE_V8_COVERAGE: v8Tmp,
    },
  });
  return testRun.status ?? 1;
}

export const USAGE = `Usage: node scripts/run-coverage.js [--shard <i>/<n> | --report-only]

Run the suite under NODE_V8_COVERAGE, then c8 report and the coverage gate.

Flags:
  --shard <i>/<n>  Preflight and shard i of n of the suite only; the raw
                   dumps in coverage/tmp are left unscored.
  --report-only    c8 report and the gate over the dumps already in
                   coverage/tmp; fails when there are none.
  --help           Show this message.
`;

runAsCli(
  import.meta.url,
  async () => runCoveragePipeline({ argv: process.argv.slice(2) }),
  { source: 'run-coverage', propagateExitCode: true, usage: USAGE },
);
