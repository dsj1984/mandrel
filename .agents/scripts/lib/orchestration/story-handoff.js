/**
 * story-handoff.js — the one place a Story branch is checked, as one
 * deterministic sequence: Story body, light-scope and app checks → base merge
 * → blocking preflight (a fast lane; typecheck, lint and format; the quality
 * preview; the baselined ratchets) → lowered baselines banked → the Story's
 * scoped `verify[]` entries → the one credited suite, which a halted review
 * skips or aborts → baseline seating → post-capture CRAP and baselines
 * scoring → push + remote-ref check → review awaited. The worker runs it, and
 * close runs it in process for a branch no `ready` handoff vouches for. It
 * settles one envelope:
 *
 * - `ready` (exit 0) — hand off.
 * - `fix-required` (exit 2) — the worker can fix it by editing the branch;
 *   labels untouched.
 * - `blocked` (exit 1) — the worker cannot: a rejected push, an unreachable
 *   remote, an unconfirmed base branch, an unregistered baseline merge
 *   driver, a light receipt whose diff outgrew the light path, a CRITICAL at
 *   the review round cap or a suite that lost workers to host memory (exit
 *   77). Flips `agent::blocked` and posts a `friction` comment.
 *
 * Each stage lives in `story-handoff/`; this module is the sequencer that
 * walks the stage table, handing each stage only its own injected seams.
 *
 * Idempotent: a re-run skips every check that already passed over the content
 * now committed (`story-handoff/results.js`), judged by the step's output
 * signal, never its exit code alone. A run on a new commit first takes off the
 * `review-cap` block an earlier run set (`story-handoff/own-block.js`); the
 * handoff writes no other label, never runs close and never opens a PR.
 */

import { pruneStaleCrapRows } from '../baselines/crap-prune.js';
import { isCaptureFresh } from '../baselines/seat-missing.js';
import { createLockEventChannel } from '../close-lock-events.js';
import { applyChangedFileScope } from '../close-validation/commands.js';
import { withSuiteAdmission } from '../full-suite-lock.js';
import { syncBranchFromBase } from '../git/sync-from-base.js';
import {
  emitHandoffRecord,
  handoffCause,
  nextHandoffAttempt,
} from '../observability/handoff-telemetry.js';
import { emitRuntimeFriction } from '../observability/runtime-friction.js';
import { scanTestWeakening } from '../test-weakening.js';
import { defaultSleep } from '../util/sleep.js';
import { coverageEnvelope, gateOutcomes } from './handoff-gates.js';
import {
  checkedIdentity,
  handoffStatePath,
  writeHandoffRecord,
} from './handoff-state.js';
import { requestedLanes } from './preflight-lanes.js';
import { probeHeldReviewDiff } from './review-deposit.js';
import { readReviewHistory } from './review-history.js';
import { stageTitle } from './run-session-title.js';
import { appCheckStop } from './story-handoff/app-check.js';
import {
  stepBankLowerBaselines,
  stepRestoreBanked,
} from './story-handoff/bank-lower-baselines.js';
import { stepBaseMerge } from './story-handoff/base-merge.js';
import { stepCreditedRun } from './story-handoff/credited-run.js';
import { hostResourcesEnvelope } from './story-handoff/host-resources.js';
import { lightScopeStop } from './story-handoff/light-scope.js';
import { clearOwnBlock } from './story-handoff/own-block.js';
import { stepPostCapture } from './story-handoff/post-capture.js';
import { stepPreflight } from './story-handoff/preflight.js';
import { stepPush } from './story-handoff/push.js';
import {
  reviewRoundEnvelope,
  settleWithReview,
  stepReview,
} from './story-handoff/review.js';
import {
  createContext,
  resolveSeededBase,
  sharedDeps,
} from './story-handoff/run-context.js';
import { stepSeat } from './story-handoff/seat.js';
import { stepSeatStatic } from './story-handoff/seat-static.js';
import {
  changedPaths,
  EXIT_CODES,
  fixRequired,
  gitLine,
  HANDOFF_STATUS,
  stageView,
} from './story-handoff/shared.js';
import { stepVerify } from './story-handoff/verify.js';
import { handoffStepName } from './story-progress.js';

const LOCK_POLL_MS = 1_000;

