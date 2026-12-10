import { assertSectionsContract } from './report-contract-core.js';

/**
 * The `audit-documentation` report contract.
 *
 * This is the **single source of truth** for the report shape the lens
 * (`.agents/workflows/audit-documentation.md`) MUST emit to
 * `{{auditResultsDir}}/audit-documentation-results.md`. Keeping it here lets
 * the contract-tier test assert report conformance against one definition
 * rather than re-deriving headings from prose.
 *
 * @module audit-report-contracts/documentation-report-contract
 */

export const REPORT_ARTIFACT_BASENAME = 'audit-documentation-results.md';

/**
 * The required top-level (`##`) section headings, in document order, that the
 * lens markdown's template defines. A conformant report MUST contain
 * each of these headings.
 */
export const REQUIRED_SECTIONS = Object.freeze([
  'Executive Summary',
  'Target Set Coverage',
  'Detailed Findings',
]);

export const REPORT_TITLE = 'Documentation Audit Report';

/**
 * The required field labels inside each `### <finding>` block under
 * `## Detailed Findings`. Mirrors the strict per-finding structure in the
 * lens template.
 */
export const FINDING_FIELDS = Object.freeze([
  'Category',
  'Impact',
  'Current State',
  'Recommendation & Rationale',
  'Acceptance signal',
]);

export const FINDING_CATEGORIES = Object.freeze([
  'Broken Instruction',
  'Stale Description',
  'Missing Coverage',
  'Generator Drift',
  'Link Integrity',
  'History Bloat',
  'Contradiction',
  'Authority Drift',
  'Redundancy',
  'Verbosity',
]);

export const IMPACT_LEVELS = Object.freeze(['High', 'Medium', 'Low']);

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
