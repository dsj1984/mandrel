/**
 * review-providers/finding-identity.js — a finding's stable identity across
 * review runs. Line numbers are left out because they move between heads.
 *
 * @typedef {import('./types.js').Finding} Finding
 */

import { createHash } from 'node:crypto';

/** A finding naming one unmet `acceptance[]` item. */
export const ACCEPTANCE_CATEGORY = 'acceptance';

/** @param {{ category?: string }} finding */
export const isAcceptance = (finding) =>
  finding?.category === ACCEPTANCE_CATEGORY;

/**
 * @param {Finding} finding
 * @returns {{ file: string, line?: number }[]}
 */
export function findingInstances(finding) {
  if (Array.isArray(finding?.instances) && finding.instances.length > 0) {
    return finding.instances;
  }
  if (!finding?.file) return [];
  return Number.isInteger(finding.line)
    ? [{ file: finding.file, line: finding.line }]
    : [{ file: finding.file }];
}

function normalizeTitle(title) {
  return String(title ?? '')
    .toLowerCase()
    .replace(/\d+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * First 12 hex chars of sha256 over class (else category), first instance
 * file and, for a class-less finding, its normalized title. An unmet criterion
 * is its title alone, whatever file the reviewer names for the gap. A finding
 * carried forward from the review history keeps the id it was recorded under.
 *
 * @param {Finding} finding
 */
export const findingId = (finding) => finding?.carriedId ?? contentId(finding);

/** Two criteria may differ only in a number, so theirs keep it. */
const titleKey = (finding) =>
  isAcceptance(finding) ? finding.title : normalizeTitle(finding?.title);

const fileKey = (finding) =>
  isAcceptance(finding) ? '' : (findingInstances(finding)[0]?.file ?? '');

/** @param {Finding} finding */
function contentId(finding) {
  const cls = finding?.class;
  const parts = [
    cls || finding?.category || 'bug',
    fileKey(finding),
    cls ? '' : titleKey(finding),
  ];
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 12);
}
