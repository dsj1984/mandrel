/**
 * `--scan`: read the audit reports, group their findings and classify every
 * group against GitHub.
 */

import fs from 'node:fs';
import { glob } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { SEVERITY_RANK } from '../findings/severity.js';
import { Logger } from '../Logger.js';
import { classifyGroupsAgainstGitHub } from './dedupe-against-github.js';
import { withFingerprints } from './finding-adapter.js';
import { groupFindings } from './group-findings.js';
import { loadIssuesFile } from './issues-file.js';
import { parseAuditReports } from './parse-audit-md.js';
import { loadProviderOrNull } from './provider-adapter.js';
import {
  auditReportFailures,
  customLensWarnings,
  tallyBySeverity,
} from './report-cross-check.js';

export const DEFAULT_GLOB = 'temp/audits/audit-results/audit-*-results.md';
const FAN_OUT_REPORT = 'audit-fan-out-results.md';

/**
 * Does `finding` clear the `threshold` floor? An unparsed severity ranks below
 * every real floor.
 *
 * @param {{ severity?: string }} finding
 * @param {string} [threshold] — a canonical level, `'all'`, or falsy for no floor.
 * @returns {boolean}
 */
export function meetsSeverity(finding, threshold) {
  if (!threshold || threshold === 'all') return true;
  const minRank = SEVERITY_RANK[threshold] ?? 0;
  const fRank = SEVERITY_RANK[finding.severity] ?? -1;
  return fRank >= minRank;
}

export async function collectReportPaths(pattern) {
  const matches = [];
  for await (const entry of glob(pattern)) {
    if (path.basename(entry) === FAN_OUT_REPORT) continue;
    matches.push(entry);
  }
  return matches.sort();
}

function readReports(paths) {
  return paths.map((p) => ({
    sourceReport: p,
    markdown: fs.readFileSync(p, 'utf8'),
  }));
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
    'searchIssues() port, so Phase 6 dedup did NOT run. Every group is ' +
    'classified "create" and existing/closed issues are NOT checked — a run ' +
    'that creates Stories from this plan WILL open duplicates of ' +
    'already-tracked work. Verify `gh auth status` and the github.{owner,repo} ' +
    'config so a real provider resolves.'
  );
}

/**
 * Warning naming each group whose lookup could not complete (422, exhausted
 * rate limit) and so degraded to `create` unchecked.
 *
 * @param {Array<{ group: string, reason: string }>} entries
 * @returns {string}
 */
export function dedupDegradedWarning(entries) {
  const lines = (entries ?? []).map((e) => `  - ${e.group}: ${e.reason}`);
  return (
    `dedup degraded for ${lines.length} group(s): their GitHub lookup could ` +
    'not complete, so they are classified "create" WITHOUT a dedup check. A ' +
    'run that creates Stories from this plan may open duplicates of these ' +
    `groups — verify each by hand before opening:\n${lines.join('\n')}`
  );
}

/**
 * Always emitted for `--issues-file`: the corpus size separates a real dedup
 * from one that merely looks checked. Zero is ambiguous (first sweep or broken
 * fetch), so the operator decides.
 *
 * @param {{ source?: string, size?: number }} dedupIndex
 * @returns {string}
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
  return `dedup index: ${size} issue(s) supplied via --issues-file; every exact-fingerprint lookup was answered from it.`;
}

/**
 * Warning for a failed index pre-fetch; dedup falls back to per-finding search.
 *
 * @param {string} reason
 * @returns {string}
 */
export function dedupIndexDegradedWarning(reason) {
  return (
    `dedup index unavailable: ${reason}. Dedup fell back to a per-finding ` +
    'search, which is slower and rate-limited — if those searches also fail, ' +
    'every affected group is classified "create" WITHOUT a dedup check.'
  );
}

/**
 * Classify every group against GitHub and warn on stderr whichever way it
 * went. A host-supplied corpus is a dedup source on its own, so
 * `--no-provider --issues-file` (the `gh`-less host) still dedups; only with
 * neither a provider nor a corpus is every group `create`.
 *
 * @param {{ groups: Array<object>, useProvider?: boolean,
 *   issues?: Array<object>|null }} params
 * @param {{ loadProviderImpl: Function, classifyGroupsImpl: Function,
 *   logger: { warn: Function } }} deps
 * @returns {Promise<{ classifications: Array<object>, summary: object,
 *   dedupApplied: boolean }>}
 */
