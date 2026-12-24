/**
 * phases/branch-check.js — the `close-validation` phase: is this branch
 * checked? A `ready` handoff over the content now on it says so, and no gate
 * starts here. A clean base merge on top of one is left to the base's required
 * checks. For anything else close runs that same handoff, in process and in
 * the Story worktree, and ends the way it ended.
 */

import fs from 'node:fs';
import { computeStoryReviewDeposit } from '../../../../story-review-compute.js';
import { sourcedTimings } from '../../../close-lock-events.js';
import {
  decideRevalidation,
  isDeferredToCi,
} from '../../../close-validation/base-sync-revalidation.js';
import { BASELINES_GATE_NAMES } from '../../../close-validation/gates.js';
import {
  COVERAGE_DEFERRED_REASONS,
  SUITE_GATE_NAMES,
} from '../../../coverage-deferral.js';
import { parseGateFailLine } from '../../check-baselines/phases/report.js';
import {
  checkedIdentity,
  readCreditTimings,
  readReadyHandoff,
} from '../../handoff-state.js';
import { NEXT_COMMANDS } from '../../story-deliver-terminal.js';

/**
 * @typedef {{ gates: Record<string, string>|null, lockWait: object|null,
 *   suiteTimings: object|null, pending: boolean, coverageDeferred: string|null,
 *   revalidation?: object }} BranchCheck
 *   `gates: null` with `pending` when a full-suite lock wait expired.
 */

/**
 * @param {{ cwd: string, storyId: number, storyBranch: string, baseBranch: string,
 *   config: object, baseSync: object|null, gh?: object, gitSpawn: Function,
 *   provider: object, runHandoff: Function, reviewOverridden: boolean,
 *   onRevalidation: (record: object) => void,
 *   progress: (tag: string, msg: string) => void }} run
 *   `cwd` is the Story worktree and `config` its own; `onRevalidation` gets the
 *   `revalidation` record before the handoff runs, so a close that then fails
 *   still reports it.
 * @returns {Promise<BranchCheck>} throws, tagged for the terminal, when the
 *   handoff ended neither `ready` nor on a lock wait.
 */
export async function runBranchCheckPhase(run) {
  const { gates, coverageReason, ...decision } =
    (await decideRevalidation(run)) ?? {};
  const revalidation = decision.applied
    ? revalidationRecord(decision, gates)
    : undefined;
  if (revalidation) run.onRevalidation(revalidation);
  if (isDeferredToCi(revalidation)) {
    run.progress('VALIDATE', describeDeferral(revalidation));
    return { ...leftToCi(run, gates, coverageReason), revalidation };
  }
  const ready = readReadyHandoff(run.storyId, run.config, identityOf(run));
  if (ready) return trusted(run, ready);
  return { ...(await handedOff(run, revalidation)), revalidation };
}

const identityOf = ({ cwd, storyBranch, baseBranch, config, gitSpawn }) =>
  checkedIdentity({ cwd, ref: storyBranch, baseBranch, config, git: gitSpawn });

const isLive = ([, outcome]) => outcome !== 'skipped';

/** The terminal's `revalidation` field. */
function revalidationRecord(decision, gates = {}) {
  const live = Object.entries(gates).filter(isLive);
  return { ...decision, deferredGates: live.map(([name]) => name) };
}

const DEFERRAL_REASONS = Object.freeze({
  'conflict-free-merge': 'the base merged without a conflict',
  'already-deferred': 'an earlier close already left this content to CI',
});

function describeDeferral({ reason, deferredGates, ciChecks }) {
  return `⏭  No gate runs here: ${DEFERRAL_REASONS[reason]}. Left to the required checks (${ciChecks.join(', ')}): ${deferredGates.join(', ')}.`;
}

const creditedTimings = ({ storyId, config }) => {
  const credit = readCreditTimings(storyId, config);
  return credit && sourcedTimings(credit, 'credited-run');
};

/** Nothing was started: every live gate is the required checks' to run. */
function leftToCi(run, gates, coverageReason) {
  const outcomes = Object.entries(gates).map((entry) =>
    isLive(entry) ? [entry[0], 'deferred'] : entry,
  );
  const suite = outcomes.some(
    ([name, outcome]) => outcome === 'deferred' && SUITE_GATE_NAMES.has(name),
  );
  return {
    gates: Object.fromEntries(outcomes),
    lockWait: null,
    suiteTimings: creditedTimings(run),
    pending: false,
    coverageDeferred:
      coverageReason ?? (suite ? COVERAGE_DEFERRED_REASONS.baseSyncCi : null),
  };
}

