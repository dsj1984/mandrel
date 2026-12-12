/**
 * review-survival.js — how many recorded review runs each open CRITICAL
 * survived in, and how many runs stalled. The review cap reads both: a
 * finding the worker's fixes did not remove, and rounds that made no
 * progress.
 *
 * The run that first raises a finding at a location counts one. A later run
 * counts for that location only with evidence the finding is still there: the
 * reviewer raised it again at an overlapping location and, when a verifier
 * ran, a vote confirmed it; or a recheck voter confirmed a carried one. A
 * same-id finding at a non-overlapping location starts its own count, and a
 * `fixed`/`refuted` outcome restarts every count for its id.
 */

import { instancesOverlap } from './review-history.js';

const RESETS = new Set(['fixed', 'refuted']);

/** A carried finding first raised elsewhere opens no count of its own. */
const opens = (f) => !f.carried || f.recheck === 'confirmed';

/**
 * Still there: a confirmed recheck for a carried finding; a re-raise the
 * verifier confirmed, or one no verifier checked (`verified` unset).
 */
const evidenced = (f) =>
  f.carried ? f.recheck === 'confirmed' : f.verified !== 'unconfirmed';

/** The chain of `f.id` sharing a location with `f`, or `undefined`. */
const overlapping = (chains, f) =>
  (chains.get(f.id) ?? []).find((c) =>
    instancesOverlap(f.instances ?? [], c.instances),
  );

function openChain(chains, f) {
  const fresh = { id: f.id, instances: f.instances ?? [], count: 0 };
  chains.set(f.id, [...(chains.get(f.id) ?? []), fresh]);
  return fresh;
}

/** The chain `f` counts on this run, or `null` when it counts nowhere. */
function chainFor(chains, f) {
  const found = overlapping(chains, f);
  if (found) return evidenced(f) ? found : null;
  return opens(f) ? openChain(chains, f) : null;
}

/** Bump `f`'s chain once per run. */
function bump(chains, f, bumped) {
  const chain = chainFor(chains, f);
  if (!chain || bumped.has(chain)) return;
  bumped.add(chain);
  chain.count += 1;
  chain.instances = f.instances ?? [];
}

function resetSettled(chains, run) {
  const outcomes = Array.isArray(run?.earlierCriticals)
    ? run.earlierCriticals
    : [];
  for (const o of outcomes) if (RESETS.has(o?.status)) chains.delete(o.id);
}

/**
 * Count one run: each chain once, however many of its instances it raised.
 *
 * @returns {boolean} stalled — a CRITICAL open before the run is evidenced in it.
 */
function countRun(chains, findings) {
  const known = new Set(chains.keys());
  const bumped = new Set();
  for (const f of findings) bump(chains, f, bumped);
  return findings.some((f) => known.has(f.id) && evidenced(f));
}

/**
 * @param {{ runs: Array<{ findings?: object[], earlierCriticals?: object[] }> }} history
 * @param {(run: object) => object[]} countedIn the findings a run counts.
 * @param {Set<string>} open the ids still open.
 * @returns {{ count: number, id: string|null, stalled: number }} the longest
 *   open survivor, and the stalled runs.
 */
export function measureSurvival(history, countedIn, open) {
  const chains = new Map();
  let stalled = 0;
  for (const run of history.runs) {
    resetSettled(chains, run);
    if (countRun(chains, countedIn(run))) stalled += 1;
  }
  const live = [...chains.values()].flat().filter((c) => open.has(c.id));
  return { ...topChain(live), stalled };
}

/** The chain with the highest count, the first among equals. */
const topChain = (all) =>
  all.reduce(
    (top, c) => (c.count > top.count ? { count: c.count, id: c.id } : top),
    { count: 0, id: null },
  );
