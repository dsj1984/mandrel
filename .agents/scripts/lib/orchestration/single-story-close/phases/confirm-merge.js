/**
 * phases/confirm-merge.js — the close-and-land merge wait, the default
 * terminal step of every close (`--no-wait-merge` opts out).
 *
 * Two timing domains: `maxWaitSeconds` bounds THIS invocation (it must fit
 * the host's ~10-min tool ceiling after the close gates) and expires to a
 * resumable `pending` with no mutation; `maxBudgetSeconds` bounds the
 * cumulative wait, anchored at the latest auto-merge arm
 * (`autoMergeRequest.enabledAt`, else the PR's `createdAt`) or head commit:
 * every close re-arms and a new head restarts CI, so either gets a fresh
 * budget, while a `--wait` resume on the same head keeps the clock. Exhausting it is the real give-up
 * (classify, emit, block). The
 * poll is stateless and re-entrant. Async mode probes once (see
 * ASYNC_PROBE_WINDOW_SECONDS). A used-up GitHub rate limit pauses the wait
 * until its reset, off the cumulative clock, or ends it `pending` when the
 * invocation's bound comes first. Checks are probed every iteration so a red
 * required check fails fast instead of burning the budget.
 *
 * Terminals: `landed` (confirmed, post-land tail ran); `pending` (nothing
 * mutated); `blocked` (classified, `merge.unlanded` emitted, friction posted;
 * only an operator-recovery class flips `agent::blocked`); `pending` with
 * `mergedFlipFailed` (merged but the `agent::done` write failed — its own
 * event and wording, labels untouched, the confirm as the next command).
 */

import { getCiDelivery } from '../../../config/ci.js';
import { prTransportOf } from '../../../gh-exec.js';
import { REST_MERGE_ON_GREEN } from '../../../gh-pr-rest.js';
import { findPrimaryLimit } from '../../../gh-rate-limit.js';
import { ratchetWaitOutcome } from '../../../single-story/ci-ratchet-gate.js';
import {
  confirmStoryMerged as defaultConfirmStoryMerged,
  readPrMergeState as defaultReadPrMergeState,
} from '../../../single-story/confirm-merge.js';
import { pollUntil } from '../../../util/poll-loop.js';
import { defaultSleep } from '../../../util/sleep.js';
import { recordRequiredRed as defaultRecordRequiredRed } from '../../ci-red-handling.js';
import { emitMergeFlipFailed as defaultEmitMergeFlipFailed } from '../../lifecycle/emit-merge-flip-failed.js';
import { emitMergeUnlanded as defaultEmitMergeUnlanded } from '../../lifecycle/emit-merge-unlanded.js';
import { classifyMergeBlock as defaultClassifyMergeBlock } from '../../merge-block-class.js';
import { MERGE_WAIT_GH_TIMEOUT_MS } from '../../merge-poll.js';
import {
  QUEUE_EJECTED_BLOCK_CLASS,
  readMergeQueueState,
  readQueueEjection,
} from '../../merge-queue.js';
import { disarmAutoMerge, mergeOnGreen } from './auto-merge.js';
import { resolveAdvisoryUnlanded } from './merge-wait-advisory.js';
import {
  blockNeverArmed,
  blockOnUnlanded,
  pendOnFlipFailed,
  recordRed,
} from './merge-wait-block.js';
import {
  createMergeWaitState,
  decideMergeWaitPoll,
  resolveAdvisoryRerunAllowance,
  resolveMergeWaitConfig,
} from './merge-wait-decision.js';
import {
  defaultGh,
  maybeUpdateBehindPr,
  readPrWaitProbe,
} from './merge-wait-gh.js';
import { pendAtRateLimit, runThroughLimits } from './merge-wait-pause.js';
import { readingRulesOnce } from './merge-wait-queue.js';
import {
  maybeRearmPr,
  mergeWaitRecoverySeams,
  settleDirtyPr,
} from './merge-wait-recovery.js';
import {
  describeFailures,
  failureOfRun,
  pollHeartbeat,
} from './merge-wait-render.js';
import { runPostLandTail as defaultRunPostLandTail } from './post-land.js';