/** @typedef {import('./story-handoff/shared.js').StepResult} StepResult */

/** `step`, unless the review has already halted: then the halt is its result. */
function beforeRun(step) {
  const guarded = (ctx) =>
    ctx.reviewSettled?.stop ? ctx.reviewSettled : step(ctx);
  return Object.defineProperty(guarded, 'name', { value: step.name });
}

/**
 * The run's step order. The base merges first, so every check scores the
 * tree that is pushed. The CRAP prune runs before preflight, so no check reads
 * a row of a method the change removed; rows an earlier round banked and the
 * branch needs again go back there too. Lowered rows are banked while every
 * suite credit is still to come. The `test` command may read `baselines/`, so
 * the seat goes before it; the capture's digests leave them out, and the CRAP
 * and coverage seat needs what the capture measured.
 *
 * @param {{ depositor: 'coverage-capture'|'test' }} ctx
 * @returns {Array<(ctx: object) => Promise<StepResult>>}
 */
function stepOrder({ depositor }) {
  const middle =
    depositor === 'test'
      ? [beforeRun(stepSeat), beforeRun(stepCreditedRun)]
      : [beforeRun(stepCreditedRun), stepSeat];
  return [
    stepBaseMerge,
    stepSeatStatic,
    stepRestoreBanked,
    stepPreflight,
    beforeRun(stepBankLowerBaselines),
    beforeRun(stepVerify),
    ...middle,
    stepPostCapture,
    stepPush,
    stepReview,
  ];
}

/** `--report-all`: the steps that spawn no suite and write nothing. */
const REPORT_ALL_STEPS = Object.freeze([
  stepPreflight,
  stepVerify,
  stepPostCapture,
]);

async function timed(ctx, run) {
  const startedAt = ctx.now();
  const results = await run();
  const durationMs = ctx.now() - startedAt;
  return results.map((r) => ({ ...r, durationMs: r.durationMs ?? durationMs }));
}

/**
 * The review ran concurrently with the credited run: its own wall time is
 * `ctx.reviewMs`, not the time spent awaiting it. `early` marks one started
 * beside preflight.
 */
function envelopeStep(ctx, { stop: _stop, ...rest }) {
  return rest.name === 'review' ? { ...rest, ...reviewTiming(ctx) } : rest;
}

const reviewTiming = ({ reviewMs, reviewEarly }) => ({
  durationMs: reviewMs,
  ...(reviewEarly ? { early: true } : {}),
});

/**
 * Run the steps in order into `steps`; a step may settle several results.
 * A `--report-all` run continues past every finding and always ends
 * `fix-required`: nothing it did makes the branch ready to hand off.
 *
 * @returns {Promise<StepResult|null>} the result that stopped the run.
 */
async function runSteps(ctx, steps, seams) {
  ctx.lanes = requestedLanes(ctx);
  const order = ctx.reportAll ? REPORT_ALL_STEPS : stepOrder(ctx);
  let first = null;
  for (const step of order) {
    ctx.stepName = handoffStepName(step);
    ctx.storyProgress.phase(ctx.stepName);
    const view = stageView(ctx, seams[ctx.stepName] ?? {});
    const results = await timed(ctx, async () => [await step(view)].flat());
    for (const result of results) {
      steps.push(result);
      ctx.progress(result.name, `${result.outcome} — ${result.detail}`);
    }
    const stop = results.find((r) => r.stop);
    if (stop && !ctx.reportAll) return stop;
    first ??= stop ?? null;
  }
  if (!ctx.reportAll || first) return first;
  const none = fixRequired(
    'report-all',
    'no findings in the non-suite steps; nothing was credited, seated or pushed, so run without --report-all to hand off',
    { cause: 'other' },
  );
  steps.push(none);
  return none;
}

function reportAllFindings(steps) {
  return steps
    .filter((s) => s.stop)
    .flatMap(
      (s) =>
        s.findings ?? [
          { check: s.name, detail: s.detail, evidencePath: s.evidencePath },
        ],
    );
}

const PRECHECK = Object.freeze({ cause: 'precheck' });

/**
 * Refusals before any step: the handoff runs on the Story branch with the
 * implementation committed, against the base the Story was seeded from.
 *
 * @returns {StepResult|null}
 */
