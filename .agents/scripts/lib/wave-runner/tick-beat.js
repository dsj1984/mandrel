/**
 * One stories-wave-tick beat: flag mode takes the graph from the caller,
 * probe mode from live state; both select the ready set through
 * `planReadySet`.
 */

import { readFileSync } from 'node:fs';
import { detectCycle } from '../Graph.js';
import { Logger } from '../Logger.js';
import { AGENT_LABELS } from '../label-constants.js';
import { parseIds } from '../orchestration/resolve-stories.js';
import { buildStoryAdjacency } from '../story-adjacency.js';
import { createProbeContext, probeLiveState } from './live-probe.js';
import { GUARD_MODES, planReadySet, WITHHOLD_SCOPES } from './ready-set.js';
import {
  parseConcurrencyOverride,
  parseDag,
  parseDoneIds,
  parseIdCsv,
  parseInFlight,
  resolveCapPrecedence,
  resolveFootprintGuardSettings,
} from './tick-inputs.js';
import {
  blockedReasonFor,
  buildFootprintGuardReport,
  buildReservationReport,
  crossRunFields,
  crossRunWarnings,
  foreignHeldReasonFor,
} from './tick-reports.js';

/** Wedged run: a well-formed DAG whose gates cannot be satisfied from `--done`. */
export const WEDGED_EXIT_CODE = 3;

/**
 * A Story carries `agent::blocked` and nothing else can move: no id is
 * ready, in flight or awaiting confirm. Probe mode only: flag-mode nodes
 * carry no labels.
 */
export const BLOCKED_EXIT_CODE = 4;

/**
 * @param {string} message
 * @param {number|null} [concurrencyCap]
 * @param {number} [inFlightValue]
 * @returns {{ envelope: object, exitCode: 1 }}
 */
export function inputErrorResult(
  message,
  concurrencyCap = null,
  inFlightValue = 0,
) {
  return {
    envelope: {
      kind: 'stories-ready-set',
      ready: [],
      totalStories: 0,
      concurrencyCap,
      capPrecedence: null,
      inFlight: inFlightValue,
      cycleError: null,
      wedged: null,
      inFlightReservation: null,
      footprintGuard: null,
      inputError: message,
    },
    exitCode: 1,
  };
}

/**
 * Build the per-beat envelope. A cyclic DAG is rejected up front (exit 2)
 * because the core would silently never schedule it.
 *
 * @param {Array<{id: number, dependsOn: number[]}>} nodes
 * @param {object} args
 * @param {number} args.concurrencyCap
 * @param {object|null} [args.capPrecedence]
 * @param {Set<number>} [args.doneIds]
 * @param {number} [args.inFlight]
 * @param {object[]|null} [args.inFlightRecords] `null` (flag mode) means
 *   reservation is unavailable, not empty.
 * @param {number[]} [args.foreignHeldIds] Ids held by a foreign lease.
 * @returns {{
 *   envelope: {
 *     kind: 'stories-ready-set',
 *     ready: number[],
 *     totalStories: number,
 *     concurrencyCap: number,
 *     inFlight: number,
 *     cycleError: string|null
 *   },
 *   exitCode: number
 * }}
 */
export function buildReadySetEnvelope(
  nodes,
  {
    concurrencyCap,
    capPrecedence = null,
    doneIds = new Set(),
    inFlight = 0,
    inFlightRecords = null,
    foreignHeldIds = [],
    footprintGuard = GUARD_MODES.ENFORCE,
    tempRoot,
  },
) {
  const totalStories = nodes.length;

  const base = {
    kind: 'stories-ready-set',
    ready: [],
    totalStories,
    concurrencyCap,
    // The reports below are never omitted: an absent report reads like an
    // empty one.
    capPrecedence,
    inFlight,
    cycleError: null,
    wedged: null,
    inFlightReservation: buildReservationReport(inFlightRecords, []),
    footprintGuard: buildFootprintGuardReport([], footprintGuard),
  };

  if (totalStories === 0) {
    return { envelope: base, exitCode: 0 };
  }

  // dropForeign:false: a dependency outside the supplied set is honored.
  const adjacency = buildStoryAdjacency(nodes, { dropForeign: false });
  const cycle = detectCycle(adjacency);
  if (cycle) {
    return {
      envelope: {
        ...base,
        cycleError: `Dependency cycle detected: ${cycle.join(' → ')}. Fix the depends_on declarations before running /mandrel-deliver.`,
      },
      exitCode: 2,
    };
  }

  const { exitCode, ...planned } = planBeat(nodes, {
    concurrencyCap,
    doneIds,
    inFlight,
    inFlightRecords,
    foreignHeldIds,
    footprintGuard,
    tempRoot,
  });
  return { envelope: { ...base, ...planned }, exitCode };
}

