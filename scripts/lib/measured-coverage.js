/**
 * The verdict of a coverage run, read from the file the run just measured
 * rather than from the committed rows: a row says what coverage was when
 * someone last wrote it. The rules are the coverage gate's own.
 */

import { resolveRunScope } from '../../.agents/scripts/lib/baselines/base-ref.js';
import { loadC8ScopeConfig } from '../../.agents/scripts/lib/baselines/coverage-updater-cli.js';
import { getKindModule } from '../../.agents/scripts/lib/baselines/kernel.js';
import {
  getQuality,
  resolveConfig,
} from '../../.agents/scripts/lib/config-resolver.js';
import {
  buildScopePredicate,
  coverageRowFromScores,
  readCoverageFinal,
  scoreCoverageFinal,
} from '../../.agents/scripts/lib/coverage-baseline.js';
import { gitSync } from '../../.agents/scripts/lib/git-utils.js';
import { judgeRows } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/evaluate.js';
import { formatRegressionLine } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/fail-detail.js';
import { exitCodeForGate } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/pipeline.js';
import { formatViolationLine } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/report.js';

const TAG = '[run-coverage]';

/** One row per in-scope file c8 measured, scored as the updater scores it. */
function measuredRows(cwd, coveragePath) {
  const { include, exclude } = loadC8ScopeConfig(cwd);
  const scores = scoreCoverageFinal({
    raw: readCoverageFinal(cwd, { coveragePath }),
    cwd,
    scope: buildScopePredicate({ include, exclude }),
  });
  return Object.entries(scores).map(([file, s]) =>
    coverageRowFromScores(file, s),
  );
}

/**
 * Files changed since the merge base with `ref`, uncommitted and untracked
 * ones included: the run measured the working tree.
 */
function touchedFiles(ref, cwd) {
  const list = (...args) =>
    gitSync(cwd, ...args)
      .split('\0')
      .filter((file) => file.length > 0);
  return new Set([
    ...list('diff', '--name-only', '-z', '--merge-base', ref),
    ...list('ls-files', '--others', '--exclude-standard', '-z'),
  ]);
}

function comparedWith(gate) {
  if (gate.baseRead) return `changed files compared with ${gate.baseRef}`;
  return 'floors only: no base baseline to compare with';
}

/** @param {object} gate A gate report from `judgeRows`. */
function describeVerdict(gate, coveragePath, status) {
  if (status === 0) {
    return [`${TAG} coverage verdict: PASS (${comparedWith(gate)})`];
  }
  return [
    `${TAG} coverage verdict: FAIL, read from ${coveragePath} (${comparedWith(gate)})`,
    ...gate.breaches.map((b) => formatViolationLine(b.component, b)),
    ...gate.regressions.map(formatRegressionLine),
    ...(gate.regressionCount > 0 ? [acceptHint(gate.baseRef)] : []),
  ];
}

function acceptHint(baseRef) {
  return `${TAG} Add tests for the named files. To accept a drop, run \`npm run coverage:update -- --diff-scope ${baseRef}\` and commit baselines/coverage.json with a \`baseline-refresh:\` subject; floors still hold.`;
}

/**
 * Judge the coverage file on disk: floors over every in-scope file, the
 * new-file minimum and the base row for the files the change touches. Writes
 * nothing. A verdict that cannot be reached is a failure.
 *
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<{ status: number, lines: string[] }>}
 */
export async function judgeMeasuredCoverage({ cwd, env = process.env }) {
  try {
    return await judge({ cwd, env });
  } catch (err) {
    return {
      status: err?.exitCode ?? 1,
      lines: [`${TAG} coverage verdict: not reached — ${err?.message ?? err}`],
    };
  }
}

async function judge({ cwd, env }) {
  const config = resolveConfig({ cwd });
  const quality = getQuality(config);
  const { enabled, coveragePath } = quality.coverage;
  const gateBlock = quality.gates.coverage;
  if (!gateBlock || !enabled) {
    return { status: 0, lines: [`${TAG} the coverage gate is off`] };
  }
  const baseBranch = config.project.baseBranch;
  const scope = resolveRunScope({ env, baseBranch, cwd });
  const gate = await judgeRows({
    kind: 'coverage',
    gateBlock,
    baseline: {
      rows: measuredRows(cwd, coveragePath),
      kernelVersion: getKindModule('coverage').kernelVersion(),
    },
    scope,
    cwd,
    env,
    selectCompared: (rows) => {
      const touched = touchedFiles(scope.ref, cwd);
      return rows.filter((row) => touched.has(row.path));
    },
  });
  const status = exitCodeForGate(gate);
  return { status, lines: describeVerdict(gate, coveragePath, status) };
}
