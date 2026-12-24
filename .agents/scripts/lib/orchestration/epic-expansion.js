/**
 * epic-expansion.js — turn a container-Epic id into the open Story ids under
 * it; runs strictly before Story resolution.
 */

import { TYPE_LABELS } from '../label-constants.js';
import { concurrentMap } from '../util/concurrent-map.js';
import { isEpicTicket, readEpicChildIdsFrom } from './epic-container.js';
import { isSatisfiedBlocker } from './resolve-stories.js';
import { FETCH_CONCURRENCY } from './ticket-reads.js';

/**
 * @param {{ labels?: unknown }} issue
 */
function isStoryTicket(issue) {
  const raw = issue?.labels;
  if (!Array.isArray(raw)) return false;
  return raw
    .map((l) => (typeof l === 'string' ? l : l?.name))
    .includes(TYPE_LABELS.STORY);
}

/**
 * A degraded read and a truly empty Epic need different remedies, so they
 * get different messages.
 */
function noChildrenError(id, nativeReadFailed) {
  if (nativeReadFailed) {
    return new Error(
      `[resolve-stories] Epic #${id} expanded to no child Stories, but the ` +
        `native sub-issue read failed — the list is incomplete, not empty. ` +
        `Re-run once the GitHub API read succeeds.`,
    );
  }
  return new Error(
    `[resolve-stories] Epic #${id} lists no child Stories. An Epic is a container: ` +
      `link its Stories (a "- [ ] #N" checklist line or a GitHub sub-issue) ` +
      `or deliver the Story ids directly.`,
  );
}

/**
 * @returns {string|null} Why this child cannot be delivered, or `null`.
 */
function childProblem({ id, ticket, err }) {
  if (err) return `could not read child #${id} (${err.message ?? err})`;
  if (!ticket) return `child #${id} was not found`;
  if (!isStoryTicket(ticket)) {
    return `child #${id} is not a ${TYPE_LABELS.STORY}, and only Stories are deliverable`;
  }
  return null;
}

/**
 * Read the listed children several at a time and keep the open Stories, in
 * list order. A child with a problem is skipped with a warning, since a stray
 * link must not wedge the run.
 *
 * @returns {Promise<Array<{ id: number, ticket: object }>>}
 */
async function readOpenChildren({ epicId, childIds, getTicket, warn }) {
  const reads = await concurrentMap(
    childIds,
    async (id) => {
      try {
        return { id, ticket: await getTicket(id) };
      } catch (err) {
        return { id, err };
      }
    },
    { concurrency: FETCH_CONCURRENCY },
  );
  return reads.filter((read) => {
    const problem = childProblem(read);
    if (problem) {
      warn?.(`[resolve-stories] Epic #${epicId}: ${problem} — skipping it.`);
      return false;
    }
    return !isSatisfiedBlocker(read.ticket);
  });
}

/**
 * @returns {Promise<Array<{ id: number, ticket: object }>>} The Epic's open
 *   child Stories, never empty.
 */
async function expandEpic({ id, epic, getTicket, readNativeChildIds, warn }) {
  const { ids: childIds, nativeReadFailed } = await readEpicChildIdsFrom({
    epic,
    readNativeChildIds,
    onWarn: warn,
  });
  if (childIds.length === 0) throw noChildrenError(id, nativeReadFailed);

  const open = await readOpenChildren({
    epicId: id,
    childIds,
    getTicket,
    warn,
  });
  if (open.length === 0) {
    throw new Error(
      `[resolve-stories] Epic #${id} has ${childIds.length} child Story(ies), ` +
        `but none are still open — every one is closed or agent::done. ` +
        `There is nothing left to deliver.`,
    );
  }
  return open;
}

/**
 * Expand container-Epic ids to their open child Stories (deduped, first-seen
 * order; other ids pass through), so everything downstream sees only Story
 * ids. Closed/done children are dropped (dependents treat them as satisfied
 * foreign blockers). Expanding to nothing is an error, never a silent no-op.
 *
 * @param {{
 *   ids: number[],
 *   getTicket: (id: number) => Promise<object|null>,
 *   readNativeChildIds?: (epic: object) => Promise<number[]>,
 *   warn?: (msg: string) => void,
 * }} opts
 * @returns {Promise<{ ids: number[], tickets: object[], expansions: Array<{ epicId: number, childIds: number[] }> }>}
 *   `tickets[i]` is the ticket read for `ids[i]`.
 */
export async function expandEpicIds({
  ids,
  getTicket,
  readNativeChildIds,
  warn,
}) {
  const named = await concurrentMap(ids, (id) => getTicket(id), {
    concurrency: FETCH_CONCURRENCY,
  });
  const ticketById = new Map();
  const expansions = [];

  for (const [index, id] of ids.entries()) {
    const ticket = named[index];
    if (!ticket) {
      throw new Error(`[resolve-stories] Issue #${id} was not found.`);
    }
    let entries = [{ id, ticket }];
    if (isEpicTicket(ticket)) {
      entries = await expandEpic({
        id,
        epic: ticket,
        getTicket,
        readNativeChildIds,
        warn,
      });
      expansions.push({ epicId: id, childIds: entries.map((e) => e.id) });
    }
    for (const entry of entries) {
      if (!ticketById.has(entry.id)) ticketById.set(entry.id, entry.ticket);
    }
  }

  return {
    ids: [...ticketById.keys()],
    tickets: [...ticketById.values()],
    expansions,
  };
}