export {
  ASYNC_PROBE_WINDOW_SECONDS,
  createMergeWaitState,
  DEFAULT_MAX_WAIT_SECONDS,
  DEFAULT_UPDATE_ATTEMPTS,
  decideMergeWaitPoll,
  MIN_POLLS_BEFORE_BUDGET_BLOCK,
  resolveAdvisoryRerunAllowance,
  resolveBudgetAnchorMs,
  resolveMergeWaitConfig,
} from './merge-wait-decision.js';
export { readPrWaitProbe } from './merge-wait-gh.js';

/** Verdict for a PR closed without merging, decided by the wait itself. */
const CLOSED_UNMERGED_BLOCK_CLASS = 'api-race-other';
const CLOSED_UNMERGED_REASON =
  'PR probe error: PR closed without merging (state=CLOSED)';

/**
 * An enqueued PR reads BLOCKED with every check green, which the classifier
 * would call human-required — but the queue lands it unattended.
 */
/** Keyed by whether the entry time was read: then it anchors the clock, which is the time in the queue. */
const QUEUED_WAIT_PHRASE = Object.freeze({
  true: 'has been in the merge queue for',
  false: 'is still in the merge queue after',
});

function queuedExhaustionVerdict(probe, cumulativeMs) {
  if (probe?.inMergeQueue !== true) return {};
  const waited = QUEUED_WAIT_PHRASE[Boolean(probe.mergeQueueEnqueuedAt)];
  return {
    blockClassOverride: 'checks-pending-timeout',
    reasonOverride: `PR ${waited} ${Math.round(cumulativeMs / 1000)} seconds — GitHub merges it when the queue's checks pass; a queued base may need a larger delivery.mergeWatch.maxBudgetSeconds`,
  };
}

/** Called at most once per wait: the flip, then the post-land tail. */
async function onMergeObserved(args) {
  const { prProbe, elapsedSeconds } = args;
  const confirmation = await args.confirmStoryMergedFn({
    provider: args.provider,
    storyId: args.storyId,
    prNumber: args.prNumber,
    prUrl: args.prUrl,
    config: args.config,
    progress: args.progress,
    injectedGh: args.injectedGh,
    injectedNotify: args.injectedNotify,
    readPrMergeStateFn: args.readPrMergeStateFn,
    // Saves confirmation a second `gh pr view`.
    prState: prProbe,
    // The done-flip retry backs off on the wait's own clock.
    sleepFn: args.sleepFn,
  });

  const held = ratchetWaitOutcome(confirmation, { prProbe, elapsedSeconds });
  if (held) return held;
  // The merge stands; the flip is idempotent, so the wait repeats it later.
  if (confirmation.limit) throw confirmation.limit;
  if (confirmation.merged && confirmation.action === 'flip-failed') {
    return pendOnDoneFlipFailed(args, confirmation);
  }
  return landConfirmed(args, confirmation);
}

/** Not `confirmed` (the tail did not run), and not unlanded — the merge landed. */
function pendOnDoneFlipFailed(args, confirmation) {
  const { storyId, progress } = args;
  progress?.(
    'CONFIRM',
    `⚠️ Story #${storyId} merge confirmed but the agent::done flip failed.`,
  );
  return pendOnFlipFailed({
    storyId,
    prNumber: args.prNumber,
    prUrl: args.prUrl,
    reason:
      confirmation.reason ??
      'merge confirmed but the agent::done label write failed',
    elapsedSeconds: args.elapsedSeconds,
    provider: args.provider,
    progress,
    emitMergeFlipFailedFn: args.emitMergeFlipFailedFn,
    prProbe: args.prProbe,
  });
}

async function landConfirmed(args, confirmation) {
  const { storyId, progress } = args;
  progress?.('CONFIRM', `✅ Story #${storyId} merge confirmed — agent::done.`);
  const tail = await args.runPostLandTailFn({
    storyId,
    prNumber: args.prNumber,
    prUrl: args.prUrl,
    gh: args.injectedGh,
    storyBranch: args.storyBranch,
    baseBranch: args.baseBranch,
    cwd: args.cwd,
    provider: args.provider,
    config: args.config,
    progress,
  });
  return {
    confirmed: true,
    terminal: 'landed',
    action: confirmation.action,
    tail,
    // The observed rollup, not a stamped 'success' (admin merges exist).
    prProbe: args.prProbe,
  };
}

