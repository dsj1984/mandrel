/**
 * review-providers/finding-families.js — canonical families for LLM finding
 * classes. A provider names its own class slug, so one defect can come back
 * under two names; a registered family folds its aliases into one slug, so
 * the finding id, the review history and the round count see one defect. A
 * family bound to a checker is mechanically verifiable once that checker is
 * installed.
 *
 * @typedef {import('./types.js').Finding} Finding
 */

import {
  COMMENT_CITATIONS_CHECKER,
  commentCitationInstall,
} from '../../config/comment-citation-install.js';
import { findingInstances } from './finding-identity.js';

export const COMMENT_CITES_TICKET = 'comment-cites-ticket';

/** @type {ReadonlyArray<{ family: string, alias: RegExp, checker: string|null }>} */
export const FINDING_FAMILIES = Object.freeze([
  Object.freeze({
    family: COMMENT_CITES_TICKET,
    alias:
      /^(?:comment-(?:cites|references|mentions)-(?:ticket|story|stories|issue|pr|pull-request|epic)(?:-[a-z0-9]+)*|(?:ticket|story|issue)-(?:number|ref|reference|citation)s?-in-comments?)$/,
    checker: COMMENT_CITATIONS_CHECKER,
  }),
  Object.freeze({
    family: 'comment-names-deleted-file',
    alias:
      /^comment-(?:names|references|mentions|cites)-(?:deleted|removed)-(?:file|path|module)s?(?:-[a-z0-9]+)*$/,
    checker: null,
  }),
]);

const byFamily = new Map(FINDING_FAMILIES.map((f) => [f.family, f]));

/**
 * The registered family slug `cls` belongs to, else `cls` unchanged.
 *
 * @param {string|null|undefined} cls
 * @returns {string|null|undefined}
 */
export function canonicalClass(cls) {
  if (!cls) return cls;
  return FINDING_FAMILIES.find((f) => f.alias.test(cls))?.family ?? cls;
}

/** @param {string|null|undefined} cls */
export const isRegisteredFamily = (cls) => byFamily.has(canonicalClass(cls));

/**
 * The families whose checker this config installs.
 *
 * @param {object|null|undefined} config
 * @returns {Set<string>}
 */
export function checkerBackedFamilies(config) {
  const installed = new Set();
  if (commentCitationInstall(config).installed) {
    installed.add(COMMENT_CITATIONS_CHECKER);
  }
  return new Set(
    FINDING_FAMILIES.filter((f) => f.checker && installed.has(f.checker)).map(
      (f) => f.family,
    ),
  );
}

/** @param {{ file: string, line?: number }} i */
const instanceKey = (i) => `${i.file}:${i.line ?? ''}`;

/**
 * Merge findings of one registered family into the first, its `instances`
 * the de-duplicated union. Unregistered classes never merge: two different
 * bugs can share a generic slug.
 *
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
export function mergeFamilies(findings) {
  const lead = new Map();
  const out = [];
  for (const f of findings) {
    const family = canonicalClass(f?.class);
    const key = byFamily.has(family) ? `${f.severity}\0${family}` : null;
    const first = key ? lead.get(key) : null;
    if (!first) {
      const copy = key ? { ...f, class: family } : f;
      if (key) lead.set(key, copy);
      out.push(copy);
      continue;
    }
    const seen = new Set(findingInstances(first).map(instanceKey));
    const added = findingInstances(f).filter((i) => !seen.has(instanceKey(i)));
    first.instances = [...findingInstances(first), ...added];
  }
  return out;
}
