/**
 * Answer each finding against the issue corpus, then fold the answers into one
 * verdict per group: `create`, `skip-open` (any open match) or
 * `skip-reoccurring` (any closed match). The answer rides on the finding, so a
 * saved plan can be regrouped without asking GitHub again.
 */

import { routeFinding, semanticKeyFor } from '../findings/route-finding.js';
import {
  lensKeyForAuditFinding,
  toCanonicalFinding,
} from './finding-adapter.js';
import { resolveIssueIndex } from './issue-corpus.js';
import { lookupLocally } from './issue-index.js';

/**
 * @typedef {object} DedupAnswer
 * @property {'new'|'update-existing'|'duplicate'|'regression-of-closed'} decision
 * @property {{ number: number, state: string }|null} matchedIssue
 * @property {boolean} byLens — matched by lens and file alone.
 * @property {{ number: number, state: string, stateReason: string|null }[]} priorIssues
 *   — closed location neighbours a `new` answer disregarded as context.
 */

/**
 * @typedef {object} GroupClassification
 * @property {object} group — the original Group object.
 * @property {'create'|'skip-open'|'skip-reoccurring'} action
 * @property {{ number: number, state: string }[]} matchedIssues
 * @property {string[]} matchedFingerprints — full sha1 list that triggered the match.
 * @property {{ number: number, state: string, stateReason: string|null }[]} priorIssues
 * @property {{ finding: string, issue: number }[]} lensMatches — findings
 *   matched by lens and file alone, by title, so a reader can check them.
 */

/**
 * The answer of a run that checked nothing.
 *
 * @param {object} finding
 */
export function withUncheckedAnswer(finding) {
  return {
    ...finding,
    dedup: {
      decision: 'new',
      matchedIssue: null,
      byLens: false,
      priorIssues: [],
    },
  };
}

/**
 * @param {object} finding — fingerprinted.
 * @param {object} index
 * @returns {Promise<object>} the finding with its {@link DedupAnswer}.
 */
async function answerFinding(finding, index) {
  const sha = finding?.fingerprint?.full;
  if (typeof sha !== 'string') return withUncheckedAnswer(finding);
  const canonical = toCanonicalFinding(finding);
  const lensKey = lensKeyForAuditFinding(finding);
  const pool = lookupLocally(index, sha, [semanticKeyFor(canonical), lensKey]);
  const route = await routeFinding(
    canonical,
    { searchIssues: () => pool },
    { semanticKeyConfirm: true, lensKey },
  );
  const { matchedIssue } = route;
  return {
    ...finding,
    dedup: {
      decision: route.decision,
      matchedIssue: matchedIssue
        ? { number: matchedIssue.number, state: matchedIssue.state }
        : null,
      byLens: route.matchedBy === 'lens-key',
      priorIssues: route.priorIssues ?? [],
    },
  };
}

/**
 * @param {object} params
 * @param {Array<object>} params.findings — fingerprinted findings to answer.
 * @param {Array<object>} [params.corpusFindings] — the findings whose labels
 *   are listed. A severity-filtered run passes every parsed finding, so
 *   filtering before or after the listing cannot change an answer.
 * @param {(labels: string[]) => Promise<Array<object>>} [params.listAuditIssues]
 * @param {Array<object>|null} [params.issues] — pre-fetched corpus, preferred
 *   over `listAuditIssues`.
 * @returns {Promise<{ findings: Array<object>, dedupIndex?: { source: string, size: number } }>}
 */
export async function answerFindings({
  findings,
  corpusFindings = findings,
  listAuditIssues,
  issues,
}) {
  if (!Array.isArray(findings)) {
    throw new Error('answerFindings: findings must be an array');
  }
  if (findings.length === 0) return { findings: [] };
  const { index, source } = await resolveIssueIndex({
    findings: corpusFindings,
    listAuditIssues,
    issues,
  });
  return {
    findings: await Promise.all(findings.map((f) => answerFinding(f, index))),
    dedupIndex: { source, size: index.size },
  };
}

function addPriorIssues(into, issues) {
  for (const issue of issues) {
    if (!into.some((i) => i.number === issue.number)) into.push(issue);
  }
}

const OPEN_DECISIONS = new Set(['update-existing', 'duplicate']);

/**
 * @param {DedupAnswer[]} answers — the answers that matched an issue.
 * @returns {GroupClassification['action']}
 */
function actionFor(answers) {
  if (answers.length === 0) return 'create';
  return answers.some((a) => OPEN_DECISIONS.has(a.decision))
    ? 'skip-open'
    : 'skip-reoccurring';
}

/**
 * @param {object} group — its findings answered.
 * @returns {GroupClassification}
 */
function classifyGroup(group) {
  const findings = group.findings ?? [];
  const matched = findings.filter((f) => f.dedup.decision !== 'new');
  const priorIssues = [];
  for (const f of findings) addPriorIssues(priorIssues, f.dedup.priorIssues);
  return {
    group,
    action: actionFor(matched.map((f) => f.dedup)),
    matchedIssues: matched.map((f) => f.dedup.matchedIssue),
    matchedFingerprints: [...new Set(matched.map((f) => f.fingerprint.full))],
    priorIssues,
    lensMatches: matched
      .filter((f) => f.dedup.byLens)
      .map((f) => ({ finding: f.title, issue: f.dedup.matchedIssue.number })),
  };
}

/**
 * Pure: reads only the answers already on the findings.
 *
 * @param {Array<object>} groups — output of `groupFindings` over answered findings.
 * @returns {{ classifications: GroupClassification[], summary: { create: number, createWithPriorIssues: number, skipOpen: number, skipReoccurring: number } }}
 */
export function classifyGroups(groups) {
  if (!Array.isArray(groups)) {
    throw new Error('classifyGroups: groups must be an array');
  }
  const classifications = groups.map(classifyGroup);
  const count = (action) =>
    classifications.filter((c) => c.action === action).length;
  return {
    classifications,
    summary: {
      create: count('create'),
      createWithPriorIssues: classifications.filter(
        (c) => c.action === 'create' && c.priorIssues.length > 0,
      ).length,
      skipOpen: count('skip-open'),
      skipReoccurring: count('skip-reoccurring'),
    },
  };
}
