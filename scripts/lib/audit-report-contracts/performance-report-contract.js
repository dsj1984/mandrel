import { assertSectionsContract } from './report-contract-core.js';

/**
 * The `audit-performance` report contract.
 *
 * This is the **single source of truth** for the report shape the lens
 * (`.agents/workflows/audit-performance.md`) MUST emit to
 * `{{auditResultsDir}}/audit-performance-results.md`. Keeping it here lets the
 * contract-tier test assert report conformance against one definition rather
 * than re-deriving headings from prose.
 *
 * @module audit-report-contracts/performance-report-contract
 */

export const REPORT_ARTIFACT_BASENAME = 'audit-performance-results.md';

/**
 * The required top-level (`##`) section headings, in document order, that the
 * lens markdown's template defines. A conformant report MUST contain
 * each of these headings.
 *
 * The `Low-Hanging Fruit` section is the performance lens's distinguishing
 * section — the quick-win backlog the report must always carry.
 */
export const REQUIRED_SECTIONS = Object.freeze([
  'Executive Summary',
  'Detailed Findings',
  'Low-Hanging Fruit',
]);

export const REPORT_TITLE = 'Performance Audit Report';

/**
 * The required field labels inside each `### <finding>` block under
 * `## Detailed Findings`. Mirrors the strict per-finding structure in the
 * lens template.
 */
export const FINDING_FIELDS = Object.freeze([
  'Dimension',
  'Impact',
  'Evidence',
  'Current State',
  'Recommendation & Rationale',
  'Acceptance signal',
]);

/**
 * Assert that a rendered markdown report conforms to the contract: it has the
 * H1 title and every required `##` section heading. Returns a structured
 * result rather than throwing, so callers (the
 * contract tests) can report precisely which sections are missing.
 *
 * @returns {{ conformant: boolean, missingSections: string[], hasTitle: boolean }}
 */
export function assertReportContract(markdown) {
  return assertSectionsContract(markdown, {
    title: REPORT_TITLE,
    requiredSections: REQUIRED_SECTIONS,
  });
}
