/**
 * `--scan`: read the audit reports, answer their findings against GitHub and
 * group them, or narrow a plan already saved.
 */

import fs from 'node:fs';
import { glob } from 'node:fs/promises';
import path from 'node:path';
import { SEVERITY_RANK, tallyBySeverity } from '../findings/severity.js';
import { Logger } from '../Logger.js';
import { customLensWarnings } from './audit-lenses.js';
import {
  answerFindings,
  classifyGroups,
  withUncheckedAnswer,
} from './dedupe-against-github.js';
import { withFingerprints } from './finding-adapter.js';
import { groupFindings } from './group-findings.js';
import { loadIssuesFile } from './issues-file.js';
import { loadProviderOrNull } from './provider-adapter.js';
import { findingsOfReport, readReport } from './read-report.js';

export const DEFAULT_GLOB =
  'temp/audits/audit-results/audit-*-results.{json,md}';
const IGNORED_REPORT = /^audit-fan-out-results\.(?:json|md)$/;

/** The rank of a severity floor; no floor ranks below every level. */
function floorRank(threshold) {
  if (!threshold || threshold === 'all') return -1;
  return SEVERITY_RANK[threshold] ?? 0;
}

/**
 * Does `finding` clear the `threshold` floor? An unknown severity in a saved
 * plan ranks below every real floor.
 *
 * @param {{ severity?: string }} finding
 * @param {string} [threshold] — a canonical level, `'all'`, or falsy for no floor.
 * @returns {boolean}
 */
export function meetsSeverity(finding, threshold) {
  return (SEVERITY_RANK[finding.severity] ?? -1) >= floorRank(threshold);
}

/** A pattern for the views also finds a report whose view was never rendered. */
function reportPatterns(pattern) {
  if (!pattern.endsWith('-results.md')) return pattern;
  return [pattern, pattern.replace(/\.md$/, '.json')];
}

/** A matched `.md` file is a rendered view: it stands for its JSON. */
function reportOf(file) {
  return file.replace(/\.md$/, '.json');
}

function isViewAlone(file) {
  return file.endsWith('.md') && !fs.existsSync(reportOf(file));
}

/** One line without a stack: the message is the whole answer. */
function markdownOnlyError(views) {
  const error = new Error(
    `${views.sort().join(', ')}: a markdown report with no JSON of the same name beside it holds no findings to read; re-run the lens.`,
  );
  error.stack = undefined;
  return error;
}

/**
 * The JSON reports `pattern` names, by themselves or through their views.
 *
 * @param {string} pattern
 * @returns {Promise<string[]>} sorted, each report once.
 * @throws {Error} naming every matched `.md` file with no JSON beside it.
 */
export async function collectReportPaths(pattern) {
  const matched = await Array.fromAsync(glob(reportPatterns(pattern)));
  const files = matched.filter((f) => !IGNORED_REPORT.test(path.basename(f)));
  const views = files.filter(isViewAlone);
  if (views.length > 0) throw markdownOnlyError(views);
  return [...new Set(files.map(reportOf))].sort();
}

/**
 * @param {string[]} reportPaths
 * @returns {{ findings: Array<object>, failures: Array<{ sourceReport: string,
 *   kind: 'invalid-report', problems: string[] }> }}
 */
function readReports(reportPaths) {
  const findings = [];
  const failures = [];
  for (const sourceReport of reportPaths) {
    const { report, problems } = readReport(sourceReport);
    if (report) findings.push(...findingsOfReport(report, sourceReport));
    else failures.push({ sourceReport, kind: 'invalid-report', problems });
  }
  return { findings, failures };
}

function invalidReportsMessage(failures) {
  return [
    `${failures.length} audit report(s) are invalid, so none of their findings were read:`,
    ...failures.flatMap(({ sourceReport, problems }) => [
      `  - ${sourceReport}`,
      ...problems.map((problem) => `      ${problem}`),
    ]),
    'Re-run the lens, or fix the file and check it with `node .agents/scripts/audit-report.js <file>`.',
  ].join('\n');
}

/**
 * Warn about invalid reports, and throw under `failOnReportFailures`
 * (`--auto`) BEFORE any GitHub request; `--scan` carries them on the plan.
 */
function surfaceFailures(failures, { failOnReportFailures, logger }) {
  if (failures.length === 0) return;
  const message = invalidReportsMessage(failures);
  if (failOnReportFailures) throw new Error(`nothing was filed. ${message}`);
  logger.warn(message);
}

