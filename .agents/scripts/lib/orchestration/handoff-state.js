/**
 * handoff-state.js — where `story-handoff.js` keeps its per-Story state, and
 * what close reads of it: the credited run's figures, whether the handoff
 * ended `ready` at a commit, and the merge close itself last left to CI. Kept
 * apart from the handoff so close need not load its graph.
 */

import fs from 'node:fs';
import path from 'node:path';

import { orchestrationLogDir } from '../config/temp-paths.js';
import { writeFileAtomic } from '../util/atomic-write.js';

export function handoffStatePath(logDir, storyId) {
  return path.join(logDir, `story-handoff-${storyId}.json`);
}

const statePathFor = (storyId, config) =>
  handoffStatePath(orchestrationLogDir(config), storyId);

/** The whole record, `{}` when absent or corrupt. */
function readRecord(storyId, config, fsImpl = fs) {
  try {
    const text = fsImpl.readFileSync(statePathFor(storyId, config), 'utf8');
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

/**
 * `null` unless the last handoff ended `ready` at `head`. `coverageReason` is
 * why it left coverage to CI, `null` when it measured it.
 *
 * @returns {{ coverageReason: string|null }|null}
 */
export function readReadyHandoff(storyId, config, head) {
  const { envelope } = readRecord(storyId, config);
  if (!head || envelope?.status !== 'ready' || envelope.headSha !== head) {
    return null;
  }
  return { coverageReason: envelope.coverage?.reason ?? null };
}

/**
 * The merge close left to CI, when it is `head`. The next handoff rewrites the
 * file without it: that handoff's own verdict then decides.
 *
 * @returns {{ head: string, ciChecks: string[], coverageReason: string|null }|null}
 */
export function readCloseDeferral(storyId, config, head) {
  const { closeDeferral } = readRecord(storyId, config);
  return head && closeDeferral?.head === head ? closeDeferral : null;
}

/** @param {{ head: string, ciChecks: string[], coverageReason: string|null }} closeDeferral */
export function recordCloseDeferral(storyId, config, closeDeferral) {
  const record = { ...readRecord(storyId, config), closeDeferral };
  writeFileAtomic(
    statePathFor(storyId, config),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

/**
 * `null` unless the state's `creditTimings` is keyed to its current
 * `creditHead` and that run spawned a suite.
 *
 * @param {{ fsImpl?: typeof fs }} [opts]
 * @returns {{ head: string, lockWait: object|null, suiteTimings: object, spawns: object[] }|null}
 */
export function readCreditTimings(storyId, config, { fsImpl = fs } = {}) {
  const { state } = readRecord(storyId, config, fsImpl);
  const credit = state?.creditTimings;
  if (!credit?.suiteTimings || credit.head !== state.creditHead) return null;
  return credit;
}

/**
 * Settle a preflight `crap-floor` finding against the state: the first report
 * at a HEAD stands and is recorded; a re-run at that same HEAD accepts it, so
 * the credited run and the post-capture gate judge the rise. Another HEAD
 * judges the floor again.
 *
 * @param {{ crapFloorHead?: string }} state
 * @returns {boolean} `true` when the finding is accepted at `head`.
 */
export function acknowledgeCrapFloor(state, head) {
  if (state.crapFloorHead === head) return true;
  state.crapFloorHead = head;
  return false;
}
