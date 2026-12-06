import { assertSectionsContract } from './report-contract-core.js';

/**
 * The `audit-architecture` report contract.
 *
 * This is the **single source of truth** for the report shape the lens
 * (`.agents/workflows/audit-architecture.md`) MUST emit to
 * `{{auditResultsDir}}/audit-architecture-results.md`. Keeping it here lets the
 * contract-tier test assert report conformance against one definition rather
 * than re-deriving headings from prose.
 *
 * @module audit-report-contracts/architecture-report-contract
 */

export const REPORT_ARTIFACT_BASENAME = 'audit-architecture-results.md';

/**
 * The required top-level (`##`) section headings, in document order, that the
 * lens markdown's template defines. A conformant report MUST contain
 * each of these headings.
 */
export const REQUIRED_SECTIONS = Object.freeze([
  'Executive Summary',
  'Triage Summary',
  'Architecture Guardrail Coverage',
  'Detailed Findings',
]);

export const REPORT_TITLE = 'Architecture & Clean Code Review';

/**
 * The required field labels inside each `### <finding>` block under
 * `## Detailed Findings`. Mirrors the strict per-finding structure in the
 * lens template.
 */
export const FINDING_FIELDS = Object.freeze([
  'Category',
  'Dimension',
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