/** @param {{ gates: Record<string, string>, coverageReason: string|null }} ready */
function trusted(run, { gates, coverageReason }) {
  run.progress(
    'VALIDATE',
    `✅ The handoff checked this content (${Object.keys(gates).join(', ')}); no gate runs here.`,
  );
  return {
    gates,
    lockWait: null,
    suiteTimings: creditedTimings(run),
    pending: false,
    coverageDeferred: coverageReason,
  };
}

function describeRun(cwd, revalidation) {
  const why = revalidation
    ? `the base was merged (${[revalidation.reason, revalidation.detail].filter(Boolean).join(': ')})`
    : 'no ready handoff covers this content, base branch and gate settings';
  return `Running the handoff in ${cwd}: ${why}.`;
}

async function handedOff(run, revalidation) {
  const { storyId, cwd, config, baseSync, reviewOverridden, progress } = run;
  progress('VALIDATE', describeRun(cwd, revalidation));
  const { envelope } = await run.runHandoff(
    {
      storyId,
      cwd,
      config,
      baseSync: { baselineRef: baseSync?.baselineRef },
      reviewOverridden,
    },
    {
      computeReview: computeStoryReviewDeposit,
      createProviderFn: () => run.provider,
      progress,
    },
  );
  if (envelope.cause === 'lock-wait-expired') {
    return deferredCheck(envelope, progress);
  }
  if (envelope.status !== 'ready') throw handoffStop(run, envelope);
  progress('VALIDATE', `✅ The handoff is ready at ${envelope.headSha}.`);
  return {
    gates: envelope.gates,
    lockWait: envelope.lockWait,
    suiteTimings: ownTimings(envelope) ?? creditedTimings(run),
    pending: false,
    coverageDeferred: envelope.coverage?.reason ?? null,
  };
}

/** Nothing was spawned, so close ends `pending` and is simply run again. */
function deferredCheck({ lockWait }, progress) {
  progress(
    'VALIDATE',
    '⏸ The full-suite lock wait expired. Nothing was spawned; close will report pending.',
  );
  return {
    gates: null,
    lockWait,
    suiteTimings: null,
    pending: true,
    coverageDeferred: null,
  };
}

/** The suite this close spawned, `null` when a standing credit spared it. */
function ownTimings({ suiteTimings, steps }) {
  if (!suiteTimings) return null;
  const { spawns } = steps.find((s) => s.name === 'credited-run');
  return sourcedTimings({ suiteTimings, spawns }, 'close');
}

/** The handoff's block reasons that have a terminal class of their own. */
const BLOCK_CLASSES = Object.freeze({
  'review-cap': 'review-cap',
  'review-no-verdict': 'review-no-verdict',
  'base-branch-unconfirmed': 'base-sync-refused',
  'merge-driver-unregistered': 'base-sync-refused',
});

/**
 * The error that ends close as the handoff ended. A block it raised has
 * already flipped the label, and keeps the next command it named.
 */
function handoffStop({ storyId, cwd }, envelope) {
  const step = envelope.steps.findLast((s) => s.name === envelope.failedStep);
  const stop = [`the handoff stopped at ${envelope.failedStep}`, step.detail];
  if (envelope.status !== 'blocked') {
    const err = new Error(`[single-story-close] ${stop.join(': ')}`);
    err.closeNextCommand = NEXT_COMMANDS.handoff(storyId, cwd);
    return Object.assign(err, gateTags(step.findings ?? []));
  }
  const reason = [...stop, `(${envelope.reason})`].join(' ');
  const err = new Error(`[single-story-close] ${reason}`);
  err.closeBlock = {
    blockClass: BLOCK_CLASSES[envelope.reason] ?? 'handoff-blocked',
    reason,
  };
  err.closeNextCommand = envelope.nextCommand ?? NEXT_COMMANDS.close(storyId);
  return err;
}

const BASELINES_GATES = new Set(Object.values(BASELINES_GATE_NAMES));

/** The baselines gates that failed, and the kinds their logs report FAIL. */
function gateTags(findings) {
  const failed = findings.filter((f) => BASELINES_GATES.has(f.check));
  const kinds = new Set(failed.flatMap((f) => failedKinds(f.evidencePath)));
  return {
    closeGates: Object.fromEntries(failed.map((f) => [f.check, 'failed'])),
    ...(kinds.size > 0 ? { closeBaselinesKinds: [...kinds] } : {}),
  };
}

function failedKinds(logPath) {
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    return lines.map(parseGateFailLine).filter(Boolean);
  } catch {
    return [];
  }
}
