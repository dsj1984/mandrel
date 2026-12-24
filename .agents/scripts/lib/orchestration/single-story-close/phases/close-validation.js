/**
 * phases/close-validation.js — the close-validation gate chain for a Story.
 *
 * Gate output goes to an artifact sink (inline output once overflowed the
 * host's tool-result ceiling): a pass reports one digest line, a failure
 * replays its tail inline. Full-suite lock-wait lines are also teed to
 * `progress()` so a long wait doesn't read as a hang, and an expired wait
 * defers to `pending` rather than failing.
 * `lockWait` / `suiteTimings` come from the lock-event channel, never output.
 * After a base merge the whole chain either runs or is left to the base
 * branch's required checks (`base-sync-revalidation.js`).
 */

import {
  createLockEventChannel as defaultCreateLockEventChannel,
  sourcedTimings,
  summarizeLockEvents,
} from '../../../close-lock-events.js';
import {
  decideRevalidation as defaultDecideRevalidation,
  isDeferredToCi,
} from '../../../close-validation/base-sync-revalidation.js';
import {
  BASELINES_GATE_NAMES,
  buildDefaultGates as defaultBuildDefaultGates,
} from '../../../close-validation/gates.js';
import { runCloseValidation as defaultRunCloseValidation } from '../../../close-validation/runner.js';
import {
  COVERAGE_DEFERRED_REASONS,
  SUITE_GATE_NAMES,
  suiteGateDeferral,
} from '../../../coverage-deferral.js';
import { LOCK_WAIT_EXPIRED_EXIT_CODE } from '../../../full-suite-lock.js';
import { createGateLogSink as defaultCreateGateLogSink } from '../gate-log.js';

/**
 * The gates, over the branch as the handoff left it (throws on first failure).
 *
 * Returns `pending` (with `gates: null`) when a lock wait expired; any other
 * failure throws with `err.closeGate` naming the gate. `revalidation` is
 * non-null after a base merge, and at a commit an earlier close left to CI.
 *
 * @param {{
 *   cwd: string,
 *   worktreePath: string|null,
 *   config: object,
 *   baseBranch: string,
 *   storyId: number,
 *   baseSync?: { changedPaths: string[], creditedCommit: string|null, baselineRef?: string, kind?: string, resolvedBaselineFiles?: string[] }|null,
 *   gh?: object,
 *   gitSpawn?: Function,
 *   onRevalidation?: (record: object) => void,
 *   progress: (tag: string, msg: string) => void,
 *   runCloseValidation?: typeof defaultRunCloseValidation,
 *   buildDefaultGates?: typeof defaultBuildDefaultGates,
 *   decideRevalidation?: typeof defaultDecideRevalidation,
 *   createGateLogSink?: typeof defaultCreateGateLogSink,
 *   createLockEventChannel?: typeof defaultCreateLockEventChannel,
 * }} args
 * @returns {Promise<{
 *   gates: Record<string, 'passed'|'skipped'|'deferred'>|null,
 *   lockWait: { waitedSeconds: number, expired: boolean, holder?: object }|null,
 *   suiteTimings: { lockWaitMs: number, hostWaitMs: number|null, testRunMs: number, source: 'close', spawns: object[] }|null,
 *   pending: boolean,
 *   coverageDeferred?: string|null,
 *   revalidation?: object|null,
 * }>} `onRevalidation` gets the `revalidation` record before any gate runs, so
 *   a close that then fails still reports it.
 */
