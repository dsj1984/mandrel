/**
 * review-survival.js — how many recorded review runs each open CRITICAL
 * survived in. The review cap reads the highest count: a finding the
 * worker's fixes did not remove.
 *
 * A run counts only with evidence the finding is still there: the reviewer
 * raised it again at an overlapping location, or a recheck voter confirmed a
 * carried one. A same-id finding at a non-overlapping location starts its own
 * count, and a `fixed`/`refuted` outcome restarts every count for its id.
 */

import { instancesOverlap } from './review-history.js';

const RESETS = new Set(['fixed', 'refuted']);

/** Raised by the reviewer, or carried and confirmed by a recheck voter. */
const evidenced = (f) => !f.carried || f.recheck === 'confirmed';

/** The chain of `f.id` sharing a location with `f`, opened when none does. */
function chainOf(chains, f) {
  const list = chains.get(f.id) ?? [];
  const found = list.find((c) =>
    instancesOverlap(f.instances ?? [], c.instances),
  );
  if (found) return found;
  const fresh = { id: f.id, instances: f.instances ?? [], count: 0 };
  chains.set(f.id, [...list, fresh]);
  return fresh;
}

/** Count `f` once per run on its location chain. */
function survive(chains, f, bumped) {
  const chain = chainOf(chains, f);
  if (bumped.has(chain)) return;
  bumped.add(chain);
  chain.count += 1;
  chain.instances = f.instances ?? [];
}

/** Drop the chains of every id a run settled `fixed` or `refuted`. */
function resetSettled(chains, run) {
  const outcomes = Array.isArray(run?.earlierCriticals)
    ? run.earlierCriticals
    : [];
  for (const o of outcomes) if (RESETS.has(o?.status)) chains.delete(o.id);
}

/**
 * @param {{ runs: Array<{ findings?: object[], earlierCriticals?: object[] }> }} history
 * @param {(run: object) => object[]} countedIn the findings a run counts.
 * @param {Set<string>} open the ids still open.
 * @returns {{ count: number, id: string|null }} the longest survivor.
 */
export function longestSurvivor(history, countedIn, open) {
  const chains = new Map();
  for (const run of history.runs) {
    resetSettled(chains, run);
    const bumped = new Set();
    for (const f of countedIn(run)) {
      if (open.has(f.id) && evidenced(f)) survive(chains, f, bumped);
    }
  }
  return topChain([...chains.values()].flat());
}

/** The chain with the highest count, the first among equals. */
const topChain = (all) =>
  all.reduce(
    (top, c) => (c.count > top.count ? { count: c.count, id: c.id } : top),
    {
      count: 0,
      id: null,
    },
  );