/**
 * Select the beat's ready set from an acyclic graph and report what the
 * footprint guard and reservation withheld.
 *
 * @param {Array<object>} nodes
 * @param {object} opts The resolved `buildReadySetEnvelope` options.
 * @returns {{ ready: number[], wedged: object|null, inFlightReservation: object,
 *   footprintGuard: object, exitCode: number }}
 */
function planBeat(
  nodes,
  {
    concurrencyCap,
    doneIds,
    inFlight,
    inFlightRecords,
    foreignHeldIds,
    footprintGuard,
    tempRoot,
  },
) {
  const { selected, footprintWithholds, guardMode } = planReadySet({
    stories: toPlannerRecords(nodes, doneIds),
    doneIds,
    inFlight,
    globalCap: concurrencyCap,
    inFlightRecords: inFlightRecords ?? [],
    footprintGuard,
    tempRoot,
  });
  const ready = selected.map((rec) => rec.id);
  const wedged = detectWedge({ nodes, doneIds, ready, inFlight });
  return {
    ready,
    wedged,
    inFlightReservation: buildReservationReport(
      inFlightRecords,
      footprintWithholds.filter(
        (w) => w.scope === WITHHOLD_SCOPES.IN_FLIGHT && w.enforced,
      ),
      foreignHeldIds,
    ),
    footprintGuard: buildFootprintGuardReport(footprintWithholds, guardMode),
    exitCode: wedged ? WEDGED_EXIT_CODE : 0,
  };
}

/**
 * Done nodes are tagged agent::done so the core both excludes them and counts
 * them as satisfied dependencies. Probe-mode live labels are kept so an
 * in-flight Story is never re-dispatched onto a second branch.
 *
 * @param {Array<object>} nodes
 * @param {Set<number>} doneIds
 * @returns {Array<object>}
 */
function toPlannerRecords(nodes, doneIds) {
  return nodes.map((node) => {
    const rec = {
      id: node.id,
      dependsOn: node.dependsOn,
      labels: doneIds.has(node.id) ? [AGENT_LABELS.DONE] : (node.labels ?? []),
    };
    if (node.files !== undefined) rec.files = node.files;
    if (typeof node.body === 'string') rec.body = node.body;
    return rec;
  });
}

/**
 * Identify a run that cannot progress: nothing dispatchable, nothing in
 * flight, work remaining.
 *
 * @param {{ nodes: object[], doneIds: Set<number>, ready: number[], inFlight: number }} args
 * @returns {{ reason: string, stories: Array<{ id: number, unmetBlockers: number[] }> }|null}
 */
