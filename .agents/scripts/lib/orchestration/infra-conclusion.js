/**
 * infra-conclusion.js — a check that settled on infrastructure (the runner,
 * not the change, ended it), read off a head-anchored rollup for the merge
 * wait's fail-fast.
 */

import { isRunInFlight, readRunName } from './merge-poll.js';

const INFRA_CONCLUSIONS = new Set([
  'TIMED_OUT',
  'STARTUP_FAILURE',
  'CANCELLED',
]);

/**
 * Per name, no run in flight and the latest run (by `completedAt`) concluded
 * in {@link INFRA_CONCLUSIONS}; a superseding or re-queued run masks it.
 *
 * @param {Array<object>} statusCheckRollup
 * @param {(name: string|null) => boolean} counts Which run names are in scope.
 * @returns {string|null} The conclusion, or `null` when none settled so.
 */
export function deriveSettledInfraConclusion(statusCheckRollup, counts) {
  const byName = new Map();
  for (const check of statusCheckRollup) {
    const name = readRunName(check);
    if (!counts(name)) continue;
    // An unnamed run cannot be matched to a re-run, so it stands alone.
    const key = name ?? Symbol('unnamed');
    byName.set(key, [...(byName.get(key) ?? []), check]);
  }
  for (const runs of byName.values()) {
    if (runs.some(isRunInFlight)) continue;
    const latest = runs.reduce((a, b) =>
      String(b?.completedAt ?? '') >= String(a?.completedAt ?? '') ? b : a,
    );
    const conclusion = String(latest?.conclusion ?? '').toUpperCase();
    if (INFRA_CONCLUSIONS.has(conclusion)) return conclusion;
  }
  return null;
}
