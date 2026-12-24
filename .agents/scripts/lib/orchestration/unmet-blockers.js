/**
 * Blockers outside the resolved set, which it will not land itself: which are
 * done, and what to say about the rest.
 *
 * @module lib/orchestration/unmet-blockers
 */

import { rethrowPrimaryLimit } from '../gh-rate-limit.js';
import { Logger } from '../Logger.js';
import { concurrentMap } from '../util/concurrent-map.js';
import { isSatisfiedBlocker } from './resolve-stories.js';
import { FETCH_CONCURRENCY } from './ticket-reads.js';

/** Matches the beat's wedged exit: undone work waits on an unmet blocker. */
const UNMET_BLOCKER_EXIT_CODE = 3;

/**
 * A landed foreign blocker must enter `done[]` or its dependent waits forever;
 * an unreadable one stays out (unknown means still gating).
 *
 * @returns {Promise<{ done: number[], unreadable: number[] }>}
 */
export async function resolveForeignBlockers({ provider, dag, inSetIds }) {
  const foreign = [
    ...new Set(
      dag.flatMap((node) => node.dependsOn).filter((dep) => !inSetIds.has(dep)),
    ),
  ];
  const unreadable = [];
  const resolved = await concurrentMap(
    foreign,
    async (id) => {
      try {
        const issue = await provider.getTicket(id);
        if (!issue) throw new Error('not found');
        return isSatisfiedBlocker(issue) ? id : null;
      } catch (err) {
        // Read as "still gating", a used-up rate limit would wedge the run.
        rethrowPrimaryLimit(err);
        Logger.warn(
          `[resolve-stories] Could not read foreign blocker #${id} (${err?.message ?? err}) — ` +
            `treating it as still gating.`,
        );
        unreadable.push(id);
        return null;
      }
    },
    { concurrency: FETCH_CONCURRENCY },
  );
  return { done: resolved.filter((id) => id !== null), unreadable };
}

/**
 * Blockers outside the set that still gate a Story in it that is not done. A
 * blocker inside the set is not listed: the run itself lands it.
 *
 * @param {{ dag: { id: number, dependsOn: number[] }[], done: number[] }} envelope
 * @param {number[]} unreadable Blockers whose read failed.
 * @returns {{ id: number, state: 'open'|'unreadable', blocks: number[] }[]}
 */
export function listUnmetBlockers({ dag, done }, unreadable) {
  const doneIds = new Set(done);
  const inSetIds = new Set(dag.map((node) => node.id));
  const blocksById = new Map();
  for (const node of dag) {
    if (doneIds.has(node.id)) continue;
    for (const dep of node.dependsOn) {
      if (doneIds.has(dep) || inSetIds.has(dep)) continue;
      blocksById.set(dep, [...(blocksById.get(dep) ?? []), node.id]);
    }
  }
  return [...blocksById]
    .sort(([a], [b]) => a - b)
    .map(([id, blocks]) => ({
      id,
      state: unreadable.includes(id) ? 'unreadable' : 'open',
      blocks,
    }));
}

/** The command as it was run, with other ids or one more flag. */
function renderCommand({ native, allowUnlabelled, pretty }, ids, flag) {
  return [
    `node .agents/scripts/resolve-stories.js --ids ${ids.join(',')}`,
    native === false ? '--no-native' : null,
    allowUnlabelled ? '--allow-unlabelled' : null,
    pretty ? '--pretty' : null,
    flag,
  ]
    .filter(Boolean)
    .join(' ');
}

const BLOCKER_STATES = Object.freeze({
  open: 'open',
  unreadable: 'could not be read, so it may still be open',
});

/**
 * Judge a one-Story set: a beat reports a wedge for a larger one, but a lone
 * Story is delivered without a beat.
 *
 * @param {{ stories: object[], unmetBlockers: object[] }} envelope
 * @param {{ ids: number[], native?: boolean, pretty?: boolean,
 *   allowUnlabelled?: boolean, ignoreBlockers?: boolean }} args
 * @param {{ write(s: string): void }} stderr
 * @returns {number} Exit code.
 */
export function judgeLoneStory({ stories, unmetBlockers }, args, stderr) {
  if (stories.length !== 1 || unmetBlockers.length === 0) return 0;
  const story = `Story #${stories[0].id}`;
  const blockers = unmetBlockers
    .map(({ id, state }) => `#${id} (${BLOCKER_STATES[state]})`)
    .join(', ');
  if (args.ignoreBlockers) {
    stderr.write(
      `[resolve-stories] ⚠️ --ignore-blockers: ${story} goes ahead of ${blockers}.\n`,
    );
    return 0;
  }
  const withBlockers = [...args.ids, ...unmetBlockers.map(({ id }) => id)];
  stderr.write(
    `[resolve-stories] ${story} is waiting on a blocker that is not done: ${blockers}.\n` +
      `  Deliver the blocker in the same run:\n` +
      `    ${renderCommand(args, withBlockers)}\n` +
      `  Or deliver ${story} without it:\n` +
      `    ${renderCommand(args, args.ids, '--ignore-blockers')}\n`,
  );
  return UNMET_BLOCKER_EXIT_CODE;
}
