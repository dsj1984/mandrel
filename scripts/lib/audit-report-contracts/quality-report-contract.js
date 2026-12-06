import { assertSectionsContract } from './report-contract-core.js';

/**
 * The `audit-quality` report contract.
 *
 * This is the **single source of truth** for the report shape the lens
 * (`.agents/workflows/audit-quality.md` Step 3) MUST emit to
 * `{{auditResultsDir}}/audit-quality-results.md`. Keeping it here lets the
 * contract-tier test assert report conformance against one definition rather
 * than re-deriving headings from prose.
 */

export const REPORT_ARTIFACT_BASENAME = 'audit-quality-results.md';

/**
 * The required top-level (`##`) section headings, in document order, that the
 * lens markdown's Step 3 template defines. A conformant report MUST contain
 * each of these headings.
 */
export const REQUIRED_SECTIONS = Object.freeze([
  'Executive Summary',
  'Test Strategy Assessment',
  'Detailed Findings',
]);

export const REPORT_TITLE = 'Testing & Quality Assurance Audit';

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

/**
 * The finding categories the per-finding `Category` field draws from. These
 * mirror the lens's Step 3 template enumeration and the Step 2 analysis
 * dimensions the quality audit decomposes into.
 */
export const FINDING_CATEGORIES = Object.freeze([
  'Flakiness',
  'Coverage',
  'Performance',
  'Mocking',
  'Test Plans',
]);

/**
 * The impact buckets the Executive Summary and per-finding `Impact` field draw
 * from. The lens speaks in High/Medium/Low; this list is the canonical
 * taxonomy the downstream `audit-to-stories` consumer maps onto Story
 * priority.
 */
export const IMPACT_LEVELS = Object.freeze(['High', 'Medium', 'Low']);

/**
 * @returns {{ conformant: boolean, missingSections: string[], hasTitle: boolean }}
 */
export function assertReportContract(markdown) {
  return assertSectionsContract(markdown, {
    title: REPORT_TITLE,
    requiredSections: REQUIRED_SECTIONS,
  });
}
