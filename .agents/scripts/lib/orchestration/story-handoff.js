/**
 * story-handoff.js — the story-worker's whole post-implementation tail as one
 * deterministic sequence: Story body and app check → base merge → duplication re-score → blocking
 * preflight (a fast lane; lint and format deposited as close's credit,
 * quality-preview, baselined ratchets; then the held review starts, or beside
 * them once the fast lane is clean under `earlyReview`) → the Story's scoped `verify[]` entries → the one credited run, which a halted
 * review skips or aborts → baseline seating → close's post-capture CRAP and
 * baselines scoring → push + remote-ref check → review awaited. It runs exactly what deliver-digest § 5 and deliver-reference
 * define, with close's own gate identities, and settles one envelope:
 *
 * - `ready` (exit 0) — hand off.
 * - `fix-required` (exit 2) — the worker can fix it by editing the branch;
 *   labels untouched.
 * - `blocked` (exit 1) — the worker cannot: a rejected push, an unreachable
 *   remote, an unconfirmed base branch, an unregistered baseline merge
 *   driver, a CRITICAL at the review round cap or a suite that lost workers to host memory (exit 77). Flips `agent::blocked` and posts a `friction` comment.
 *
 * Each stage lives in `story-handoff/`; this module is the sequencer that
 * walks the stage table, handing each stage only its own injected seams.
 *
 * Idempotent: a re-run skips every step whose result is still valid for the
 * current HEAD, judged by the step's output signal, never its exit code alone.
 * Never runs close, opens a PR or writes any label but `agent::blocked`.
 */

import { pruneStaleCrapRows } from '../baselines/crap-prune.js';
import { isCaptureFresh } from '../baselines/seat-missing.js';
import { createLockEventChannel } from '../close-lock-events.js';
import { applyChangedFileScope } from '../close-validation/runner.js';
import { surfaceInbox } from '../coordination/lifecycle.js';
import { withSuiteAdmission } from '../full-suite-lock.js';
import { syncBranchFromBase } from '../git/sync-from-base.js';
import {
  emitHandoffRecord,
  handoffCause,
  nextHandoffAttempt,
} from '../observability/handoff-telemetry.js';
import { emitRuntimeFriction } from '../observability/runtime-friction.js';
import { scanTestWeakening } from '../test-weakening.js';
import { writeFileAtomic } from '../util/atomic-write.js';
import { defaultSleep } from '../util/sleep.js';
import { coverageEnvelope } from './handoff-gates.js';
import { handoffStatePath } from './handoff-state.js';
import { requestedLanes } from './preflight-lanes.js';
import { probeHeldReviewDiff } from './review-deposit.js';
import { readReviewHistory } from './review-history.js';
import {
  applyDuplicationRescore,
  runDuplicationCloseRescore,
  scanDuplicationRescore,
} from './story-close/duplication-close-rescore.js';
import { appCheckStop } from './story-handoff/app-check.js';
import { stepBaseMerge } from './story-handoff/base-merge.js';
import { sameTreeSkip, settleSameTree } from './story-handoff/carry.js';
import { stepCreditedRun } from './story-handoff/credited-run.js';
import { stepDuplicationRescore } from './story-handoff/duplication-rescore.js';
import { hostResourcesEnvelope } from './story-handoff/host-resources.js';
import { stepPostCapture } from './story-handoff/post-capture.js';
import { stepPreflight } from './story-handoff/preflight.js';
import { stepPush } from './story-handoff/push.js';
import {
  reviewRoundEnvelope,
  settleWithReview,
  stepReview,
} from './story-handoff/review.js';
import { stepReviewFirst } from './story-handoff/review-first.js';
import { createContext, sharedDeps } from './story-handoff/run-context.js';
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
 * tree that is pushed. Static MI seats before preflight, so no check refuses
 * a new file for a row the handoff can derive. On the evidence-gate path the
 * `test` credit is keyed on the tree, so the seat goes first and cannot void
 * it; the capture stamp's digests leave `baselines/` out, so the CRAP and
 * coverage seat after the capture keeps the stamp fresh.
 *
 * Under admitted preflight lanes the re-score runs beside preflight instead.
 * A review-first retry awaits the held review right after the base merge.
 *
 * @param {{ depositor: 'coverage-capture'|'test', overlapRescore?: boolean, reviewFirst?: boolean }} ctx
 * @returns {Array<(ctx: object) => Promise<StepResult>>}
 */