export async function runCloseValidationPhase({
  cwd,
  worktreePath,
  config,
  baseBranch,
  storyId,
  baseSync = null,
  gh,
  gitSpawn,
  onRevalidation = () => {},
  progress,
  runCloseValidation = defaultRunCloseValidation,
  buildDefaultGates = defaultBuildDefaultGates,
  decideRevalidation = defaultDecideRevalidation,
  createGateLogSink = defaultCreateGateLogSink,
  createLockEventChannel = defaultCreateLockEventChannel,
}) {
  // One sink for both `log` seams so nothing routes around the artifact.
  const gateLog = createGateLogSink({ storyId, config });
  const gateOpts = {
    config,
    baseBranch,
    cwd: worktreePath || cwd,
    log: gateLog.log,
    storyId,
    evidenceCwd: cwd,
    baselineRef: baseSync?.baselineRef,
  };
  const gateList = buildDefaultGates(gateOpts);
  const merged = await settleBaseMerge(gateList, {
    decideRevalidation,
    where: {
      baseSync,
      storyId,
      config,
      baseBranch,
      cwd: gateOpts.cwd,
      gh,
      gitSpawn,
    },
    onRevalidation,
    progress,
  });
  if (merged.leftToCi) {
    await gateLog.flush();
    return merged.leftToCi;
  }
  progress(
    'VALIDATE',
    `Running close-validation gates against baseline ${baseBranch}${worktreePath ? ` in ${worktreePath}` : ''}...`,
  );
  const lockEvents = createLockEventChannel();
  reportGateLabels(gateList, progress);
  const { validation, lockWait, ...timings } = await runGateChain({
    runCloseValidation,
    gateLog,
    lockEvents,
    progress,
    validationArgs: {
      cwd,
      worktreePath,
      gates: gateList,
      storyId,
      // Anchors the evidence cache on the Story id, so a re-close at an
      // unchanged HEAD skips already-passed gates.
      standalone: true,
      config,
    },
  });
  if (!validation.ok) {
    return settleFailedValidation({ validation, lockWait, gateLog, progress });
  }
  progress('VALIDATE', `✅ All gates passed. ${gateLog.digest()}`);
  return {
    gates: gateOutcomes(gateList, validation),
    lockWait,
    suiteTimings: sourcedTimings(timings, 'close'),
    pending: false,
    coverageDeferred: coverageDeferralReason(validation),
    revalidation: merged.revalidation,
  };
}

/** Registered and not decided-skipped when the list was built. */
const isLive = (gate) => !gate.skip;

/** The terminal's `revalidation` field; `null` when the merge rule had no say. */
function revalidationRecord(decision, gateList) {
  if (!decision.applied) return null;
  const deferredGates = isDeferredToCi(decision)
    ? gateList.filter(isLive).map((gate) => gate.name)
    : [];
  return { ...decision, deferredGates };
}

const DEFERRAL_REASONS = Object.freeze({
  'conflict-free-merge': 'the base merged without a conflict',
  'already-deferred': 'an earlier close already left this commit to CI',
});

function describeDeferral({ reason, deferredGates, ciChecks }) {
  return `⏭  No gate runs here: ${DEFERRAL_REASONS[reason]}. Left to the required checks (${ciChecks.join(', ')}): ${deferredGates.join(', ')}.`;
}

function describeEveryGate({ reason, detail }) {
  return `The base was merged and every gate runs again (${reason}${detail ? `: ${detail}` : ''}).`;
}

/**
 * What the base merge means for this chain, reported as soon as it is known.
 *
 * @returns {Promise<{ revalidation: object|null, leftToCi?: object }>}
 *   `leftToCi` is the phase's whole result when no gate may start.
 */
async function settleBaseMerge(gateList, run) {
  const { coverageReason, ...decision } =
    (await run.decideRevalidation(run.where)) ?? {};
  const revalidation = revalidationRecord(decision, gateList);
  if (!revalidation) return { revalidation };
  run.onRevalidation(revalidation);
  if (!isDeferredToCi(revalidation)) {
    run.progress('VALIDATE', describeEveryGate(revalidation));
    return { revalidation };
  }
  run.progress('VALIDATE', describeDeferral(revalidation));
  const result = leftToCi({ gateList, revalidation, coverageReason });
  return { revalidation, leftToCi: result };
}

/** The result of a chain nothing of which was started. */
function leftToCi({ gateList, revalidation, coverageReason }) {
  const outcome = (gate) => (isLive(gate) ? 'deferred' : 'skipped');
  const suiteDeferred = revalidation.deferredGates.some((name) =>
    SUITE_GATE_NAMES.has(name),
  );
  const ownReason = suiteDeferred ? COVERAGE_DEFERRED_REASONS.baseSyncCi : null;
  return {
    gates: Object.fromEntries(gateList.map((g) => [g.name, outcome(g)])),
    lockWait: null,
    suiteTimings: null,
    pending: false,
    coverageDeferred: coverageReason ?? ownReason,
    revalidation,
  };
}