function blockWith(ctx, unlanded) {
  return blockOnUnlanded({
    storyId: ctx.storyId,
    prNumber: ctx.prNumber,
    prUrl: ctx.prUrl,
    ...unlanded,
    provider: ctx.provider,
    progress: ctx.progress,
    classifyMergeBlockFn: ctx.classifyMergeBlockFn,
    emitMergeUnlandedFn: ctx.emitMergeUnlandedFn,
  });
}

function settleMerged(ctx, decision, probe) {
  return onMergeObserved({
    ...ctx,
    prProbe: probe,
    elapsedSeconds: decision.elapsedSeconds,
  });
}

function settleClosed(ctx, decision, probe) {
  return blockWith(ctx, {
    prProbe: probe,
    budget: { exhausted: true, elapsedSeconds: decision.elapsedSeconds },
    blockClassOverride: CLOSED_UNMERGED_BLOCK_CLASS,
    reasonOverride: CLOSED_UNMERGED_REASON,
  });
}

async function settleChecksFailed(ctx, decision, probe) {
  const { failFast } = decision;
  ctx.progress?.(
    'CONFIRM',
    `🛑 PR #${ctx.prNumber}: ${failFast.reason} — failing fast.`,
  );
  return blockWith(ctx, {
    prProbe: failFast.prProbe,
    budget: { exhausted: false, elapsedSeconds: decision.elapsedSeconds },
    blockClassOverride: failFast.blockClass,
    reasonOverride: failFast.reason,
    redRecord: await recordRed(
      ctx,
      probe,
      (probe?.redHeadRuns ?? []).map(failureOfRun),
    ),
  });
}

/** An own queue failure settles at once, its digest written from the queue run. */
async function settleQueueEjected(ctx, decision, probe, ejection) {
  const { run } = ejection;
  const names = ejection.failedJobs?.length
    ? ejection.failedJobs
    : [run.name ?? 'merge queue'];
  const failures = names.map((name) => ({
    name,
    outcome: run.conclusion,
    runId: run.id,
  }));
  ctx.progress?.(
    'CONFIRM',
    `🛑 PR #${ctx.prNumber}: the merge queue ejected it on its own failure (${run.url ?? run.id}) — handing back.`,
  );
  const redRecord = await recordRed(ctx, probe, failures, run);
  return blockWith(ctx, {
    prProbe: probe,
    budget: { exhausted: false, elapsedSeconds: decision.elapsedSeconds },
    blockClassOverride: QUEUE_EJECTED_BLOCK_CLASS,
    reasonOverride: `merge queue run ${run.url ?? run.id} concluded ${run.conclusion}: ${describeFailures(failures)}`,
    redRecord: { ...redRecord, queueRun: run },
  });
}

function settleUnrecognisedChecks(ctx, decision, probe) {
  return blockWith(ctx, {
    prProbe: probe,
    budget: { exhausted: false, elapsedSeconds: decision.elapsedSeconds },
    blockClassOverride: CLOSED_UNMERGED_BLOCK_CLASS,
    reasonOverride: `unrecognised checks status (${probe.checksStatus})`,
  });
}

const DEFINITIVE_SETTLERS = Object.freeze({
  merged: settleMerged,
  closed: settleClosed,
  'checks-status-unrecognised': settleUnrecognisedChecks,
  'checks-failed': settleChecksFailed,
});

const PENDING_HEADLINES = Object.freeze({
  'wait-bound': 'Merge wait bound reached',
  'single-probe': 'Async single probe settled',
});

/** Invocation bound or single probe: resumable `pending`, no mutation. */
function pendingAtWaitBound(ctx, decision, probe) {
  const { waitBudget } = decision;
  const checks = probe.checksStatus ?? 'unknown';
  const why = PENDING_HEADLINES[decision.verdict];
  ctx.progress?.(
    'CONFIRM',
    `⏸  ${why} (${waitBudget.waitedSeconds}s of ${waitBudget.maxWaitSeconds}s this invocation; ` +
      `${waitBudget.cumulativeSeconds}s of ${waitBudget.maxBudgetSeconds}s cumulative). PR #${ctx.prNumber} still in flight ` +
      `(checks=${checks}). Story stays at agent::closing — resumable.`,
  );
  return {
    confirmed: false,
    terminal: 'pending',
    reason: `merge wait bound reached with the PR still in flight (checks=${checks})`,
    prProbe: probe,
    waitBudget,
    elapsedSeconds: waitBudget.waitedSeconds,
  };
}