function stepOrder({ depositor, overlapRescore, reviewFirst }) {
  const middle =
    depositor === 'test'
      ? [beforeRun(stepSeat), beforeRun(stepCreditedRun)]
      : [beforeRun(stepCreditedRun), stepSeat];
  return [
    stepBaseMerge,
    ...reviewFirstStep(reviewFirst),
    ...serialRescore(overlapRescore),
    stepSeatStatic,
    stepPreflight,
    beforeRun(stepVerify),
    ...middle,
    stepPostCapture,
    stepPush,
    stepReview,
  ];
}

function reviewFirstStep(reviewFirst) {
  return reviewFirst ? [stepReviewFirst] : [];
}

function serialRescore(overlapRescore) {
  return overlapRescore ? [] : [stepDuplicationRescore];
}

function resolveLanes(ctx) {
  ctx.lanes = requestedLanes(ctx);
  ctx.overlapRescore = Boolean(ctx.lanes) && !ctx.reportAll;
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
  resolveLanes(ctx);
  const order = ctx.reportAll ? REPORT_ALL_STEPS : stepOrder(ctx);
  ctx.order = order;
  let first = null;
  for (const step of order) {
    ctx.stepName = handoffStepName(step);
    ctx.storyProgress.phase(ctx.stepName);
    const view = stageView(ctx, seams[ctx.stepName] ?? {});
    const settled = await timed(ctx, async () => [await step(view)].flat());
    const results = settled.map((r) => sameTreeSkip(ctx, r));
    for (const result of results) {
      steps.push(result);
      ctx.progress(result.name, `${result.outcome} — ${result.detail}`);
    }
    const stop = results.find((r) => r.stop);
    if (stop && !ctx.reportAll) return stop;
    if (step === stepBaseMerge) settleSameTree(ctx);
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
 * implementation committed.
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
 * The branch, then the Story body and the app check: the refusals that must
 * cost nothing. `--report-all` never hands off, so it asks for no app check.
 */
async function precheck(ctx, { io, appCheck, resolveAppCheck }) {
  const refused = branchPrecheck(ctx);
  if (refused) return refused;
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
  return ctx.reportAll ? null : appCheckStop(ctx, appCheck, resolveAppCheck);
}

function stageSeams(deps) {
  const gates = {
    scopeGate: deps.scopeGate ?? applyChangedFileScope,
    presentBaselines: deps.presentBaselines,
    getChangedFilesFn: deps.getChangedFilesFn,
  };
  const rescore = {
    runDuplicationRescore:
      deps.runDuplicationRescore ?? runDuplicationCloseRescore,
    scanDuplicationRescore:
      deps.scanDuplicationRescore ?? scanDuplicationRescore,
    applyDuplicationRescore:
      deps.applyDuplicationRescore ?? applyDuplicationRescore,
  };
  return {
    'base-merge': {
      syncFromBase: deps.syncFromBase ?? syncBranchFromBase,
      probeBaseSync: deps.probeBaseSync,
      retrySleep: deps.retrySleep ?? defaultSleep,
    },
    'duplication-rescore': rescore,
    push: { retrySleep: deps.retrySleep ?? defaultSleep },
    'seat-static': {
      pruneStaleCrap: deps.pruneStaleCrap ?? pruneStaleCrapRows,
    },
    preflight: {
      ...gates,
      ...rescore,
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

async function blockOnStop(ctx, stop, block) {
  try {
    await block({
      storyId: ctx.storyId,
      config: ctx.config,
      reason: stop.reason,
      detail: stop.detail,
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
    ...(stop.conflictFiles ? { conflictFiles: stop.conflictFiles } : {}),
  };
}

/** What the worker asserted instead of proving: the app check, each waiver. */
const contractEnvelope = ({ appCheck, verifyWaivers }) => ({
  ...(appCheck ? { appCheck } : {}),
  ...(verifyWaivers.length > 0 ? { verifyWaivers } : {}),
});

async function buildEnvelope(ctx, { steps, stop, status, coordination }, io) {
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
    ...(ctx.carry ? { carry: ctx.carry } : {}),
    ...contractEnvelope(ctx),
    ...stopEnvelope(stop),
    coordination,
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

function surfaceCoordination(ctx, io) {
  return surfaceInbox({
    storyId: ctx.storyId,
    config: ctx.config,
    cwd: ctx.cwd,
    env: ctx.env,
    mode: 'since-start',
    provider: () => io.createProviderFn(ctx.config),
    git: { gitSpawn: ctx.git },
    write: (block) => ctx.progress('COORDINATION', block),
  });
}

async function recordRun(ctx, envelope, io) {
  writeFileAtomic(
    handoffStatePath(io.logDir, ctx.storyId),
    `${JSON.stringify({ state: ctx.state, envelope }, null, 2)}\n`,
  );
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
 *   appCheck?: { status?: string|null, evidence?: string|null } }} input
 * @param {{
 *   git?: typeof gitSpawn,
 *   runCommand?: (cmd: string, args: string[], opts: { cwd: string }) => Promise<{ status: number, stdout: string, stderr: string, timedOut?: boolean }>,
 *   syncFromBase?: typeof syncBranchFromBase,
 *   probeBaseSync?: typeof import('../git/base-sync-probe.js').probeBaseSync,
 *   probeReview?: typeof probeHeldReviewDiff,
 *   computeReview: (input: { storyId: number, cwd: string, config: object, contract: import('./story-contract.js').StoryContract }) => Promise<{ written: boolean, path?: string, reason?: string, deposit?: object }>,
 *   readPackageScriptsFn?: typeof readPackageScripts,
 *   getChangedFilesFn?: typeof import('../changed-files.js').getChangedFiles,
 *   block?: (args: { storyId: number, config: object, reason: string, detail: string }) => Promise<void>,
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
 *   runDuplicationRescore?: typeof runDuplicationCloseRescore,
 *   scanDuplicationRescore?: typeof scanDuplicationRescore,
 *   applyDuplicationRescore?: typeof applyDuplicationRescore,
 *   emitFriction?: typeof emitRuntimeFriction,
 *   writeSignal?: typeof import('../signals/write.js').appendSignal,
 *   readSignals?: typeof import('../signals/write.js').forEachLine,
 *   readReviewHistoryFn?: typeof readReviewHistory,
 *   scanTestWeakening?: typeof scanTestWeakening,
 * }} deps `evidenceCwd` anchors close's evidence store (the main checkout);
 *   `runCommand` receives `onChunk`, `signal` and (when set)
 *   `timeoutMs` beside `cwd`/`env`; a runner that never calls `onChunk`
 *   still gets its whole output written at settle.
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
export async function runStoryHandoff(
  { storyId, cwd, config, reportAll = false, appCheck = {} },
  deps,
) {
  const io = sharedDeps(config, deps);
  const ctx = await createContext(
    { storyId, cwd, config, reportAll },
    io,
    deps,
  );
  const seams = stageSeams(deps);
  ctx.reviewer = stageView(ctx, seams.review);
  const { steps, stop } = await runHandoff(ctx, seams, {
    io,
    appCheck,
    resolveAppCheck: deps.resolveAppCheck,
  });
  const status = stop?.stop ?? HANDOFF_STATUS.READY;
  if (status === HANDOFF_STATUS.BLOCKED) await blockOnStop(ctx, stop, io.block);
  const coordination = await surfaceCoordination(ctx, io);
  const envelope = await buildEnvelope(
    ctx,
    { steps, stop, status, coordination },
    io,
  );
  if (!reportAll) await recordRun(ctx, envelope, io);
  return { envelope, exitCode: EXIT_CODES[status] };
}