function branchPrecheck(ctx) {
  const current = gitLine(ctx.git, ctx.cwd, ['branch', '--show-current']);
  if (current !== ctx.branch) {
    return fixRequired(
      'precheck',
      `checked-out branch is ${current || 'unknown'}, not ${ctx.branch} — re-run single-story-init.js (idempotent) and work in its workCwd`,
      PRECHECK,
    );
  }
  if (!ctx.head) {
    return fixRequired('precheck', 'HEAD does not resolve', PRECHECK);
  }
  if (ctx.baseConflict) {
    return fixRequired('precheck', ctx.baseConflict, {
      cause: 'base-branch-changed',
    });
  }
  const dirty = changedPaths(ctx.git, ctx.cwd);
  if (dirty.length > 0) {
    return fixRequired(
      'precheck',
      `uncommitted changes (${dirty.slice(0, 5).join(', ')}) — commit the implementation, then re-run`,
      PRECHECK,
    );
  }
  return null;
}

/**
 * The branch, then the Story body, a light receipt's size and the app check:
 * the refusals that must cost nothing. `--report-all` never hands off, so it
 * asks for neither of the last two, and it leaves an earlier run's block alone.
 */
async function precheck(ctx, { io, emitFriction, appCheck, resolveAppCheck }) {
  const refused = branchPrecheck(ctx);
  if (refused) return refused;
  if (!ctx.reportAll) await clearOwnBlock(ctx, io.createProviderFn);
  ctx.contract = await io.readContract({
    storyId: ctx.storyId,
    provider: () => io.createProviderFn(ctx.config),
  });
  if (!ctx.contract) {
    return fixRequired(
      'precheck',
      `Story #${ctx.storyId}'s body could not be read — nothing ran; re-run once it can`,
      { cause: 'story-body' },
    );
  }
  if (ctx.reportAll) return null;
  return (
    (await lightScopeStop(ctx, { emitFriction })) ??
    appCheckStop(ctx, appCheck, resolveAppCheck)
  );
}

function stageSeams(deps) {
  const gates = {
    scopeGate: deps.scopeGate ?? applyChangedFileScope,
    presentBaselines: deps.presentBaselines,
    getChangedFilesFn: deps.getChangedFilesFn,
  };
  return {
    'base-merge': {
      syncFromBase: deps.syncFromBase ?? syncBranchFromBase,
      probeBaseSync: deps.probeBaseSync,
      retrySleep: deps.retrySleep ?? defaultSleep,
    },
    push: { retrySleep: deps.retrySleep ?? defaultSleep },
    'restore-banked': gates,
    'bank-lower-baselines': gates,
    seat: gates,
    'seat-static': {
      ...gates,
      pruneStaleCrap: deps.pruneStaleCrap ?? pruneStaleCrapRows,
    },
    preflight: {
      ...gates,
      admitSuite: deps.admitSuite ?? withSuiteAdmission,
      scanTestWeakening: deps.scanTestWeakening ?? scanTestWeakening,
    },
    'credited-run': {
      createLockChannel: deps.createLockChannel ?? createLockEventChannel,
      sleep: deps.sleep ?? defaultSleep,
      lockPollMs: deps.lockPollMs ?? LOCK_POLL_MS,
      emitFriction: deps.emitFriction ?? emitRuntimeFriction,
    },
    'post-capture': {
      ...gates,
      isCaptureFresh: deps.isCaptureFreshFn ?? isCaptureFresh,
    },
    review: {
      probeReview: deps.probeReview ?? probeHeldReviewDiff,
      computeReview: deps.computeReview,
      readReviewHistory: deps.readReviewHistoryFn ?? readReviewHistory,
    },
  };
}

/**
 * Precheck, then the stage table; the awaited review outranks a fixable stop.
 *
 * @returns {Promise<{ steps: StepResult[], stop: StepResult|null }>}
 */