/**
 * A DIRTY PR is synced (or handed back) before anything else reads the
 * probe; a synced one skips the rest of this poll's recovery, since the
 * probe describes the head it just replaced.
 *
 * @returns {Promise<{ state: object, outcome: object|null }>}
 */
async function settleProvisional(ctx, decision, probe) {
  const dirty = await settleDirtyPr(ctx, decision.state, probe);
  if (dirty?.outcome) return dirty;
  const recovered = dirty ?? (await recoverOpenPr(ctx, decision, probe));
  if (recovered.outcome) return recovered;
  return {
    state: recovered.state,
    outcome: await settleVerdict(ctx, decision, probe),
  };
}

/**
 * Advisory gates are usually still QUEUED at arm time, so they redden here,
 * mid-wait, before auto-merge lands over them. Then the re-arm rule, then the
 * BEHIND update.
 *
 * @returns {Promise<{ state: object, outcome: object|null }>}
 */
async function recoverOpenPr(ctx, decision, probe) {
  const advisory = await resolveAdvisoryUnlanded(
    ctx,
    probe,
    decision.elapsedSeconds,
  );
  if (advisory) {
    return { state: decision.state, outcome: await blockWith(ctx, advisory) };
  }
  const settled = await settleOpenPr(ctx, decision, probe);
  if (settled) return { state: decision.state, outcome: settled };
  const updated = await maybeUpdateBehindPr({
    probe,
    prNumber: ctx.prNumber,
    updatesUsed: decision.state.updatesUsed,
    updateAttempts: ctx.limits.updateAttempts,
    gh: ctx.injectedGh,
    ghTimeoutMs: ctx.ghTimeoutMs,
    progress: ctx.progress,
  });
  const state = updated
    ? { ...decision.state, updatesUsed: decision.state.updatesUsed + 1 }
    : decision.state;
  return { state, outcome: null };
}

async function settleOpenPr(ctx, decision, probe) {
  const landed = await maybeMergeOnGreen(ctx, decision, probe);
  if (landed) return landed;
  const ejection = await readEjection(ctx, probe);
  if (ejection?.verdict === 'own') {
    return settleQueueEjected(ctx, decision, probe, ejection);
  }
  if (await admitsRearm(ctx, ejection)) await maybeRearmPr(ctx, probe);
  return null;
}

/**
 * A queue ejection, read only for a close-armed, un-armed PR that GraphQL
 * reads out of the queue (`inMergeQueue` is only read on a green open PR).
 */
async function readEjection(ctx, probe) {
  const unarmed = ctx.closeArmed === true && probe.autoMergeArmed === false;
  if (probe.inMergeQueue !== false || !unarmed || !probe.headSha) return null;
  return ctx.readQueueEjectionFn({
    prNodeId: probe.prNodeId,
    prNumber: ctx.prNumber,
    headSha: probe.headSha,
    gh: ctx.waitGh,
    timeoutMs: ctx.ghTimeoutMs,
  });
}

/**
 * Each distinct inherited ejecting run frees one more re-arm on the head
 * (the once-per-head record is reset); a held release veto admits none.
 */
async function admitsRearm(ctx, ejection) {
  if (ejection?.verdict !== 'inherited') return true;
  const labels = ejection.labels ?? [];
  if (await ctx.releaseVetoFn({ config: ctx.config, labels, cwd: ctx.cwd })) {
    return false;
  }
  if (!ctx.ejectionRuns.has(ejection.run?.id)) {
    ctx.ejectionRuns.add(ejection.run?.id);
    ctx.rearmedHeads.clear();
  }
  return true;
}

/** Loaded on use: the inventory's import graph is not close's to carry. */
async function releaseVetoHolds(args) {
  const inventory = await import('../../../orchestrate/inventory.js');
  return inventory.releaseVetoHolds(args);
}

/**
 * Close owns the merge when the CCR route would not arm it: the arm said so,
 * or (a `--wait` resume, which has no arm outcome) the PR transport is REST
 * and GitHub holds no auto-merge request. Only a PR close itself armed, and
 * never on a queue base: GitHub clears the request when it enqueues.
 *
 * @returns {Promise<boolean>}
 */
async function closeOwnsMerge(ctx, probe) {
  if (ctx.closeArmed !== true || !(await restOwnsMerge(ctx, probe))) {
    return false;
  }
  return !(await baseRequiresQueue(ctx));
}