/**
 * Warning for a dedup that did not run: `no-provider-port` (no usable provider
 * — otherwise a silent all-`create` plan) or `disabled` (`--no-provider`).
 *
 * @param {'no-provider-port'|'disabled'} reason
 * @returns {string}
 */
export function dedupSkippedWarning(reason) {
  if (reason === 'disabled') {
    return (
      'dedup skipped (--no-provider): every group is classified "create" ' +
      'without checking GitHub for existing issues. A re-run may open ' +
      'duplicates of already-tracked or already-closed findings. Drop ' +
      '--no-provider to enable fingerprint dedup against real issues.'
    );
  }
  return (
    'dedup skipped (no provider port): the configured provider exposes no ' +
    'label listing, so dedup did NOT run. Every group is ' +
    'classified "create" and existing/closed issues are NOT checked — a run ' +
    'that creates Stories from this plan WILL open duplicates of ' +
    'already-tracked work. Verify `gh auth status` and the github.{owner,repo} ' +
    'config so a real provider resolves.'
  );
}

/**
 * Always emitted for `--issues-file`: the corpus size separates a real dedup
 * from one that merely looks checked. Zero is ambiguous (first sweep or broken
 * fetch), so the operator decides.
 *
 * @param {{ source?: string, size?: number }} dedupIndex
 */
export function dedupIndexWarning({ size = 0 } = {}) {
  if (size === 0) {
    return (
      'dedup index: 0 issues supplied via --issues-file. Dedup DID run and ' +
      'every group is correctly "create" — but that is also what a fetch that ' +
      'returned nothing looks like. If audit issues already exist, the fetch ' +
      'that wrote this file is broken and this run will re-file them.'
    );
  }
  return `dedup index: ${size} issue(s) supplied via --issues-file; every lookup was answered from it.`;
}

/**
 * Where the issue corpus comes from. A host-supplied one is a dedup source on
 * its own, so the provider is not even loaded.
 *
 * @returns {Promise<{ issues?: Array<object>, listAuditIssues?: Function }|null>}
 *   `null` when nothing can be checked.
 */
async function dedupSource({ useProvider, issues }, loadProviderImpl) {
  if (issues) return { issues };
  const provider = useProvider ? await loadProviderImpl() : null;
  if (typeof provider?.listAuditIssues !== 'function') return null;
  return { listAuditIssues: provider.listAuditIssues };
}

/**
 * Answer every finding against the issue corpus and warn on stderr whichever
 * way it went; with no corpus to be had, every finding is unchecked.
 *
 * @param {{ findings: Array<object>, corpusFindings: Array<object>,
 *   useProvider?: boolean, issues?: Array<object>|null }} params
 * @param {{ loadProviderImpl: Function, answerFindingsImpl: Function,
 *   logger: { warn: Function } }} deps
 * @returns {Promise<{ findings: Array<object>, summary: object }>}
 */
async function runDedupPhase(
  { findings, corpusFindings, useProvider, issues },
  { loadProviderImpl, answerFindingsImpl, logger },
) {
  const source = await dedupSource({ useProvider, issues }, loadProviderImpl);
  if (!source) {
    logger.warn(
      dedupSkippedWarning(useProvider ? 'no-provider-port' : 'disabled'),
    );
    return {
      findings: findings.map(withUncheckedAnswer),
      summary: { dedupApplied: false },
    };
  }

  const { findings: answered, ...index } = await answerFindingsImpl({
    findings,
    corpusFindings,
    ...source,
  });
  if (issues) logger.warn(dedupIndexWarning({ size: issues.length }));
  return { findings: answered, summary: { dedupApplied: true, ...index } };
}

/**
 * A match by lens and file alone is a weak one, so it may skip the finding it
 * answers and nothing else. Those findings are grouped apart: one match skips
 * its whole group, which would hide new findings that merely share a file.
 *
 * @param {Array<object>} findings — answered.
 */
function groupAnswered(findings) {
  const { groups } = groupFindings(findings.filter((f) => !f.dedup.byLens));
  const tracked = groupFindings(findings.filter((f) => f.dedup.byLens));
  return [
    ...groups,
    ...tracked.groups.map((g) => ({ ...g, groupKey: `tracked:${g.groupKey}` })),
  ];
}

/**
 * The part of a plan that follows from its answered findings alone, so a fresh
 * scan and a narrowed plan cannot differ.
 *
 * @param {Array<object>} findings
 */
