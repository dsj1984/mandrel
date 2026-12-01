/**
 * head-commit-time.js — the PR head commit's committed time, a merge-wait
 * budget anchor: a new head restarts CI, so it starts a fresh budget.
 */

import { parseApiJson } from '../gh-pr-rest.js';

/** A commit's time never changes, so each head is read once per process. */
const committedAtByHead = new Map();

/**
 * @param {{ headSha?: string|null, gh?: { api?: Function },
 *   timeoutMs?: number, bound?: (call: Promise<unknown>) => Promise<unknown> }} args
 *   `bound` wraps the call in the caller's wall-clock timeout.
 * @returns {Promise<string|null>} `null` when unreadable, so the anchor
 *   falls back to the PR's other times.
 */
export async function readHeadCommittedAt({
  headSha,
  gh,
  timeoutMs,
  bound = (call) => call,
}) {
  if (typeof headSha !== 'string' || !headSha) return null;
  if (typeof gh?.api !== 'function') return null;
  if (committedAtByHead.has(headSha)) return committedAtByHead.get(headSha);
  try {
    const commit = parseApiJson(
      await bound(
        gh.api({
          method: 'GET',
          endpoint: `repos/{owner}/{repo}/commits/${encodeURIComponent(headSha)}`,
          execOpts: { timeoutMs },
        }),
      ),
    );
    const committedAt = commit?.commit?.committer?.date;
    if (typeof committedAt !== 'string' || !committedAt) return null;
    committedAtByHead.set(headSha, committedAt);
    return committedAt;
  } catch {
    return null;
  }
}