async function runHandoff(ctx, seams, inputs) {
  const steps = [];
  let stop;
  ctx.storyProgress.phase('precheck');
  try {
    [stop] = await timed(ctx, async () =>
      [await precheck(ctx, inputs)].filter(Boolean),
    );
    if (stop) steps.push(stop);
    else stop = await runSteps(ctx, steps, seams);
  } catch (err) {
    // A runner fault is re-runnable, so it never flips agent::blocked.
    stop = fixRequired(
      ctx.stepName ?? 'precheck',
      `threw: ${err?.message ?? err}`,
      {
        cause: 'other',
      },
    );
    steps.push(stop);
    ctx.progress(stop.name, `${stop.outcome} — ${stop.detail}`);
  }
  const review = await ctx.reviewPending;
  return { steps, stop: settleWithReview(steps, stop, review) };
}

/** Any new block replaces the claim on the last one. */
async function blockOnStop(ctx, stop, block) {
  const claim = ctx.state.reviewCapBlock;
  ctx.state.reviewCapBlock = undefined;
  try {
    ctx.state.reviewCapBlock = await block({
      storyId: ctx.storyId,
      config: ctx.config,
      reason: stop.reason,
      detail: stop.detail,
      nextCommand: stop.nextCommand,
      head: ctx.head,
      claim,
    });
  } catch (err) {
    ctx.progress('BLOCK', `block failed: ${err?.message ?? err}`);
  }
}

function stopEnvelope(stop) {
  if (!stop) return {};
  return {
    failedStep: stop.name,
    cause: handoffCause(stop.cause),
    evidencePath: stop.evidencePath ?? null,
    ...(stop.reason ? { reason: stop.reason } : {}),
    ...(stop.nextCommand ? { nextCommand: stop.nextCommand } : {}),
    ...(stop.conflictFiles ? { conflictFiles: stop.conflictFiles } : {}),
  };
}

/** What the worker asserted instead of proving: the app check, each waiver. */
const contractEnvelope = ({ appCheck, verifyWaivers }) => ({
  ...(appCheck ? { appCheck } : {}),
  ...(verifyWaivers.length > 0 ? { verifyWaivers } : {}),
});

/** The title of a label this run changed: blocked, or executing again. */
function titleEnvelope(ctx, status) {
  const blocked = status === HANDOFF_STATUS.BLOCKED;
  if (!blocked && !ctx.blockCleared) return {};
  const sessionTitle = stageTitle(ctx.config, blocked ? 'blocked' : 'deliver', {
    ids: [ctx.storyId],
    ticketTitle: ctx.contract?.title,
  });
  return { sessionTitle };
}

async function buildEnvelope(ctx, { steps, stop, status, gates }, io) {
  const credited = steps.find((s) => s.name === 'credited-run');
  return {
    kind: 'story-handoff',
    storyId: ctx.storyId,
    branch: ctx.branch,
    headSha: ctx.head,
    status,
    depositor: ctx.depositor,
    steps: steps.map((step) => envelopeStep(ctx, step)),
    review: ctx.review,
    acceptance: ctx.acceptance ?? null,
    lockWait: credited?.lockWait ?? null,
    suiteTimings: credited?.suiteTimings ?? null,
    reviewMs: ctx.reviewMs,
    ...reviewRoundEnvelope(ctx),
    ...coverageEnvelope(ctx),
    ...hostResourcesEnvelope(ctx),
    ...ctx.baseMergeEnvelope,
    ...gates,
    ...contractEnvelope(ctx),
    ...stopEnvelope(stop),
    ...titleEnvelope(ctx, status),
    attempt: await nextHandoffAttempt({
      storyId: ctx.storyId,
      config: ctx.config,
      readFn: io.readSignals,
    }),
    ...(ctx.reportAll
      ? { reportAll: true, findings: reportAllFindings(steps) }
      : {}),
  };
}

async function recordRun(ctx, envelope, io) {
  writeHandoffRecord(handoffStatePath(io.logDir, ctx.storyId), {
    checked: checkedIdentity(ctx),
    state: ctx.state,
    envelope,
  });
  await emitHandoffRecord({
    storyId: ctx.storyId,
    envelope,
    config: ctx.config,
    writeFn: io.writeSignal,
    warn: (m) => ctx.progress('TELEMETRY', m),
  });
}