async function restOwnsMerge(ctx, probe) {
  if (ctx.autoMergeReason === REST_MERGE_ON_GREEN) return true;
  return (
    probe.autoMergeArmed !== true &&
    (await prTransportOf(ctx.waitGh)) === 'rest'
  );
}

/**
 * Read once per invocation; a failed read (`null`) is not a queue. A read a
 * used-up rate limit refused throws instead and is made again: taken as "not
 * a queue" it would merge past one.
 */
async function baseRequiresQueue(ctx) {
  if (ctx.queueRequired === undefined) {
    const queue = await ctx.readMergeQueueStateFn({
      prNumber: ctx.prNumber,
      gh: ctx.waitGh,
      timeoutMs: ctx.ghTimeoutMs,
    });
    if (queue?.limit) throw queue.limit;
    ctx.queueRequired = queue?.queueRequired === true;
  }
  return ctx.queueRequired;
}

/** Green, open, and landed by a merge queue REST can neither hurry nor read. */
async function isGreenOnRestQueue(ctx, probe) {
  const green = probe.state === 'OPEN' && probe.checksStatus === 'success';
  if (!green || (await prTransportOf(ctx.waitGh)) !== 'rest') return false;
  return baseRequiresQueue(ctx);
}

function isCleanAndGreen(probe) {
  return (
    probe?.state === 'OPEN' &&
    !probe?.mergedAt &&
    probe?.inMergeQueue !== true &&
    probe?.mergeStateStatus === 'CLEAN' &&
    probe?.checksStatus === 'success' &&
    Boolean(probe?.headSha)
  );
}

/**
 * Merge-on-green: squash-merge a CLEAN, green PR pinned to the head SHA this
 * poll saw, and settle it as merged. A refused merge (the head moved, GitHub
 * still recomputing) is not a terminal; the next poll re-reads.
 *
 * @returns {Promise<object|null>} the landed outcome, or null to keep polling.
 */
async function maybeMergeOnGreen(ctx, decision, probe) {
  if (!isCleanAndGreen(probe) || !(await closeOwnsMerge(ctx, probe))) {
    return null;
  }
  const merge = await ctx.mergeOnGreenFn({
    prNumber: ctx.prNumber,
    headSha: probe.headSha,
    gh: ctx.waitGh,
  });
  if (!merge.merged) {
    ctx.progress?.(
      'CONFIRM',
      `⚠️ PR #${ctx.prNumber} is CLEAN and green but the merge was refused (${merge.detail}) — still waiting.`,
    );
    return null;
  }
  ctx.progress?.(
    'CONFIRM',
    `🔀 PR #${ctx.prNumber} was CLEAN and green — squash-merged at ${probe.headSha.slice(0, 7)}.`,
  );
  return settleMerged(ctx, decision, {
    ...probe,
    state: 'MERGED',
    mergedAt: new Date(ctx.nowMsFn()).toISOString(),
  });
}

async function settleVerdict(ctx, decision, probe) {
  if (decision.verdict === 'budget-exhausted') {
    return await blockWith(ctx, {
      prProbe: probe,
      budget: {
        exhausted: true,
        elapsedSeconds: Math.round(decision.cumulativeMs / 1000),
      },
      ...queuedExhaustionVerdict(probe, decision.cumulativeMs),
    });
  }
  if (Object.hasOwn(PENDING_HEADLINES, decision.verdict)) {
    return pendingAtWaitBound(ctx, decision, probe);
  }
  return null;
}

/** @returns {Promise<{ state: object, done: boolean, outcome?: object }>} */
async function runMergePoll(ctx, state) {
  const probe = await ctx.readPrWaitProbeFn({
    prNumber: ctx.prNumber,
    gh: ctx.waitGh,
    ghTimeoutMs: ctx.ghTimeoutMs,
  });
  if (probe.limit) throw probe.limit;
  ctx.lastProbe = probe;
  const decision = decideMergeWaitPoll({
    state,
    probe,
    nowMs: ctx.nowMsFn(),
    cumulativeNowMs: ctx.nowMsFn(),
    limits: ctx.limits,
    slowSpread: (await isGreenOnRestQueue(ctx, probe)) ? ctx.randomFn() : null,
  });
  // Heartbeat: a backgrounded close's output-file growth is its liveness signal.
  ctx.progress?.(
    'CONFIRM',
    pollHeartbeat({
      polls: decision.state.polls,
      prNumber: ctx.prNumber,
      probe,
      waitBudget: decision.waitBudget,
    }),
  );
  const definitive = DEFINITIVE_SETTLERS[decision.verdict];
  const settled = definitive
    ? {
        state: decision.state,
        outcome: await definitive(ctx, decision, probe),
      }
    : await settleProvisional(ctx, decision, probe);
  return settled.outcome
    ? { state: settled.state, done: true, outcome: settled.outcome }
    : { state: settled.state, done: false };
}

