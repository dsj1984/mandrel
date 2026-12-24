/**
 * review-providers/native.js — in-process ReviewProvider: maintainability
 * scoring of the changed files, less the CRAP gate's exemptions. A low score
 * is `medium` at most: no gate stands on it, so it must not stop a Story. It
 * runs no lint — lint is a close-validation gate the worker's preflight also runs.
 * `input.depth` is ignored by design.
 *
 * @typedef {import('./types.js').Finding} Finding
 * @typedef {import('./types.js').ReviewInput} ReviewInput
 * @typedef {import('./types.js').ReviewProvider} ReviewProvider
 */

import { POOL_SERIAL_THRESHOLD, runOnPool } from '../../cpu-pool.js';
import { gitSpawn } from '../../git-utils.js';
import {
  calculateReport,
  classifyReport,
} from '../../maintainability-engine.js';
import { PROJECT_ROOT } from '../../project-root.js';
import { isScorableSourceFile } from '../../source-extensions.js';
import { transpileForReport } from '../../transpile.js';
import {
  resolveMaintainabilityIgnoreGlobs,
  scopeMaintainabilityFiles,
} from './mi-exemptions.js';

const MAINTAINABILITY_REPORT_WORKER_URL = new URL(
  '../../workers/maintainability-report-worker.js',
  import.meta.url,
);

/**
 * Read the file at `headRef`, never from disk: close runs from the main
 * checkout, where disk holds the BASE content. `null` when absent at head.
 *
 * @param {typeof gitSpawn} [gitSpawnFn]
 */
export function readHeadSource(relPath, headRef, gitSpawnFn = gitSpawn) {
  const res = gitSpawnFn(PROJECT_ROOT, 'show', `${headRef}:${relPath}`);
  if (res.status !== 0) return null;
  return res.stdout ?? '';
}

/**
 * Score a source string (TS transpiled first). Returns a parse-error report
 * rather than throwing.
 *
 * @returns {ReturnType<typeof calculateReport>}
 */
export function scoreSourceReport(source, relPath) {
  const prepared = transpileForReport(relPath, source);
  if (prepared === null) {
    return {
      moduleScore: 0,
      methods: [],
      worstMethod: null,
      meanMethod: null,
      parseError: true,
    };
  }
  return calculateReport(prepared);
}

/**
 * Classify one file's report into a row plus an optional finding. A
 * `reportFn` throw drops the file.
 *
 * @returns {{ row: object|null, finding: Finding|null }}
 */
export function classifyChangedFile(relPath, { reportFn, classifier } = {}) {
  let report;
  try {
    report = reportFn(relPath);
  } catch (_err) {
    return { row: null, finding: null };
  }
  const tier = classifier(report);
  const row = { file: relPath, report, tier };
  if (tier === 'critical') {
    const reason =
      report.worstMethod !== null && report.worstMethod < 20
        ? `worst method ${report.worstMethod.toFixed(1)}`
        : `module score ${report.moduleScore.toFixed(1)}`;
    return {
      row,
      finding: {
        severity: 'medium',
        title: 'Low Maintainability',
        body:
          `Module \`${relPath}\` reports a low maintainability score (${reason}).` +
          '\n\nRefactor toward shorter methods and lower module size before merging.',
        file: relPath,
        category: 'maintainability',
      },
    };
  }
  if (tier === 'warning') {
    const moduleScore = report.moduleScore.toFixed(1);
    const worst =
      report.worstMethod !== null
        ? `, worst method ${report.worstMethod.toFixed(1)}`
        : '';
    return {
      row,
      finding: {
        severity: 'medium',
        title: 'Size/Volume Warning',
        body:
          `Module \`${relPath}\` reports a size/volume warning ` +
          `(module ${moduleScore}${worst}).` +
          '\n\nConsider breaking up the module or extracting helpers.',
        file: relPath,
        category: 'maintainability',
      },
    };
  }
  return { row, finding: null };
}

/**
 * Shared by the serial and pooled paths so both emit identical output.
 *
 * @param {{ totalFiles: number, jsFiles: number, maintainability: object[], findings: Finding[] }} results
 * @param {{ row: object|null, finding: Finding|null }} classified
 */
function accumulateClassified(results, classified) {
  const { row, finding } = classified;
  if (!row) return;
  results.maintainability.push(row);
  if (finding) results.findings.push(finding);
}

function scoreSerially(
  results,
  { scorableFiles, sources, scoreReport, classifier },
) {
  for (let i = 0; i < scorableFiles.length; i += 1) {
    const relPath = scorableFiles[i];
    const source = sources[i];
    if (source == null) continue;
    accumulateClassified(
      results,
      classifyChangedFile(relPath, {
        reportFn: () => scoreReport(source, relPath),
        classifier,
      }),
    );
  }
}

/**
 * Send head content (not a disk path) so the worker scores what the serial
 * path does. A pool error or null report drops the file, as a serial throw does.
 */