/**
 * @param {{ storyId: number, cwd: string, config: object, reportAll?: boolean,
 *   appCheck?: { status?: string|null, evidence?: string|null },
 *   baseSync?: { baselineRef?: string }|null, reviewOverridden?: boolean }} input
 *   `baseSync` and `reviewOverridden` are close's: it already synced the base,
 *   and its operator rejected the review's CRITICALs, which close then records.
 * @param {{
 *   git?: typeof gitSpawn,
 *   runCommand?: (cmd: string, args: string[], opts: { cwd: string }) => Promise<{ status: number, stdout: string, stderr: string, timedOut?: boolean }>,
 *   syncFromBase?: typeof syncBranchFromBase,
 *   probeBaseSync?: typeof import('../git/base-sync-probe.js').probeBaseSync,
 *   probeReview?: typeof probeHeldReviewDiff,
 *   computeReview: (input: { storyId: number, cwd: string, config: object, contract: import('./story-contract.js').StoryContract }) => Promise<{ written: boolean, path?: string, reason?: string, deposit?: object }>,
 *   readPinFn?: typeof import('./story-init-envelope.js').readRunScopedPin,
 *   readPackageScriptsFn?: typeof readPackageScripts,
 *   getChangedFilesFn?: typeof import('../changed-files.js').getChangedFiles,
 *   block?: (args: { storyId: number, config: object, reason: string, detail: string, nextCommand?: string, head: string, claim?: import('./story-handoff/own-block.js').BlockClaim }) => Promise<import('./story-handoff/own-block.js').BlockClaim|undefined>,
 *   createProviderFn?: Function,
 *   readContract?: typeof import('./story-contract.js').readStoryContract,
 *   resolveAppCheck?: typeof import('./story-handoff/app-check.js').resolveAppCheck,
 *   progress?: (tag: string, msg: string) => void,
 *   logDir?: string,
 *   createLockChannel?: typeof createLockEventChannel,
 *   sleep?: (ms: number) => Promise<void>,
 *   retrySleep?: (ms: number) => Promise<void>,
 *   lockPollMs?: number,
 *   env?: Record<string, string|undefined>,
 *   heartbeatMs?: number,
 *   commandTimeoutMs?: number|null,
 *   signalTarget?: import('node:events').EventEmitter,
 *   reraise?: (signal: string) => void,
 *   evidenceFs?: typeof fs,
 *   now?: () => number,
 *   evidenceCwd?: string,
 *   scopeGate?: typeof applyChangedFileScope,
 *   presentBaselines?: string[],
 *   emitFriction?: typeof emitRuntimeFriction,
 *   writeSignal?: typeof import('../signals/write.js').appendSignal,
 *   readSignals?: typeof import('../signals/write.js').forEachLine,
 *   readReviewHistoryFn?: typeof readReviewHistory,
 *   scanTestWeakening?: typeof scanTestWeakening,
 * }} deps `evidenceCwd` anchors the evidence store (the main checkout);
 *   `runCommand` receives `onChunk`, `signal` and (when set)
 *   `timeoutMs` beside `cwd`/`env`; a runner that never calls `onChunk`
 *   still gets its whole output written at settle.
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
export async function runStoryHandoff(
  {
    storyId,
    cwd,
    config,
    reportAll = false,
    appCheck = {},
    baseSync = null,
    reviewOverridden = false,
  },
  deps,
) {
  const io = sharedDeps(config, deps);
  const base = await resolveSeededBase(
    { storyId, config },
    { io, readPinFn: deps.readPinFn },
  );
  const ctx = createContext(
    { storyId, cwd, config, reportAll, baseSync, reviewOverridden, ...base },
    io,
    deps,
  );
  const seams = stageSeams(deps);
  ctx.reviewer = stageView(ctx, seams.review);
  const { steps, stop } = await runHandoff(ctx, seams, {
    io,
    emitFriction: deps.emitFriction ?? emitRuntimeFriction,
    appCheck,
    resolveAppCheck: deps.resolveAppCheck,
  });
  const status = stop?.stop ?? HANDOFF_STATUS.READY;
  if (status === HANDOFF_STATUS.BLOCKED) await blockOnStop(ctx, stop, io.block);
  const gates = stop
    ? {}
    : { gates: gateOutcomes(stageView(ctx, seams.preflight)) };
  const envelope = await buildEnvelope(ctx, { steps, stop, status, gates }, io);
  if (!reportAll) await recordRun(ctx, envelope, io);
  return { envelope, exitCode: EXIT_CODES[status] };
}
