/**
 * Cross-check each audit report's declared severity tally against the
 * findings the parser extracted.
 */

import { SEVERITIES } from '../findings/severity.js';
import { AUDIT_CUSTOM_LENS, lensFromSourceReport } from './audit-lenses.js';
import {
  findingBlocksOutsideSection,
  readSeverityTally,
} from './parse-audit-md.js';

/**
 * Count findings per canonical level, plus a visible `unknown` bucket for an
 * unparsed severity.
 *
 * @param {Array<{ severity?: string }>} findings
 * @returns {Record<string, number>}
 */
export function tallyBySeverity(findings) {
  const t = {
    ...Object.fromEntries(SEVERITIES.map((s) => [s, 0])),
    unknown: 0,
  };
  for (const f of findings) {
    if (Object.hasOwn(t, f.severity)) t[f.severity] += 1;
    else t.unknown += 1;
  }
  return t;
}

/** The levels a `Severity tally:` line declares; `info` and `unknown` are not comparable. */
const TALLY_LEVELS = Object.freeze(['critical', 'high', 'medium', 'low']);

/**
 * @param {Array<{ severity?: string }>} findings
 * @returns {{ critical: number, high: number, medium: number, low: number }}
 */
function comparableTally(findings) {
  const full = tallyBySeverity(findings);
  return Object.fromEntries(TALLY_LEVELS.map((level) => [level, full[level]]));
}

function sameTally(a, b) {
  return TALLY_LEVELS.every((level) => a[level] === b[level]);
}

function formatTally(tally) {
  if (!tally) return '(no Severity tally line)';
  return `Critical ${tally.critical} / High ${tally.high} / Medium ${tally.medium} / Low ${tally.low}`;
}

/**
 * One warning per report that maps to no canonical lens, so the fallback
 * label is visible before anything is filed.
 *
 * @param {Array<{ sourceReport: string }>} reports
 * @returns {string[]}
 */
export function customLensWarnings(reports) {
  return reports
    .filter((r) => lensFromSourceReport(r.sourceReport) === null)
    .map(
      (r) =>
        `audit lens: ${r.sourceReport} names no canonical lens; its Stories carry audit::${AUDIT_CUSTOM_LENS}.`,
    );
}

/**
 * Cross-check the reports, warn on stderr, and throw under
 * `failOnReportFailures` (`--auto`) BEFORE any GitHub write; `--scan`
 * carries the failures on the plan envelope instead.
 *
 * @param {object} params
 * @param {Array<{ sourceReport: string, markdown: string }>} params.reports
 * @param {Array<object>} params.findings — every parsed finding, unfiltered.
 * @param {boolean} [params.allowMissingTally]
 * @param {boolean} [params.failOnReportFailures]
 * @param {{ warn: Function }} params.logger
 * @returns {Array<object>} the failures, for `summary.reportFailures[]`.
 */
export function auditReportFailures({
  reports,
  findings,
  allowMissingTally,
  failOnReportFailures,
  logger,
}) {
  const { failures, warnings } = crossCheckReports({
    reports,
    findings,
    allowMissingTally,
  });
  for (const warning of warnings) logger.warn(warning);
  if (failures.length === 0) return failures;
  const message = reportFailureWarning(failures);
  logger.warn(message);
  if (failOnReportFailures) {
    throw new Error(
      `refusing to file from an unverified report set. ${message}`,
    );
  }
  return failures;
}

/**
 * Cross-check each report's declared `Severity tally:` line against what the
 * parser extracted — a parser that silently drops findings otherwise looks
 * like a clean report. Failure kinds: `missing-tally` (the only kind
 * `allowMissingTally` downgrades to a warning), `tally-mismatch`,
 * `duplicate-tally` (no single number to check; contradictory, never
 * downgraded), `unresolved-severity`, and `finding-outside-section` (a
 * severity-bearing block the parser never reads). Pure; the caller owns stderr.
 *
 * @param {object} params
 * @param {Array<{ sourceReport: string, markdown: string }>} params.reports
 * @param {Array<{ sourceReport: string, severity?: string, title?: string }>} params.findings
 * @param {boolean} [params.allowMissingTally]
 * @returns {{ failures: Array<object>, warnings: string[] }}
 */