async function scoreOnPool(
  results,
  { scorableFiles, sources, classifier, runOnPoolFn },
) {
  const poolItems = [];
  const poolIndex = [];
  for (let i = 0; i < scorableFiles.length; i += 1) {
    if (sources[i] == null) continue;
    poolItems.push({ source: sources[i], label: scorableFiles[i] });
    poolIndex.push(i);
  }
  if (poolItems.length === 0) return;

  const poolResults = await runOnPoolFn(
    MAINTAINABILITY_REPORT_WORKER_URL,
    poolItems,
  );
  for (let k = 0; k < poolIndex.length; k += 1) {
    const poolEntry = poolResults[k];
    if (!poolEntry || poolEntry.__cpuPoolError || poolEntry.report == null) {
      continue;
    }
    accumulateClassified(
      results,
      classifyChangedFile(scorableFiles[poolIndex[k]], {
        reportFn: () => poolEntry.report,
        classifier,
      }),
    );
  }
}

/**
 * Pooled at or above `serialThreshold` (below it, scoring runs in-process).
 * An injected `reportFn` forces the serial path (a closure cannot cross the
 * worker boundary).
 *
 * @param {{ reportFn?: Function, classifier?: Function, runOnPoolFn?: typeof runOnPool, headRef?: string|null, gitSpawnFn?: typeof gitSpawn, readHeadSourceFn?: typeof readHeadSource, serialThreshold?: number }} [deps]
 * @returns {Promise<{ totalFiles: number, jsFiles: number, maintainability: object[], findings: Finding[] }>}
 */
export async function analyzeChangedFiles(
  changedFiles,
  {
    reportFn = null,
    classifier = classifyReport,
    runOnPoolFn = runOnPool,
    headRef = null,
    gitSpawnFn = gitSpawn,
    readHeadSourceFn = readHeadSource,
    serialThreshold = POOL_SERIAL_THRESHOLD,
  } = {},
) {
  const scorableFiles = changedFiles.filter(isScorableSourceFile);
  const results = {
    totalFiles: changedFiles.length,
    jsFiles: scorableFiles.length,
    maintainability: [],
    findings: [],
  };
  if (scorableFiles.length === 0) return results;

  const sources = scorableFiles.map((relPath) =>
    headRef == null ? '' : readHeadSourceFn(relPath, headRef, gitSpawnFn),
  );

  if (reportFn != null || scorableFiles.length < serialThreshold) {
    const scoreReport = reportFn ?? scoreSourceReport;
    scoreSerially(results, { scorableFiles, sources, scoreReport, classifier });
  } else {
    await scoreOnPool(results, {
      scorableFiles,
      sources,
      classifier,
      runOnPoolFn,
    });
  }
  return results;
}

/**
 * @param {{
 *   gitSpawnFn?: typeof gitSpawn,
 *   analyzeChangedFilesFn?: typeof analyzeChangedFiles,
 *   resolveIgnoreGlobsFn?: typeof resolveMaintainabilityIgnoreGlobs,
 *   logger?: { info?: Function, warn?: Function, error?: Function },
 * }} [deps]
 * @returns {ReviewProvider}
 */
export function createNativeProvider(deps = {}) {
  const {
    gitSpawnFn = gitSpawn,
    analyzeChangedFilesFn = analyzeChangedFiles,
    resolveIgnoreGlobsFn = resolveMaintainabilityIgnoreGlobs,
    logger,
  } = deps;

  return {
    /**
     * @param {ReviewInput} input
     * @returns {Promise<Finding[]>}
     */
    async runReview(input) {
      const { scope, ticketId, baseRef, headRef } = input ?? {};
      if (!baseRef || !headRef) {
        throw new TypeError(
          '[native-review] runReview requires baseRef and headRef.',
        );
      }
      if (!Number.isInteger(ticketId) || ticketId <= 0) {
        throw new TypeError(
          '[native-review] runReview requires a positive integer ticketId.',
        );
      }

      logger?.info?.(
        `[native-review] Comparing ${headRef} against ${baseRef} for ${scope} #${ticketId}...`,
      );

      const diffResult = gitSpawnFn(
        PROJECT_ROOT,
        'diff',
        `${baseRef}...${headRef}`,
        '--name-only',
      );
      if (diffResult.status !== 0) {
        throw new Error(
          `[native-review] Failed to get diff ${baseRef}...${headRef}: ${diffResult.stderr}`,
        );
      }

      const changedFiles = diffResult.stdout
        .trim()
        .split('\n')
        .filter((f) => f.length > 0);

      if (changedFiles.length === 0) {
        logger?.info?.('[native-review] No changes detected.');
        return [];
      }

      logger?.info?.(
        `[native-review] Analyzing ${changedFiles.length} changed file(s)...`,
      );
      const mi = scopeMaintainabilityFiles(changedFiles, {
        cwd: PROJECT_ROOT,
        resolveIgnoreGlobsFn,
      });
      if (mi.notice) logger?.info?.(mi.notice);
      const results = await analyzeChangedFilesFn(mi.scored, {
        headRef,
        gitSpawnFn,
      });

      return results.findings;
    },
  };
}

/**
 * @returns {ReviewProvider}
 */
export function createNativeProviderForRegistry() {
  return createNativeProvider();
}