function coverageDeferralReason(validation) {
  return suiteGateDeferral(validation.deferred)?.reason ?? null;
}

function reportGateLabels(gateList, progress) {
  for (const gate of gateList) {
    if (gate.label) progress('VALIDATE', gate.label);
  }
}

async function runGateChain({
  runCloseValidation,
  gateLog,
  lockEvents,
  progress,
  validationArgs,
}) {
  let validation;
  let events;
  try {
    validation = await runCloseValidation({
      ...validationArgs,
      log: teeLockLines({ sink: gateLog.log, progress }),
      lockEvents,
    });
  } finally {
    // The sink is async-buffered; settle it before anything reads it, on
    // the throw path too.
    await gateLog.flush();
    events = lockEvents.read();
    lockEvents.dispose();
  }
  return { validation, ...summarizeLockEvents(events) };
}

/**
 * @param {{
 *   validation: { failed: Array<{ gate: { name: string, hint?: string }, status: number, cwd?: string }> },
 *   lockWait: { waitedSeconds: number, expired: boolean }|null,
 *   gateLog: { replay: () => void },
 *   progress: (tag: string, msg: string) => void,
 * }} args
 * @returns {{ gates: null, lockWait: object, suiteTimings: null, pending: true }}
 */
function tagBaselinesKinds(err, gateName, gateLog) {
  if (!Object.values(BASELINES_GATE_NAMES).includes(gateName)) return;
  const kinds = gateLog.baselinesKinds();
  if (kinds.length > 0) err.closeBaselinesKinds = kinds;
}

function settleFailedValidation({ validation, lockWait, gateLog, progress }) {
  const [first] = validation.failed;
  const { gate, status, cwd: gateCwd } = first;
  if (isDeferredLockWait(first, lockWait)) {
    progress(
      'VALIDATE',
      `⏸ ${gate.name} deferred: the full-suite lock wait expired after ${lockWait.waitedSeconds}s. Nothing was spawned; close will report pending.`,
    );
    return { gates: null, lockWait, suiteTimings: null, pending: true };
  }
  gateLog.replay();
  const err = new Error(
    `[single-story-close] Gate failed: ${gate.name} (exit ${status})${gateCwd ? ` in ${gateCwd}` : ''}.` +
      (gate.hint ? ` ${gate.hint}` : ''),
  );
  err.closeGate = gate.name;
  tagBaselinesKinds(err, gate.name, gateLog);
  throw err;
}

/**
 * Display only: no figure is read back from these lines.
 *
 * @param {{ sink: (m: string) => void, progress: (tag: string, msg: string) => void }} args
 * @returns {(line: string) => void}
 */
function teeLockLines({ sink, progress }) {
  return (line) => {
    sink(line);
    if (String(line).includes('[full-suite-lock]')) progress('LOCK', line);
  };
}

/**
 * Needs both the exit code and a recorded expiry — either alone is ambiguous.
 *
 * @param {{ status: number }|undefined} failure
 * @param {{ expired: boolean }|null} lockWait
 */
function isDeferredLockWait(failure, lockWait) {
  return (
    failure?.status === LOCK_WAIT_EXPIRED_EXIT_CODE &&
    lockWait?.expired === true
  );
}

/**
 * A gate that did not run this invocation reports `skipped`, never `passed`.
 *
 * @param {Array<{ name: string }>} gateList
 * @param {{ skipped?: Array<{ gate: { name: string } }> }} validation
 * @returns {Record<string, 'passed'|'skipped'>}
 */
function gateOutcomes(gateList, validation) {
  const outcomes = {};
  for (const gate of gateList) outcomes[gate.name] = 'passed';
  for (const { gate } of validation.skipped ?? [])
    outcomes[gate.name] = 'skipped';
  for (const { gate } of validation.deferred ?? [])
    outcomes[gate.name] = 'deferred';
  return outcomes;
}