/**
 * An arm that failed transport-class on every retry, or met a used-up rate
 * limit, is not an operator block: a resumable `pending`, labels untouched,
 * re-run close to arm again.
 */
function pendOnTransientArm({ storyId, prNumber, autoMergeReason, progress }) {
  progress?.(
    'CONFIRM',
    `⏸  Story #${storyId}: auto-merge on PR #${prNumber} was not armed (${autoMergeReason ?? 'transport failure'}) — re-run close to arm it.`,
  );
  return {
    confirmed: false,
    terminal: 'pending',
    armTransient: true,
    reason: `auto-merge was not armed; the failure clears by itself: ${autoMergeReason ?? 'no detail'}`,
    prProbe: null,
    elapsedSeconds: 0,
  };
}

/**
 * Poll an armed Story PR to merge confirmation, a resumable `pending`
 * expiry, or a classified `agent::blocked` terminal.
 *
 * @param {string} args.cwd            The MAIN checkout.
 * @param {string|null} [args.worktreePath] The Story worktree a DIRTY sync runs in.
 * @param {'sync'|'async'} [args.mergeWatchMode]
 * @param {boolean} [args.boundIsBudget] `maxWaitSeconds` is only the whole
 *   budget, not a bound someone set, so a rate-limit pause extends it.
 * @param {(tag: string, msg: string) => void} [args.progress]
 * @param {Function} [args.confirmStoryMergedFn] The one shared merged/`agent::done` implementation.
 * @param {Function} [args.recordRequiredRedFn] The shared first-red handling (disarm + CI digest).
 * @param {Function} [args.mergeOnGreenFn] The merge-on-green squash-merge (`auto-merge.js#mergeOnGreen`).
 * @param {Function} [args.readMergeQueueStateFn] Whether the base requires a merge queue.
 * @param {Function} [args.readQueueEjectionFn] Why the merge queue ejected the PR.
 * @param {Function} [args.releaseVetoFn] Whether `orchestrate.releaseVeto` holds the PR.
 * @param {object} [args.recoverySeams] DIRTY-sync / re-arm seams (`mergeWaitRecoverySeams`).
 * @param {(ms: number) => Promise<void>} [args.sleepFn]
 * @param {() => number} [args.nowMsFn]
 * @param {Array<{ fromMs: number, toMs: number }>} [args.pauses] Rate-limit
 *   pauses slept before the phase, off the cumulative budget like its own.
 * @param {() => number} [args.randomFn] Spreads the return after a pause and
 *   the slow polls of a queue base over REST.
 * @param {number} [args.ghTimeoutMs] Test seam only, not config.
 */
