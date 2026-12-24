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
 *   0. Run the full tier's preflight (`runTierPreflight`). `.npmrc`'s
 *      `ignore-scripts=true` (CWE-1357 defence, which stays) suppresses
 *      every `pre*` hook. The runner invokes it now, so it executes
 *      however the coverage run is started.
 *   1. Run the test suite under `NODE_V8_COVERAGE` so each worker writes
 *      raw V8 dumps under `coverage/tmp/`. The suite targets are the
 *      shared `FULL_TIER_GLOBS` from `lib/test-tiers.js` — the same set
 *      `run-tests.js` walks — so the measured surface and `npm test`'s
 *      surface are the same set by construction.
 *   2. `c8 report` post-processes the dumps into `coverage/coverage-final.json`
 *      plus the printed text table. Include/exclude scope from `.c8rc.cjs`
 *      is passed explicitly because `c8 report` does not auto-load the
 *      config file.
 *   3. `lib/measured-coverage.js` judges `coverage-final.json` itself, never
 *      the committed rows: the floors over every in-scope file, and each
 *      file the change touches against the new-file minimum or its row on
 *      the base. It writes nothing under `baselines/`.
 *
 * CI splits the pipeline: `--shard <i>/<n>` runs steps 0-1 for one shard and
 * leaves its raw dumps unscored; `--report-only` runs steps 2-3 over the
 * dumps the shards produced. A bare run is all four steps.
 *
 * Test-runner flags: the suite spawn reuses `TEST_RUNNER_FLAGS` from
 * `lib/test-runner-contract.js` — the single source of truth for the
 * `node --test` flag set, including the host-derived
 * `--test-concurrency` value clamped to `[TEST_CONCURRENCY_MIN,
 * TEST_CONCURRENCY_MAX]`. Sharing the whole flag set (not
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
import { judgeMeasuredCoverage } from './lib/measured-coverage.js';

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
 *     full tier runs*.
 *
 * @param {object} [opts]
 * @param {readonly string[]} [opts.runnerFlags]
 * @param {readonly string[]} [opts.testGlobs]
 * @param {{ index: number, total: number } | null} [opts.shard] Adds Node's
 *   native `--test-shard`, which partitions the resolved glob list itself.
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

/**
 * Steps 2-3: `c8 report` over `v8Tmp`, then the verdict on the file it wrote.
 * `suite` is the last line of a failed verdict: what the tests themselves did.
 */
async function reportAndGate({
  spawn,
  repoRoot,
  v8Tmp,
  judge,
  writeErr,
  suite,
}) {
  const reportStatus = runReport({ spawn, repoRoot, v8Tmp });
  if (reportStatus !== 0) return reportStatus;
  const { status, lines } = await judge({ cwd: repoRoot });
  const tail = status === 0 ? [] : [`[run-coverage] ${suite}`];
  writeErr(`${[...lines, ...tail].join('\n')}\n`);
  return status;
}

const flagEach = (flag, values = []) => values.flatMap((v) => [flag, v]);

/** Step 2: `c8 report` over `v8Tmp`; returns its exit code. */
function runReport({ spawn, repoRoot, v8Tmp }) {
  // `c8 report` does not auto-load `.c8rc.cjs`, so every scope knob it needs
  // is forwarded explicitly from the config object — including `all`, which
  // is what puts a 0 % row on a source file no test ever loaded.
  // Reading it off the config keeps `.c8rc.cjs` the one declaration.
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
      ...flagEach('--include', C8_CONFIG.include),
      ...flagEach('--exclude', C8_CONFIG.exclude),
    ],
    { cwd: repoRoot, stdio: 'inherit', shell: false },
  );

  return reportRun.status ?? 1;
}

const SUITE_GREEN =
  'The test suite passed; only the coverage verdict above is red.';
const SUITE_RED =
  'The test suite failed too, so read its failures before this verdict.';
const SUITE_NOT_RUN =
  'No test failed: --report-only runs none. Only the coverage verdict above is red.';

/**
 * Execute the coverage pipeline: run the full tier's preflight, run the
 * suite under `NODE_V8_COVERAGE`, post-process the dumps with `c8 report`,
 * then judge the coverage it measured. Returns the first non-zero exit code
 * across the stages; a refused preflight short-circuits before anything is
 * spawned or removed.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.argv] CLI flags; see `parseCoverageArgv`.
 * @param {typeof spawnSync} [opts.spawn]
 * @param {(opts: { tier: string, repoRoot: string }) => number} [opts.preflight]
 * @param {(opts: { repoRoot: string }) => unknown} [opts.cleanup]
 * @param {typeof judgeMeasuredCoverage} [opts.judge]
 * @param {(line: string) => unknown} [opts.writeErr]
 */
export async function runCoveragePipeline({
  argv = [],
  spawn = spawnSync,
  preflight = runTierPreflight,
  cleanup = cleanupRepoTestTempArtifacts,
  judge = judgeMeasuredCoverage,
  repoRoot = ROOT,
  writeErr = (line) => process.stderr.write(line),
} = {}) {
  const coverageDir = path.join(repoRoot, 'coverage');
  const v8Tmp = path.join(coverageDir, 'tmp');

  const mode = resolveMode(argv, writeErr);
  if (!mode) return 2;
  const tail = { spawn, repoRoot, v8Tmp, judge, writeErr };
  if (mode.reportOnly) return runReportOnly(tail);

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
  return scoreRun({ tail, shard: mode.shard, testStatus });
}

/** Steps 2-3 after a suite run; the suite's status wins over the tail's. */
async function scoreRun({ tail, shard, testStatus }) {
  // One shard's dumps are a partial measurement: never score them.
  if (shard) return testStatus;
  const suite = testStatus === 0 ? SUITE_GREEN : SUITE_RED;
  const tailStatus = await reportAndGate({ ...tail, suite });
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

function runReportOnly(tail) {
  const { v8Tmp, writeErr } = tail;
  if (!existsSync(v8Tmp) || readdirSync(v8Tmp).length === 0) {
    writeErr(`[run-coverage] --report-only: no V8 dumps in ${v8Tmp}\n`);
    return 1;
  }
  return reportAndGate({ ...tail, suite: SUITE_NOT_RUN });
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

Run the suite under NODE_V8_COVERAGE, then c8 report and the verdict on the
coverage it measured.

Flags:
  --shard <i>/<n>  Preflight and shard i of n of the suite only; the raw
                   dumps in coverage/tmp are left unscored.
  --report-only    c8 report and the verdict over the dumps already in
                   coverage/tmp; fails when there are none.
  --help           Show this message.
`;

runAsCli(
  import.meta.url,
  async () => runCoveragePipeline({ argv: process.argv.slice(2) }),
  { source: 'run-coverage', propagateExitCode: true, usage: USAGE },
);