function groupAndClassify(findings) {
  const groups = groupAnswered(findings);
  const { classifications, summary } = classifyGroups(groups);
  return { findings, groups, classifications, summary };
}

/**
 * `--scan --plan <file> --severity <level>`: drop the findings below `severity`
 * from a saved plan, then regroup and re-tally. Reads no report and makes no
 * request.
 *
 * @param {object} plan — a `--scan` envelope.
 * @param {string} [severity] — defaults to the plan's own floor.
 * @returns {object} the narrowed envelope.
 * @throws {Error} when the plan lacks the findings or answers this needs.
 */
export function narrowPlan(plan, severity = plan.severityThreshold) {
  const saved = plan.severityThreshold ?? 'all';
  if (floorRank(severity) < floorRank(saved)) {
    throw new Error(
      `--severity ${severity} is below the "${saved}" floor this plan was ` +
        'scanned at, so the findings it asks for are not in the plan. Scan ' +
        `again at --severity ${severity}.`,
    );
  }
  const findings = plan.findings ?? [];
  if (findings.some((f) => !f.dedup)) {
    throw new Error(
      '--plan: this plan holds no dedup answer for each finding (an older ' +
        'version wrote it), so it cannot be regrouped. Scan again.',
    );
  }
  const kept = findings.filter((f) => meetsSeverity(f, severity));
  const { summary, ...body } = groupAndClassify(kept);
  return {
    ...plan,
    ...body,
    severityThreshold: severity ?? 'all',
    summary: {
      ...plan.summary,
      filtered: kept.length,
      tally: tallyBySeverity(kept),
      ...summary,
    },
  };
}

function emptyPlan(severity) {
  return {
    generatedAt: new Date().toISOString(),
    sourceReports: [],
    severityThreshold: severity ?? 'all',
    findings: [],
    groups: [],
    classifications: [],
    summary: {
      totalFindings: 0,
      filtered: 0,
      create: 0,
      createWithPriorIssues: 0,
      skipOpen: 0,
      skipReoccurring: 0,
      reportFailures: [],
    },
  };
}

/**
 * Scan → dedup → group. Cross-run memory is the Issues' provenance footers,
 * which dedup reads from live state — nothing is persisted here.
 *
 * @param {{ glob?: string, severity?: string, useProvider?: boolean,
 *   issuesFile?: string }} params
 * @param {{
 *   collectReportPathsImpl?: typeof collectReportPaths,
 *   loadProviderImpl?: typeof loadProviderOrNull,
 *   answerFindingsImpl?: typeof answerFindings,
 *   loadIssuesFileImpl?: typeof loadIssuesFile,
 *   logger?: { warn: Function },
 * }} [deps]
 * @returns {Promise<object>} the plan envelope.
 */
export async function buildPlan(
  { glob: pattern, severity, useProvider, issuesFile, failOnReportFailures },
  deps = {},
) {
  const {
    collectReportPathsImpl = collectReportPaths,
    loadProviderImpl = loadProviderOrNull,
    answerFindingsImpl = answerFindings,
    loadIssuesFileImpl = loadIssuesFile,
    logger = Logger,
  } = deps;
  // Before reading reports: an unusable corpus is a usage error, not a fallback.
  const issues = issuesFile ? loadIssuesFileImpl(issuesFile) : null;
  const reportPaths = await collectReportPathsImpl(pattern ?? DEFAULT_GLOB);
  if (reportPaths.length === 0) return emptyPlan(severity);

  const { findings: allFindings, failures } = readReports(reportPaths);
  surfaceFailures(failures, { failOnReportFailures, logger });
  const filtered = allFindings.filter((f) => meetsSeverity(f, severity));
  const dedup = await runDedupPhase(
    {
      findings: withFingerprints(filtered),
      corpusFindings: allFindings,
      useProvider,
      issues,
    },
    { loadProviderImpl, answerFindingsImpl, logger },
  );
  const { summary, ...body } = groupAndClassify(dedup.findings);
  for (const warning of customLensWarnings(reportPaths)) logger.warn(warning);

  return {
    generatedAt: new Date().toISOString(),
    sourceReports: reportPaths,
    severityThreshold: severity ?? 'all',
    ...body,
    summary: {
      totalFindings: allFindings.length,
      filtered: filtered.length,
      tally: tallyBySeverity(filtered),
      reportFailures: failures,
      ...dedup.summary,
      ...summary,
    },
  };
}
