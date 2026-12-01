/**
 * review-owned-rules.js — one owner per rule. When an installed deterministic
 * checker passes at the reviewed head, its rule leaves the review: the prompt
 * drops the clause, a finding of its family inside the checker's languages is
 * dropped, and an earlier CRITICAL of that family is resolved `fixed`. A
 * checker that fails, errors or is not installed leaves the review untouched.
 *
 * @typedef {import('./review-providers/types.js').Finding} Finding
 * @typedef {{ input: { ownedRules?: string[] }, families: Set<string>,
 *   record: { checkerRuns?: Record<string, 'pass'|'fail'|'error'> } }} OwnedRules
 */

import { scanCommentCitations, scanKind } from '../comment-citations.js';
import {
  COMMENT_CITATIONS_CHECKER,
  commentCitationInstall,
} from '../config/comment-citation-install.js';
import { gitSpawn } from '../git-utils.js';
import { PROJECT_ROOT } from '../project-root.js';
import {
  COMMENT_CITES_TICKET,
  canonicalClass,
} from './review-providers/finding-families.js';
import { findingInstances } from './review-providers/finding-identity.js';

const OWNED_FIXED_REASON =
  'the installed comment-citation checker passes at this head';

/**
 * Run each installed checker at `baseRef...headRef`. `input` carries the
 * passing rules into the review input (nothing when none passed).
 *
 * @param {{ config: object, baseRef: string, headRef: string,
 *   opts: { cwd?: string, gitSpawnFn?: typeof gitSpawn,
 *     citationScanFn?: typeof scanCommentCitations,
 *     logger?: { warn?: Function } } }} args
 * @returns {OwnedRules}
 */
export function resolveOwnedRules({ config, baseRef, headRef, opts }) {
  const none = { input: {}, families: new Set(), record: {} };
  const install = commentCitationInstall(config);
  if (!install.installed) return none;
  const ran = (status) => ({
    ...none,
    record: { checkerRuns: { [COMMENT_CITATIONS_CHECKER]: status } },
  });
  let result;
  try {
    result = (opts.citationScanFn ?? scanCommentCitations)({
      cwd: opts.cwd ?? PROJECT_ROOT,
      base: baseRef,
      head: headRef,
      externalIds: install.externalIds,
      gitSpawnFn: opts.gitSpawnFn ?? gitSpawn,
    });
  } catch (err) {
    result = { ok: false, reason: err?.message ?? String(err) };
  }
  if (!result.ok) {
    opts.logger?.warn?.(
      `[code-review] comment-citation checker did not run (${result.reason}); the review keeps the rule`,
    );
    return ran('error');
  }
  if (!result.passed) return ran('fail');
  return {
    ...ran('pass'),
    input: { ownedRules: [COMMENT_CITATIONS_CHECKER] },
    families: new Set([COMMENT_CITES_TICKET]),
  };
}

const inCheckerScope = (instance) => scanKind(instance.file) !== null;

/**
 * Every location of `finding` sits in a file the citation checker reads.
 *
 * @param {Finding} finding
 */
export function inCitationScope(finding) {
  const instances = findingInstances(finding);
  return instances.length > 0 && instances.every(inCheckerScope);
}

const ownedFamily = (finding, owned) =>
  owned.families.has(canonicalClass(finding?.class));

/** Owned: an owned family, every location in a language the checker reads. */
function isOwned(finding, owned) {
  return ownedFamily(finding, owned) && inCitationScope(finding);
}

/** An owned-family finding keeps only the locations the checker cannot read. */
function withoutOwnedLocations(finding) {
  const rest = findingInstances(finding).filter((i) => !inCheckerScope(i));
  const [first] = rest;
  const located = { ...finding, instances: rest, file: first.file };
  if (first.line) located.line = first.line;
  else delete located.line;
  return located;
}

/**
 * Drop the owned locations of an owned-family finding; a finding left with
 * none is dropped. `owned` counts the locations dropped.
 *
 * @param {Finding[]} findings
 * @param {OwnedRules} owned
 * @returns {{ findings: Finding[], owned: number }}
 */
export function applyOwnedRules(findings, owned) {
  if (owned.families.size === 0) return { findings, owned: 0 };
  let count = 0;
  const kept = [];
  for (const f of findings) {
    if (!ownedFamily(f, owned)) {
      kept.push(f);
      continue;
    }
    const all = findingInstances(f);
    const inScope = all.filter(inCheckerScope).length;
    count += inScope;
    if (inScope < all.length || all.length === 0) {
      kept.push(inScope === 0 ? f : withoutOwnedLocations(f));
    }
  }
  return { findings: kept, owned: count };
}

/**
 * An earlier CRITICAL the passing checker now owns settles `fixed`, with no
 * re-check; anything else is left to the history.
 *
 * @param {{ finding: object }} entry
 * @param {OwnedRules|undefined} owned
 * @returns {{ status: 'fixed', reason: string }|null}
 */
export const settleOwned = (entry, owned) =>
  owned && isOwned(entry.finding, owned)
    ? { status: 'fixed', reason: OWNED_FIXED_REASON }
    : null;
