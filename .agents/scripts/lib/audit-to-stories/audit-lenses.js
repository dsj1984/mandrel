/**
 * SSOT for the audit lens names. `audit::<lens>` labels key off these (via
 * each finding's report basename), never off a finding's `dimension` text.
 * Pure.
 */

/**
 * One per `/audit-<lens>` workflow that emits `audit-<lens>-results.json`; a
 * new `audit-*` lens workflow MUST be added here.
 *
 * @type {ReadonlyArray<string>}
 */
export const AUDIT_LENSES = Object.freeze([
  'accessibility',
  'adrs',
  'agent-text',
  'architecture',
  'baselines',
  'clean-code',
  'data-model',
  'dependencies',
  'devops',
  'documentation',
  'exceptions',
  'lean',
  'mobile',
  'navigability',
  'performance',
  'policies',
  'privacy',
  'quality',
  'red-team',
  'resilience',
  'security',
  'seo',
  'sre',
  'state-machines',
  'ux-ui',
]);

const LENS_SET = new Set(AUDIT_LENSES);

export function isCanonicalLens(lens) {
  return LENS_SET.has(lens);
}

/**
 * Basename-only, either separator, any extension. `null` for a non-matching or non-canonical
 * name, so a stray report can never mint a junk label.
 *
 * @param {unknown} sourceReport — e.g. `temp/audits/audit-clean-code-results.json`.
 * @returns {string|null} the canonical lens (`clean-code`) or `null`.
 */
export function lensFromSourceReport(sourceReport) {
  if (typeof sourceReport !== 'string' || sourceReport.length === 0) {
    return null;
  }
  const normalised = sourceReport.replace(/\\/g, '/');
  const base = normalised.slice(normalised.lastIndexOf('/') + 1);
  const match = base.match(/^audit-(.+)-results\.\w+$/);
  if (!match) return null;
  const lens = match[1];
  return isCanonicalLens(lens) ? lens : null;
}

/**
 * The fixed lens a non-canonical report falls back to. Not in
 * {@link AUDIT_LENSES}: no `/audit-custom` workflow exists to iterate.
 */
export const AUDIT_CUSTOM_LENS = 'custom';

/** Canonical lens, else the fallback for any named report, else `null`. */
function labelLens(sourceReport) {
  if (typeof sourceReport !== 'string' || sourceReport.length === 0) {
    return null;
  }
  return lensFromSourceReport(sourceReport) ?? AUDIT_CUSTOM_LENS;
}

/**
 * One warning per report that maps to no canonical lens, so the fallback
 * label is visible before anything is filed.
 *
 * @param {string[]} reportPaths
 */
export function customLensWarnings(reportPaths) {
  return reportPaths
    .filter((reportPath) => lensFromSourceReport(reportPath) === null)
    .map(
      (reportPath) =>
        `audit lens: ${reportPath} names no canonical lens; its Stories carry audit::${AUDIT_CUSTOM_LENS}.`,
    );
}

/**
 * The dedup corpus is listed by these labels, so a named report always yields
 * one: a bespoke report gets `audit::custom` rather than none.
 *
 * @param {Array<{ sourceReport?: unknown }>} findings
 * @returns {string[]} sorted, deduped `audit::<lens>` labels.
 */
export function auditLabelsForFindings(findings) {
  const lenses = new Set();
  for (const finding of findings ?? []) {
    const lens = labelLens(finding?.sourceReport);
    if (lens) lenses.add(lens);
  }
  return [...lenses].sort().map((lens) => `audit::${lens}`);
}