export async function runConfirmMergePhase({
  maxWaitSeconds: maxWaitSecondsOverride,
  mergeWatchMode: mergeWatchModeOverride,
  boundIsBudget = false,
  rerunAdvisory: rerunAdvisoryOverride,
  confirmStoryMergedFn = defaultConfirmStoryMerged,
  readPrWaitProbeFn = readPrWaitProbe,
  readPrMergeStateFn = defaultReadPrMergeState,
  classifyMergeBlockFn = defaultClassifyMergeBlock,
  emitMergeUnlandedFn = defaultEmitMergeUnlanded,
  emitMergeFlipFailedFn = defaultEmitMergeFlipFailed,
  runPostLandTailFn = defaultRunPostLandTail,
  disarmAutoMergeFn = disarmAutoMerge,
  recordRequiredRedFn = defaultRecordRequiredRed,
  mergeOnGreenFn = mergeOnGreen,
  readMergeQueueStateFn = readMergeQueueState,
  readQueueEjectionFn = readQueueEjection,
  releaseVetoFn = releaseVetoHolds,
  sleepFn = defaultSleep,
  nowMsFn = Date.now,
  randomFn = Math.random,
  ghTimeoutMs = MERGE_WAIT_GH_TIMEOUT_MS,
  recoverySeams,
  ...args
}) {
  if (!args.autoMergeEnabled && args.armTransient) {
    return pendOnTransientArm(args);
  }
  if (!args.autoMergeEnabled) {
    return blockNeverArmed({
      ...args,
      classifyMergeBlockFn,
      emitMergeUnlandedFn,
    });
  }

  const ctx = {
    ...args,
    ...waitPolicyOf(args.config, {
      maxWaitSecondsOverride,
      mergeWatchModeOverride,
      boundIsBudget,
      rerunAdvisoryOverride,
    }),
    confirmStoryMergedFn,
    sleepFn,
    readPrWaitProbeFn,
    readPrMergeStateFn,
    classifyMergeBlockFn,
    emitMergeUnlandedFn,
    emitMergeFlipFailedFn,
    runPostLandTailFn,
    disarmAutoMergeFn,
    recordRequiredRedFn,
    mergeOnGreenFn,
    readMergeQueueStateFn,
    readQueueEjectionFn,
    releaseVetoFn,
    ejectionRuns: new Set(),
    nowMsFn,
    randomFn,
    ghTimeoutMs,
    waitGh: readingRulesOnce(args.injectedGh ?? defaultGh),
    ...mergeWaitRecoverySeams(recoverySeams),
  };
  return pollToTerminal(ctx);
}

/** `undefined` when only the cumulative budget bounds the wait. */
function boundEndsAtMs({ limits }, { startedAtMs }) {
  if (limits.boundIsBudget) return undefined;
  return startedAtMs + limits.maxWaitSeconds * 1000;
}

/**
 * One poll, repeated from its start after each rate-limit pause it runs into.
 *
 * @returns {Promise<{ state: object, done: boolean, outcome?: object }>}
 */
async function pollThroughLimits(ctx, startState) {
  let state = startState;
  const onPause = (pause) => {
    state = { ...state, pauses: [...state.pauses, pause] };
  };
  const deadlineMs = boundEndsAtMs(ctx, state);
  try {
    const poll = () => runMergePoll(ctx, state);
    return await runThroughLimits(poll, { ...ctx, deadlineMs, onPause });
  } catch (err) {
    const limit = findPrimaryLimit(err);
    if (!limit) throw err;
    return { state, done: true, outcome: pendAtRateLimit(ctx, state, limit) };
  }
}

async function pollToTerminal(ctx) {
  const { limits, sleepFn } = ctx;
  let state = createMergeWaitState({
    startedAtMs: ctx.nowMsFn(),
    intervalSeconds: limits.intervalSeconds,
    pauses: ctx.pauses,
  });

  ctx.progress?.(
    'CONFIRM',
    `⏳ Close-and-land: polling PR #${ctx.prNumber} for merge confirmation ` +
      `(mode=${limits.mode}, wait=${limits.maxWaitSeconds}s this invocation, ` +
      `cumulative budget=${limits.maxBudgetSeconds}s)...`,
  );

  const tick = await pollUntil({
    fn: async () => {
      try {
        const step = await pollThroughLimits(ctx, state);
        state = step.state;
        return step;
      } catch (err) {
        // pollUntil treats a throw as a non-match and would spin; carry it out.
        return { done: true, thrown: err };
      }
    },
    predicate: (result) => result?.done === true,
    intervalMs: state.intervalMs,
    // No pollUntil timeout: the tick owns both bounds and the cadence.
    sleepFn: () => sleepFn(state.intervalMs),
  });
  if (tick.thrown) throw tick.thrown;
  return tick.outcome;
}

function waitPolicyOf(
  config,
  {
    maxWaitSecondsOverride,
    mergeWatchModeOverride,
    boundIsBudget,
    rerunAdvisoryOverride,
  },
) {
  const { blockOnAdvisoryFailure, advisoryAllowlist } = getCiDelivery(config);
  // Spent across the whole wait, not per poll, so `n` bounds CI minutes.
  const allowance = resolveAdvisoryRerunAllowance(
    config,
    rerunAdvisoryOverride,
  );
  return {
    limits: {
      ...resolveMergeWaitConfig(
        config,
        maxWaitSecondsOverride,
        mergeWatchModeOverride,
      ),
      boundIsBudget,
    },
    blockOnAdvisoryFailure,
    advisoryAllowlist,
    rerunState: { allowance, remaining: allowance, issued: new Set() },
  };
}
