/**
 * refresh-line.js — the `Baseline-refresh: <kind>[, <kind>]` key line. Close
 * writes it into the PR body so a squash commit built from that body still
 * acknowledges the refreshed kinds; check-baselines reads it from commit
 * message bodies.
 */

import { replaceBeneathCloses } from '../pr-body-lines.js';

/** Commit-subject substring that acknowledges a deliberate refresh. */
export const REFRESH_TAG = 'baseline-refresh:';

const KEY = 'Baseline-refresh';

/** Line-anchored, so prose that mentions the key mid-sentence never matches. */
const LINE_PATTERN = /^Baseline-refresh:[ \t]*(.*?)[ \t]*$/gim;

function isRefreshLine(line) {
  return /^Baseline-refresh:/i.test(line);
}

/**
 * Kinds named by every key line in `message`, lower-cased, deduped, sorted.
 * Unknown names come back too; the caller matches only the kind it judges.
 */
export function readRefreshKinds(message) {
  const kinds = new Set();
  for (const [, value] of String(message ?? '').matchAll(LINE_PATTERN)) {
    for (const name of value.split(',')) {
      const kind = name.trim().toLowerCase();
      if (kind.length > 0) kinds.add(kind);
    }
  }
  return [...kinds].sort();
}

/** A blank separator then the key line; none for no kinds. */
export function refreshLines(kinds) {
  if (kinds.length === 0) return [];
  return ['', `${KEY}: ${[...kinds].sort().join(', ')}`];
}

/**
 * `body` with its key line replaced by `kinds`' (removed when empty), placed
 * beneath `Closes #<id>`.
 */
export function rewriteRefreshLine(body, kinds) {
  return replaceBeneathCloses(body, isRefreshLine, refreshLines(kinds));
}
