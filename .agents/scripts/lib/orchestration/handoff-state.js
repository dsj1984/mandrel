/**
 * handoff-state.js — where `story-handoff.js` keeps its per-Story state, and
 * what close reads of it: whether the handoff ended `ready` for the content on
 * the branch, the credited run's figures, and the merge close itself last left
 * to CI. Kept apart from the handoff so its readers need not load its graph.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { orchestrationLogDir } from '../config/temp-paths.js';
import { writeFileAtomic } from '../util/atomic-write.js';
import { contentDigests } from '../validation-evidence.js';

/** A record of any other version is read as empty: nothing in it was checked. */
const STATE_VERSION = 2;

export function handoffStatePath(logDir, storyId) {
  return path.join(logDir, `story-handoff-${storyId}.json`);
}

const statePathFor = (storyId, config) =>
  handoffStatePath(orchestrationLogDir(config), storyId);

/**
 * The whole record, `{}` when absent, corrupt or another version's.
 *
 * @param {{ onCorrupt?: (err: Error) => void }} [opts]
 * @returns {{ checked?: CheckedIdentity, state?: object, envelope?: object, closeDeferral?: object }}
 */
export function readHandoffRecord(file, { onCorrupt = () => {} } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  try {
    const record = JSON.parse(raw);
    return record?.version === STATE_VERSION ? record : {};
  } catch (err) {
    onCorrupt(err);
    return {};
  }
}

export function writeHandoffRecord(file, record) {
  const text = JSON.stringify({ version: STATE_VERSION, ...record }, null, 2);
  writeFileAtomic(file, `${text}\n`);
}

const settingsHash = (value) =>
  createHash('sha256')
    .update(JSON.stringify(value ?? null))
    .digest('hex');

/** The settings every Mandrel check reads for itself, beside its command. */
export const qualitySettings = (config) =>
  settingsHash(config?.delivery?.quality);

/**
 * What a `ready` handoff vouches for: this content, scored against this base
 * branch, with these commands and gate settings. The last covers
 * `.agentrc.local.json`, which no tree holds.
 *
 * @typedef {{ tree: string, baseBranch: string, settings: string }} CheckedIdentity
 *
 * @param {{ cwd: string, ref?: string, baseBranch: string, config: object, git: Function }} at
 * @returns {CheckedIdentity|null} `null` when the content cannot be read.
 */
export function checkedIdentity({ cwd, ref, baseBranch, config, git }) {
  const digests = contentDigests(cwd, git, ref);
  if (!digests) return null;
  const settings = settingsHash({
    commands: config?.project?.commands,
    quality: config?.delivery?.quality,
    handoff: config?.delivery?.handoff,
  });
  return { tree: digests.tree, baseBranch, settings };
}

const sameIdentity = (a, b) =>
  Boolean(a && b) &&
  a.tree === b.tree &&
  a.baseBranch === b.baseBranch &&
  a.settings === b.settings;

/**
 * `null` unless the last handoff ended `ready` for `identity`.
 * `coverageReason` is why it left coverage to CI, `null` when it measured it.
 *
 * @param {CheckedIdentity|null} identity
 * @returns {{ gates: Record<string, string>, coverageReason: string|null }|null}
 */
export function readReadyHandoff(storyId, config, identity) {
  const { envelope, checked } = readHandoffRecord(
    statePathFor(storyId, config),
  );
  if (envelope?.status !== 'ready' || !sameIdentity(checked, identity)) {
    return null;
  }
  return {
    gates: envelope.gates ?? {},
    coverageReason: envelope.coverage?.reason ?? null,
  };
}

/**
 * The merge close left to CI, when its content is `identity`'s. The next
 * handoff rewrites the file without it: that handoff's own verdict decides.
 *
 * @param {CheckedIdentity|null} identity
 * @returns {{ gates: Record<string, string>, ciChecks: string[], coverageReason: string|null }|null}
 */
export function readCloseDeferral(storyId, config, identity) {
  const { closeDeferral } = readHandoffRecord(statePathFor(storyId, config));
  return sameIdentity(closeDeferral?.checked, identity) ? closeDeferral : null;
}

/**
 * @param {CheckedIdentity} checked
 * @param {{ gates: Record<string, string>, ciChecks: string[], coverageReason: string|null }} deferral
 */
export function recordCloseDeferral(storyId, config, checked, deferral) {
  const file = statePathFor(storyId, config);
  const closeDeferral = { checked, ...deferral };
  writeHandoffRecord(file, { ...readHandoffRecord(file), closeDeferral });
}

/**
 * The credited run's figures; `null` unless that run spawned a suite.
 *
 * @returns {{ lockWait: object|null, suiteTimings: object, spawns: object[] }|null}
 */
export function readCreditTimings(storyId, config) {
  const { state, envelope } = readHandoffRecord(statePathFor(storyId, config));
  const credit = state?.results?.[envelope?.depositor];
  return credit?.suiteTimings ? credit : null;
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
