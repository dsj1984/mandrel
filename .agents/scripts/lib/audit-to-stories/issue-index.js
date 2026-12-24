/**
 * Local index of `audit::*` Issues by provenance footer, listed once per run,
 * so no lookup needs a search. Pure.
 */

import {
  parseFingerprintFooter,
  parseSemanticKeyFooter,
} from '../findings/route-finding.js';

/**
 * @param {Map<string, object[]>} map
 */
function push(map, key, record) {
  const bucket = map.get(key);
  if (bucket) bucket.push(record);
  else map.set(key, [record]);
}

/**
 * An issue with neither footer is indexed under nothing.
 *
 * @param {Array<{ number: number, state: string, body?: string }>} issues
 * @returns {{ byFingerprint: Map<string, object[]>, bySemanticKey: Map<string, object[]>, size: number }}
 */
export function buildIssueIndex(issues) {
  const byFingerprint = new Map();
  const bySemanticKey = new Map();
  const records = (issues ?? []).filter(
    (issue) => typeof issue?.number === 'number',
  );
  for (const issue of records) {
    for (const sha of parseFingerprintFooter(issue.body)) {
      push(byFingerprint, sha, issue);
    }
    for (const key of parseSemanticKeyFooter(issue.body)) {
      push(bySemanticKey, key, issue);
    }
  }
  return { byFingerprint, bySemanticKey, size: records.length };
}

/**
 * Every issue sharing the finding's fingerprint or one of its footer keys,
 * each once. An empty key matches nothing.
 *
 * @param {{ byFingerprint: Map, bySemanticKey: Map }} index
 * @param {string} sha
 * @param {string[]} keys
 * @returns {object[]}
 */
export function lookupLocally(index, sha, keys) {
  const exact = index.byFingerprint.get(sha) ?? [];
  const byKey = keys
    .filter(Boolean)
    .flatMap((key) => index.bySemanticKey.get(key) ?? []);
  return [...new Set([...exact, ...byKey])];
}
