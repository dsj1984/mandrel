/** Resolve the one issue corpus a dedup run reads. Never searches. */

import { auditLabelsForFindings } from './audit-lenses.js';
import { buildIssueIndex } from './issue-index.js';

/**
 * A failed listing stops the run: an unchecked plan re-files every tracked
 * finding, so going on without the corpus is the operator's call.
 *
 * @param {unknown} err
 * @returns {Error}
 */
function listingFailedError(err) {
  // One line: for a used-up rate limit the CLI prints only the line naming it.
  const reason = String(err?.message ?? err)
    .replace(/\s+/g, ' ')
    .trim();
  return new Error(
    `dedup listing failed: ${reason}. Nothing was ` +
      'planned or filed. To continue, either hand over the audit issues with ' +
      '--issues-file <path>, or accept a run that is not checked for ' +
      'duplicates with --no-provider.',
    { cause: err },
  );
}

/**
 * An injected `issues` corpus wins, and `[]` is a valid one; otherwise the
 * findings' `audit::*` labels are listed once.
 *
 * @param {{ findings: Array<object>, issues?: Array<object>|null,
 *   listAuditIssues?: (labels: string[]) => Promise<Array<object>> }} params
 * @returns {Promise<{ index: object, source: 'injected'|'prefetch' }>}
 * @throws {Error} when the listing fails, or there is no corpus and no port.
 */
export async function resolveIssueIndex({ findings, issues, listAuditIssues }) {
  if (Array.isArray(issues)) {
    return { index: buildIssueIndex(issues), source: 'injected' };
  }
  if (typeof listAuditIssues !== 'function') {
    throw new Error(
      'resolveIssueIndex: a listAuditIssues port or an `issues` corpus is required',
    );
  }
  const labels = auditLabelsForFindings(findings);
  try {
    return {
      index: buildIssueIndex(await listAuditIssues(labels)),
      source: 'prefetch',
    };
  } catch (err) {
    throw listingFailedError(err);
  }
}
