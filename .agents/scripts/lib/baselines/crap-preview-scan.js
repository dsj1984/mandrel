/**
 * The scan → compare → report tail of `preview-gates.js#runCrapPreview`, once
 * its baseline is loaded and judged compatible.
 */

import {
  KERNEL_VERSION,
  resolveEscomplexVersion,
  scanAndScore,
} from '../crap-utils.js';
import { CYCLOMATIC_CEILING } from '../cyclomatic-ceiling.js';
import { resolvePreviewCoverage } from './crap-preview-coverage.js';
import { resolveCrapPreviewIncremental } from './crap-preview-incremental.js';
import {
  outsideDiffDiagnostics,
  resolveIsJudged,
} from './crap-preview-touched.js';
import { resolveCrapEnvOverrides } from './env-overrides.js';
import {
  buildCrapReport,
  compareCrap,
  filterRowsByFileScope,
} from './kinds/crap.js';

/**
 * @param {{ rows: object[] }} baseline
 * @param {Set<string>|null|undefined} scopeSet
 * @returns {object[]}
 */
function resolveBaselineRows(baseline, scopeSet) {
  return scopeSet
    ? filterRowsByFileScope(baseline.rows, scopeSet)
    : baseline.rows;
}

/**
 * @param {{ regressions: number, newViolations: number }} result
 * @returns {boolean}
 */
function hasCrapRegressions(result) {
  return result.regressions > 0 || result.newViolations > 0;
}

/**
 * Methods at or over the cyclomatic ceiling, as advisories only: the preview
 * never refuses a commit on complexity; `check-cyclomatic.js` enforces. Pure.
 *
 * @param {Array<{ file: string, method: string, startLine: number, cyclomatic: number }>} rows
 * @returns {Array<{ file: string, method: string, startLine: number, cyclomatic: number }>}
 */
export function listCyclomaticAdvisories(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => Number(r?.cyclomatic) >= CYCLOMATIC_CEILING)
    .map(({ file, method, startLine, cyclomatic }) => ({
      file,
      method,
      startLine,
      cyclomatic,
    }));
}

/**
 * Under `crapFloor` with no fresh artifact, every method is scored at
 * coverage 1.0, where CRAP equals cyclomatic
 * complexity: the lowest score any test suite can reach, so a regression
 * judged on these rows is one a full capture must also report. An empty
 * coverage map with `requireCoverage: false` keeps every method of an
 * original-coordinate file; its 0% fill is then replaced.
 */
async function scanAtFullCoverage(opts) {
  const scan = await scanAndScore({
    ...opts,
    coverage: {},
    requireCoverage: false,
  });
  const rows = scan.rows.map((r) => ({
    ...r,
    coverage: 1,
    crap: r.cyclomatic,
  }));
  return { ...scan, rows };
}

/** The floor scan, or the measured one with its coverage and incremental join. */
function scanPreviewRows({ floor, scanOpts, measured }) {
  if (floor) return scanAtFullCoverage(scanOpts);
  return scanAndScore({ ...scanOpts, ...measured() });
}

/** Outside-diff regressions, then (floor-scored) one entry per violation. */
function attachDiagnostics(envelope, informational, floor) {
  const diagnostics = outsideDiffDiagnostics(informational);
  if (floor) {
    envelope.floor = true;
    diagnostics.push(...envelope.violations.map(floorDiagnostic));
  }
  if (diagnostics.length > 0) envelope.diagnostics = diagnostics;
}

/** A floor violation: the method, what it is judged against, its complexity. */
function floorDiagnostic(v) {
  const against =
    v.kind === 'new'
      ? `new method over newMethodCeiling ${v.ceiling}`
      : `baseline CRAP ${v.baseline.toFixed(2)}`;
  return {
    name: 'crap-floor',
    message: `${v.file}::${v.method} (line ${v.startLine}) complexity ${v.cyclomatic} > ${against}`,
  };
}

/**
 * @param {{
 *   crap: object,
 *   cwd: string,
 *   scopeSet: Set<string>|null,
 *   scope: string,
 *   diffRef: string|null,
 *   baseline: { rows: object[] },
 *   baseBranch?: string,
 *   git?: Function,
 *   coverageArtifact?: string|null,
 *   crapFloor?: boolean,
 * }} opts
 * @returns {Promise<{ exitCode: number, envelope: object }>}
 */
export async function computeCrapPreviewScan({
  crap,
  cwd,
  scopeSet,
  scope,
  diffRef,
  baseline,
  baseBranch,
  git,
  coverageArtifact = null,
  crapFloor = false,
}) {
  const targetDirs = Array.isArray(crap.targetDirs) ? crap.targetDirs : [];
  const crapIgnoreGlobs = Array.isArray(crap.ignoreGlobs)
    ? crap.ignoreGlobs
    : [];
  const requireCoverage = crap.requireCoverage !== false;
  // The configured tolerance keeps the preview aligned with the authoritative
  // gate: deltas at or under it are demoted, not failed.
  const { newMethodCeiling, tolerance } = resolveCrapEnvOverrides(
    crap,
    process.env,
  );
  const { notRun, coverage } = resolvePreviewCoverage({
    coverageArtifact,
    crap,
    targetDirs,
    cwd,
    scope,
    diffRef,
  });
  if (notRun && !crapFloor) return notRun;
  const floor = Boolean(notRun);
  const scan = await scanPreviewRows({
    floor,
    scanOpts: {
      targetDirs,
      cwd,
      scopeFiles: scopeSet,
      ignoreGlobs: crapIgnoreGlobs,
    },
    measured: () => ({
      coverage,
      requireCoverage,
      incremental: resolveCrapPreviewIncremental({
        crap,
        diffRef,
        baseBranch,
        cwd,
        baselineRows: baseline.rows,
      }),
    }),
  });
  const baselineRows = resolveBaselineRows(baseline, scopeSet);
  const result = compareCrap({
    currentRows: scan.rows,
    baselineRows,
    newMethodCeiling,
    tolerance,
    isJudged: resolveIsJudged({ crap, diffRef, baseBranch, cwd, git }),
    untestableWiringGlobs: crap.untestableWiringGlobs,
  });
  const envelope = buildCrapReport({
    compareResult: result,
    scanSummary: scan,
    kernelVersion: KERNEL_VERSION,
    escomplexVersion: resolveEscomplexVersion(),
    newMethodCeiling,
    scopeInfo: { scope, diffRef },
  });
  envelope.cyclomaticAdvisories = listCyclomaticAdvisories(scan.rows);
  attachDiagnostics(envelope, result.informational, floor);
  const exitCode = hasCrapRegressions(result) ? 1 : 0;
  return { exitCode, envelope };
}