export function crossCheckReports({ reports, findings, allowMissingTally }) {
  const failures = [];
  const warnings = [];
  const byReport = new Map(reports.map((r) => [r.sourceReport, []]));
  for (const finding of findings) {
    byReport.get(finding.sourceReport)?.push(finding);
  }

  for (const report of reports) {
    const own = byReport.get(report.sourceReport) ?? [];
    const parsed = comparableTally(own);
    const {
      tally: reported,
      matches: tallyLines,
      duplicate,
    } = readSeverityTally(report.markdown);
    const sourceReport = report.sourceReport;
    const unresolved = own.filter((f) => !f.severity);
    if (unresolved.length > 0) {
      failures.push({
        sourceReport,
        kind: 'unresolved-severity',
        reported,
        parsed,
        titles: unresolved.map((f) => f.title),
      });
    }
    failures.push(
      ...outsideSectionFailures(sourceReport, report, { reported, parsed }),
    );
    if (duplicate) {
      failures.push({
        sourceReport,
        kind: 'duplicate-tally',
        reported: null,
        parsed,
        tallyLines,
      });
      continue;
    }
    if (!reported) {
      const failure = {
        sourceReport,
        kind: 'missing-tally',
        reported: null,
        parsed,
      };
      if (allowMissingTally) warnings.push(missingTallyWarning(failure));
      else failures.push(failure);
      continue;
    }
    if (!sameTally(reported, parsed)) {
      failures.push({ sourceReport, kind: 'tally-mismatch', reported, parsed });
    }
  }

  return { failures, warnings };
}

/**
 * @param {string} sourceReport
 * @param {{ markdown: string }} report
 * @param {{ reported: object|null, parsed: object }} tallies
 * @returns {Array<object>} zero or one `finding-outside-section` failure.
 */
function outsideSectionFailures(sourceReport, report, { reported, parsed }) {
  const outside = findingBlocksOutsideSection(report.markdown);
  if (outside.length === 0) return [];
  return [
    {
      sourceReport,
      kind: 'finding-outside-section',
      reported,
      parsed,
      titles: outside.map((b) => b.title),
      sections: outside.map((b) => b.section),
    },
  ];
}

/**
 * @param {{ sourceReport: string, parsed: object }} failure
 * @returns {string}
 */
function missingTallyWarning(failure) {
  return `audit report cross-check: ${failure.sourceReport} declares no "Severity tally:" line — downgraded to a warning by --allow-missing-tally (parsed ${formatTally(failure.parsed)}). --auto ignores that flag and refuses the report.`;
}

/**
 * One line per failure naming the report and BOTH tallies, so the operator
 * sees which side is wrong.
 *
 * @param {Array<{ sourceReport: string, kind: string, reported: object|null, parsed: object, titles?: string[], sections?: string[], tallyLines?: string[] }>} failures
 * @returns {string}
 */
export function reportFailureWarning(failures) {
  const lines = failures.map((f) => {
    const titles = f.titles?.length
      ? ` findings=${f.titles.map((t, i) => quoteTitle(t, f.sections?.[i])).join(', ')}`
      : '';
    // A duplicate has no single `reported` number; name the competing lines.
    const declared = f.tallyLines?.length
      ? ` declared=${f.tallyLines.map((t) => `"${t}"`).join(' | ')}`
      : '';
    return `  - ${f.sourceReport} [${f.kind}] reported=${formatTally(f.reported)} parsed=${formatTally(f.parsed)}${titles}${declared}`;
  });
  return [
    `audit report cross-check FAILED for ${failures.length} report(s) — the parsed findings do not match what the report declares:`,
    ...lines,
    'Every report must carry "Severity tally: Critical <n> / High <n> / Medium <n> / Low <n>" in its Executive Summary, matching its own findings, and every finding block must sit under "## Detailed Findings". Fix the report (or re-run the lens) before filing.',
  ].join('\n');
}

/**
 * @param {string} title
 * @param {string} [section]
 * @returns {string}
 */
function quoteTitle(title, section) {
  return section ? `"${title}" (under "${section}")` : `"${title}"`;
}
