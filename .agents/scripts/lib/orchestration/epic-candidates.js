/**
 * epic-candidates.js — rank the open container Epics a new plan could join,
 * for the operator to pick at Gate #3 (joining a different cohort is a
 * decision, not a fingerprint match). The list is complete, never
 * thresholded: hiding a low scorer is how one body of work gets two
 * containers. Scoring reuses `duplicate-search.js`'s tokenizer and overlap —
 * a triage signal, not semantic search.
 */

import { overlapScore, tokenize } from '../duplicate-search.js';
import { Logger } from '../Logger.js';
import { TYPE_LABELS } from '../label-constants.js';
import { isEpicTicket, readEpicChildIds } from './epic-container.js';

/**
 * @param {{ owner?: string, repo?: string }} [opts]
 */
function buildEpicUrl(id, { owner, repo } = {}) {
  if (owner && repo) return `https://github.com/${owner}/${repo}/issues/${id}`;
  return `#${id}`;
}

/**
 * Child titles carry the concrete vocabulary an abstract Epic title lacks. A
 * child outside the open-Story listing adds nothing.
 *
 * @param {{ epic: object, seedTokens: Set<string>, storyTitles: Map<number, string>, owner?: string, repo?: string }} opts
 * @returns {{ id: number, title: string, url: string, score: number, childIds: number[] }|null}
 */
function scoreEpic({ epic, seedTokens, storyTitles, owner, repo }) {
  // Declared ticket shape: `id` is the issue number.
  const id = Number(epic?.id);
  if (!Number.isInteger(id) || id <= 0) return null;

  const title = typeof epic?.title === 'string' ? epic.title : '';
  const body = typeof epic?.body === 'string' ? epic.body : '';
  const childIds = readEpicChildIds(body);
  const childTitles = childIds
    .map((childId) => storyTitles.get(childId) ?? '')
    .join(' ');

  const corpus = `${title}\n${body}\n${childTitles}`;
  const score = overlapScore(seedTokens, tokenize(corpus));

  return {
    id,
    title,
    url: epic?.url ?? buildEpicUrl(id, { owner, repo }),
    score: Number(score.toFixed(4)),
    childIds,
  };
}

/**
 * Every open container Epic ranked by seed overlap. Closed Epics are
 * finished work and never candidates. Failures degrade to `[]`.
 *
 * @param {{
 *   seed: string,
 *   provider: object,
 *   openStories?: Array<{ id: number, title: string }>,
 *   owner?: string,
 *   repo?: string,
 * }} args
 * @returns {Promise<Array<{ id: number, title: string, url: string, score: number, childIds: number[] }>>}
 */
export async function findOpenEpicCandidates({
  seed,
  provider,
  openStories = [],
  owner,
  repo,
}) {
  if (typeof seed !== 'string' || seed.trim() === '') return [];
  if (typeof provider?.listTicketsByLabel !== 'function') return [];

  const seedTokens = tokenize(seed);
  if (seedTokens.size === 0) return [];

  let issues;
  try {
    issues = await provider.listTicketsByLabel({
      state: 'open',
      labels: TYPE_LABELS.EPIC,
    });
  } catch (err) {
    Logger.warn(
      `[epic-candidates] open-Epic listing degraded to no candidates: ${err?.message ?? err}`,
    );
    return [];
  }

  const epics = (Array.isArray(issues) ? issues : []).filter(isEpicTicket);
  const storyTitles = new Map(openStories.map((s) => [s.id, s.title]));

  return epics
    .map((epic) => scoreEpic({ epic, seedTokens, storyTitles, owner, repo }))
    .filter((c) => c !== null)
    .sort((a, b) => b.score - a.score || a.id - b.id);
}