async function runDedupPhase(
  { groups, useProvider, issues },
  { loadProviderImpl, classifyGroupsImpl, logger },
) {
  const provider = useProvider ? await loadProviderImpl() : null;
  if (!provider && !issues) {
    logger.warn(
      dedupSkippedWarning(useProvider ? 'no-provider-port' : 'disabled'),
    );
    return {
      classifications: groups.map((group) => ({
        group,
        action: 'create',
        matchedIssues: [],
        matchedFingerprints: [],
        priorIssues: [],
      })),
      summary: {
        create: groups.length,
        createWithPriorIssues: 0,
        skipOpen: 0,
        skipReoccurring: 0,
      },
      dedupApplied: false,
    };
  }

  const { classifications, summary } = await classifyGroupsImpl({
    groups,
    provider,
    searchCandidates: provider?.searchCandidates,
    listAuditIssues: provider?.listAuditIssues,
    issues,
  });
  for (const warning of dedupPhaseWarnings({ issues, summary })) {
    logger.warn(warning);
  }
  return { classifications, summary, dedupApplied: true };
}

/**
 * @param {{ issues?: Array<object>|null, summary: object }} params
 * @returns {string[]}
 */
function dedupPhaseWarnings({ issues, summary }) {
  const warnings = [];
  if (issues) warnings.push(dedupIndexWarning(summary.dedupIndex));
  if (summary.dedupDegraded?.indexPrefetch) {
    warnings.push(
      dedupIndexDegradedWarning(summary.dedupDegraded.indexPrefetch),
    );
  }
  if (summary.dedupDegraded?.count > 0) {
    warnings.push(dedupDegradedWarning(summary.dedupDegraded.groups));
  }
  return warnings;
}

/**
 * @param {string} [severity]
 * @returns {object} the plan envelope for a glob that matched no report.
 */
function emptyPlan(severity) {
  return {
    generatedAt: new Date().toISOString(),
    sourceReports: [],
    severityThreshold: severity ?? 'all',
    findings: [],
    groups: [],
    edges: [],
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
 * Scan → group → dedup. Cross-run memory is the Issues' provenance footers,
 * which dedup reads from live state — nothing is persisted here.
 *
 * @param {{ glob?: string, severity?: string, useProvider?: boolean,
 *   issuesFile?: string }} params
 * @param {{
 *   collectReportPathsImpl?: typeof collectReportPaths,
 *   readReportsImpl?: typeof readReports,
 *   loadProviderImpl?: typeof loadProviderOrNull,
 *   classifyGroupsImpl?: typeof classifyGroupsAgainstGitHub,
 *   loadIssuesFileImpl?: typeof loadIssuesFile,
 *   logger?: { warn: Function },
 * }} [deps]
 * @returns {Promise<object>} the plan envelope.
 */
export async function buildPlan(
  {
    glob: pattern,
    severity,
    useProvider,
    issuesFile,
    allowMissingTally,
    failOnReportFailures,
  },
  deps = {},
) {
  const {
    collectReportPathsImpl = collectReportPaths,
    readReportsImpl = readReports,
    loadProviderImpl = loadProviderOrNull,
    classifyGroupsImpl = classifyGroupsAgainstGitHub,
    loadIssuesFileImpl = loadIssuesFile,
    logger = Logger,
  } = deps;
  // Before reading reports: an unusable corpus is a usage error, not a fallback.
  const issues = issuesFile ? loadIssuesFileImpl(issuesFile) : null;
  const reportPaths = await collectReportPathsImpl(pattern ?? DEFAULT_GLOB);
  if (reportPaths.length === 0) return emptyPlan(severity);

  const reports = readReportsImpl(reportPaths);
  const allFindings = parseAuditReports(reports, { repoRoot: process.cwd() });
  const reportFailures = auditReportFailures({
    reports,
    findings: allFindings,
    allowMissingTally,
    failOnReportFailures,
    logger,
  });
  const filtered = allFindings.filter((f) => meetsSeverity(f, severity));
  // An unresolved severity is a report defect (tallied, never grouped).
  const stamped = withFingerprints(filtered.filter((f) => Boolean(f.severity)));
  const { groups, edges } = groupFindings(stamped);

  const { classifications, summary, dedupApplied } = await runDedupPhase(
    { groups, useProvider, issues },
    { loadProviderImpl, classifyGroupsImpl, logger },
  );
  for (const warning of customLensWarnings(reports)) logger.warn(warning);

  return {
    generatedAt: new Date().toISOString(),
    sourceReports: reportPaths,
    severityThreshold: severity ?? 'all',
    findings: stamped,
    groups,
    edges,
    classifications,
    summary: {
      totalFindings: allFindings.length,
      filtered: filtered.length,
      tally: tallyBySeverity(filtered),
      reportFailures,
      dedupApplied,
      ...summary,
    },
  };
}