export function detectWedge({ nodes, doneIds, ready, inFlight }) {
  if (ready.length > 0 || inFlight > 0) return null;
  const undone = nodes.filter((n) => !doneIds.has(n.id));
  if (undone.length === 0) return null;

  const stories = undone
    .map((n) => ({
      id: n.id,
      unmetBlockers: (n.dependsOn ?? []).filter((dep) => !doneIds.has(dep)),
    }))
    .filter((s) => s.unmetBlockers.length > 0);

  // Undone work with no unmet blockers is capacity-limited, not wedged.
  if (stories.length === 0) return null;

  const detail = stories
    .map((s) => `#${s.id} ← ${s.unmetBlockers.map((d) => `#${d}`).join(', ')}`)
    .join('; ');
  return {
    reason:
      `No Story can be dispatched: nothing is in flight and ${stories.length} ` +
      `Story(ies) are waiting on blockers that are not done — ${detail}. ` +
      `A blocker outside the delivered set must land first, or be included in --ids.`,
    stories,
  };
}

/**
 * Flag-mode beat.
 *
 * @param {object} args
 * @param {string} [args.dagJson]
 * @param {string} [args.dagFile]
 * @param {string|number} [args.concurrency]
 * @param {string} [args.done]
 * @param {string|number} [args.inFlight]
 * @param {string} [args.cwd]
 * @param {object} [args.config] Pre-resolved config (test injection).
 * @param {NodeJS.ProcessEnv} [args.env]
 * @returns {{
 *   envelope: {kind: string, ready: number[], totalStories: number, concurrencyCap: number, inFlight: number, cycleError: string|null},
 *   exitCode: number
 * }}
 */
export function runStoriesWaveTick({
  dagJson,
  dagFile,
  concurrency,
  done,
  inFlight,
  cwd,
  config,
  env,
} = {}) {
  const { value: override, error: concurrencyError } =
    parseConcurrencyOverride(concurrency);
  if (concurrencyError) {
    return inputErrorResult(concurrencyError);
  }

  const { value: inFlightValue, error: inFlightError } =
    parseInFlight(inFlight);
  if (inFlightError) {
    return inputErrorResult(inFlightError);
  }

  const { ids: doneIds, error: doneError } = parseDoneIds(done);
  if (doneError) {
    return inputErrorResult(doneError, null, inFlightValue);
  }

  const capPrecedence = resolveCapPrecedence({ cwd, config, override, env });
  const concurrencyCap = capPrecedence.cap;

  const { nodes, error: parseError } = readDag({ dagJson, dagFile });
  if (parseError) {
    return inputErrorResult(parseError, concurrencyCap, inFlightValue);
  }

  return buildReadySetEnvelope(nodes, {
    concurrencyCap,
    capPrecedence,
    doneIds,
    inFlight: inFlightValue,
    ...resolveFootprintGuardSettings({ cwd, config }),
  });
}

/**
 * Read, JSON-parse and validate the flag-mode DAG.
 *
 * @param {{ dagJson?: string, dagFile?: string }} args
 * @returns {{ nodes: Array<object>|null, error: string|null }}
 */
function readDag({ dagJson, dagFile }) {
  let rawJson = dagJson;
  if (dagFile) {
    try {
      rawJson = readFileSync(dagFile, 'utf8');
    } catch (err) {
      return {
        nodes: null,
        error: `Could not read DAG file "${dagFile}": ${err.message}`,
      };
    }
  } else if (!dagJson) {
    return {
      nodes: null,
      error: 'Either --dag <json> or --dag-file <path> is required',
    };
  }
  try {
    return parseDag(JSON.parse(rawJson));
  } catch (err) {
    return { nodes: null, error: `Invalid JSON: ${err.message}` };
  }
}

/**
 * Probe-mode beat: graph and progress from live state. Adds `done`,
 * `epilogueDue` (every listed Story done — the run-end signal), `blocked`
 * (relayed; it ends the loop only under exit 4) and `stalledDispatch`
 * (`--dispatched` ids still
 * `agent::ready`, which only the caller can tell from a dead spawn).
 *
 * @param {object} args
 * @param {string} args.stories
 * @param {string|number} [args.concurrency]
 * @param {string} [args.dispatched]
 * @param {string} [args.cwd]
 * @param {object} [args.config]
 * @param {NodeJS.ProcessEnv} [args.env]
 * @param {Function} [args.probe]   Test seam.
 * @param {Function} [args.context] Test seam.
 * @param {Function} [args.warn]  Test seam.
 * @returns {Promise<{ envelope: object, exitCode: number, records: object[] }>}
 *   `records` are the probed nodes, kept off stdout.
 */
export async function runProbedStoriesWaveTick({
  stories,
  concurrency,
  dispatched,
  cwd,
  config,
  env,
  probe = probeLiveState,
  context = createProbeContext,
  warn = Logger.warn,
} = {}) {
  const { value: override, error: concurrencyError } =
    parseConcurrencyOverride(concurrency);
  if (concurrencyError) {
    return inputErrorResult(concurrencyError);
  }

  let ids;
  try {
    ids = parseIds(stories, '--stories');
  } catch (err) {
    return inputErrorResult(err.message);
  }

  const { ids: dispatchedIds, error: dispatchedError } = parseIdCsv(
    dispatched,
    '--dispatched',
  );
  if (dispatchedError) {
    return inputErrorResult(dispatchedError);
  }

  const capPrecedence = resolveCapPrecedence({ cwd, config, override, env });
  const concurrencyCap = capPrecedence.cap;

  let probed;
  try {
    const { provider, owner, repo, self } = context();
    probed = await probe({
      ids,
      provider,
      owner,
      repo,
      self,
      dispatched: [...dispatchedIds],
      warn: (m) => Logger.warn(m),
    });
  } catch (err) {
    // Never degrade into "nothing is ready": that reads as a healthy wait.
    return inputErrorResult(
      `Could not probe live state: ${err?.message ?? err}`,
      concurrencyCap,
    );
  }

  return probedBeatResult(probed, {
    concurrencyCap,
    capPrecedence,
    cwd,
    config,
    warn,
  });
}

/**
 * Plan the beat from probed live state and add the probe-only fields.
 *
 * @param {object} probed The `probeLiveState` result.
 * @param {{ concurrencyCap: number, capPrecedence: object, cwd?: string,
 *   config?: object, warn: Function }} ctx
 * @returns {{ envelope: object, exitCode: number, records: object[] }}
 */
function probedBeatResult(
  probed,
  { concurrencyCap, capPrecedence, cwd, config, warn },
) {
  const {
    nodes,
    doneIds,
    inFlight,
    blockedIds = [],
    confirmIds = [],
    stalledDispatch = [],
    foreignHeld = [],
    inFlightRecords = [],
  } = probed;
  const crossRun = crossRunFields(probed);
  for (const line of crossRunWarnings(crossRun.crossRunOverlaps)) warn(line);
  const { envelope, exitCode } = buildReadySetEnvelope(nodes, {
    concurrencyCap,
    capPrecedence,
    doneIds,
    inFlight,
    inFlightRecords,
    foreignHeldIds: foreignHeld.map((h) => h.id),
    ...resolveFootprintGuardSettings({ cwd, config }),
  });

  const done = [...doneIds].sort((a, b) => a - b);
  const epilogueDue = isRunDone(nodes, doneIds, blockedIds);
  const stuck = cannotMove(envelope, inFlight, confirmIds);
  return {
    envelope: {
      ...envelope,
      done,
      epilogueDue,
      blocked: blockedIds,
      blockedReason: blockedReasonFor(blockedIds),
      confirm: confirmIds,
      stalledDispatch,
      foreignHeld,
      foreignHeldReason: foreignHeldReasonFor(foreignHeld),
      ...crossRun,
    },
    records: nodes,
    // A block pauses the run only once nothing else can move; until then
    // the beat exits 0 and siblings keep going. Blocked outranks a wedge
    // (its blockers are moot while a human owes a decision) but not a cycle,
    // which invalidates the run's state.
    exitCode: blockedExitCode(blockedIds, envelope, exitCode, stuck),
  };
}

/**
 * @param {number[]} blockedIds
 * @param {{ cycleError: string|null }} envelope
 * @param {number} exitCode The unblocked beat's exit code.
 * @param {boolean} stuck Nothing is ready, in flight or awaiting confirm.
 * @returns {number}
 */
function blockedExitCode(blockedIds, envelope, exitCode, stuck) {
  if (blockedIds.length === 0 || envelope.cycleError) return exitCode;
  return stuck ? BLOCKED_EXIT_CODE : 0;
}

/**
 * Every listed Story done; a blocked one never counts as done.
 * @param {Array<{id: number}>} nodes
 * @param {Set<number>} doneIds
 * @param {number[]} blockedIds
 * @returns {boolean}
 */
function isRunDone(nodes, doneIds, blockedIds) {
  if (nodes.length === 0 || blockedIds.length > 0) return false;
  return nodes.every((node) => doneIds.has(node.id));
}

/**
 * @param {{ ready: number[] }} envelope
 * @param {number} inFlight
 * @param {number[]} confirmIds
 * @returns {boolean} Nothing is ready, in flight or awaiting confirm.
 */
function cannotMove(envelope, inFlight, confirmIds) {
  return (
    envelope.ready.length === 0 && inFlight === 0 && confirmIds.length === 0
  );
}
