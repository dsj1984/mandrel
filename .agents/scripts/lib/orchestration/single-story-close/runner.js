import { sourcedTimings } from '../../close-lock-events.js';
import { buildDefaultGates } from '../../close-validation/gates.js';
import { runCloseValidation } from '../../close-validation/runner.js';
import { getCiDelivery } from '../../config/ci.js';
import { resolveConfig } from '../../config-resolver.js';
import { surfaceInbox } from '../../coordination/lifecycle.js';
import { gh as defaultGh } from '../../gh-exec.js';
import { getStoryBranch, gitSpawn, gitSync } from '../../git-utils.js';
import { Logger } from '../../Logger.js';
import {
  resolveWorkerEffort,
  resolveWorkerModel,
  resolveWorkerTokens,
} from '../../observability/close-telemetry.js';
import { createProvider } from '../../provider-factory.js';
import { flipLabelAndNotify } from '../../single-story/story-merged-notify.js';
import { WorktreeManager } from '../../worktree-manager.js';
import { runCodeReview as runCodeReviewDefault } from '../code-review.js';
import { readCreditTimings } from '../handoff-state.js';
import { resolveOperatorFromCandidates } from '../lease-guard-shared.js';
import { resolveRunScopedConfig } from '../run-scoped-config.js';
import {
  acquireStoryLease,
  releaseStoryLease,
} from '../single-story-lease-guard.js';
import { createStoryProgress } from '../story-progress.js';
import { publishStagePhase } from '../story-stage-publish.js';
import { createPhaseTimer } from './phase-timer.js';
import { parsePrNumber } from './phases/code-review.js';
import { runConfirmMergePhase } from './phases/confirm-merge.js';
import {
  finishDeferred,
  finishWithMergeWait,
  finishWithoutMergeWait,
  reportOperatorMergeSkip,
  resolveAutoMergeOutcome,
} from './phases/finish.js';
import { runGraphqlPreflight } from './phases/graphql-preflight.js';
import { openAndReviewPr } from './phases/open-pr.js';
import { parseCloseOptions, resolveWaitForMerge } from './phases/options.js';
import { runPrePushPhases } from './phases/pre-push.js';
import { pickHeadPullRequest } from './phases/pull-request.js';
import { reconcileDoneLabel } from './phases/reconcile-done.js';
import { resolveStoryWorktree } from './phases/worktree-restore.js';
import {
  alreadyClosedResult,
  closeEnvelopeGates,
  preflightBlockedResult,
} from './result.js';
import { discardHeldReview } from './review-overlap.js';

const progress = Logger.createProgress('single-story-close', { stderr: true });

/**
 * Re-affirm the Story lease before any write; normally `already-held`, since
 * only the post-land tail releases it. No steal; no operator handle skips it.
 */
async function acquireLease({ storyId }, deps) {
  const operator = resolveOperatorFromCandidates({
    candidates: [deps.config?.github?.operatorHandle],
  });
  if (operator === null) {
    progress(
      'LEASE',
      `⚠️ Story #${storyId} lease not taken: github.operatorHandle is unset.`,
    );
    return null;
  }
  const lease = await deps.acquireLease({
    provider: deps.provider,
    storyId,
    config: deps.config,
    operator,
  });
  progress(
    'LEASE',
    `🔒 Story #${storyId} lease ${lease.reason} (owner=@${lease.owner}).`,
  );
  return lease;
}

/**
 * Tests mock these at their module URLs and re-import only this module, so
 * they are bound here and handed to the phases rather than imported there.
 */
const MODULE_SEAMS = Object.freeze({
  runCloseValidation,
  buildDefaultGates,
  git: Object.freeze({ gitSpawn, gitSync }),
  runConfirmMergePhase,
});

/**
 * An injected double wins, else the real one; an absent optional seam stays
 * `undefined` so its phase applies its own default.
 *
 * @param {{ cwd: string }} options
 * @param {object} injected
 * @returns {object}
 */
function resolveCloseDeps(options, injected) {
  const config = injected.injectedConfig || resolveConfig({ cwd: options.cwd });
  return {
    ...MODULE_SEAMS,
    config,
    provider: injected.injectedProvider || createProvider(config),
    notify: injected.injectedNotify,
    sync: injected.injectedSync,
    runCodeReview: injected.injectedRunCodeReview ?? runCodeReviewDefault,
    readReviewHistory: injected.injectedReadReviewHistory,
    gh: injected.injectedGh,
    gitSpawn: injected.injectedGitSpawn,
    acquireLease: injected.injectedAcquireLease ?? acquireStoryLease,
    releaseLease: injected.injectedReleaseLease ?? releaseStoryLease,
    graphqlProbe: injected.injectedGraphqlProbe,
    sleep: injected.injectedSleep,
    runPostLandTail: injected.injectedRunPostLandTail,
    coordination: injected.injectedCoordination,
  };
}

function assertStoryId(options) {
  if (!options.storyId) {
    throw new Error(
      'Usage: node single-story-close.js --story <STORY_ID> [--cwd <main-repo>] [--skip-validation] [--skip-sync] [--no-auto-merge] [--wait-merge|--no-wait-merge] [--max-wait-seconds <n>] [--merge-watch-mode <sync|async>] [--rerun-advisory <n>] [--override-review-block <reason>] [--worker-tokens <n>] [--worker-model <model>] [--worker-effort <level>]',
    );
  }
}

function tagCloseError(err, { phaseTimer, phase, observedGates }) {
  if (!err || typeof err !== 'object') return;
  err.closePhaseDurations = phaseTimer.finish();
  if (!err.closePhase) err.closePhase = phase;
  if (!err.closeGates && observedGates) err.closeGates = observedGates;
}

export async function runSingleStoryClose({
  storyId: storyIdParam,
  cwd: cwdParam,
  skipValidation: skipValidationParam,
  skipSync: skipSyncParam,
  noAutoMerge: noAutoMergeParam,
  waitForMerge: waitForMergeParam,
  noWaitForMerge: noWaitForMergeParam,
  maxWaitSeconds: maxWaitSecondsParam,
  mergeWatchMode: mergeWatchModeParam,
  rerunAdvisory: rerunAdvisoryParam,
  overrideReviewBlock: overrideReviewBlockParam,
  workerTokens: workerTokensParam,
  workerModel: workerModelParam,
  workerEffort: workerEffortParam,
  ...injected
} = {}) {
  const options = parseCloseOptions({
    storyIdParam,
    cwdParam,
    skipValidationParam,
    skipSyncParam,
    noAutoMergeParam,
    waitForMergeParam,
    noWaitForMergeParam,
    maxWaitSecondsParam,
    mergeWatchModeParam,
    rerunAdvisoryParam,
    overrideReviewBlockParam,
    workerTokensParam,
    workerModelParam,
    workerEffortParam,
  });
  assertStoryId(options);

  // The runner keeps THROWING; it only tags the error with its phase and the
  // gates it observed (null until validation reports), and the CLI boundary
  // builds the `failed` envelope from those tags.
  let phase = 'init';
  let observedGates = null;
  const phaseTimer = createPhaseTimer();
  // Inert until the config resolves; no phase is entered before then.
  let storyProgress = { phase() {}, prNumber() {} };
  const setPhase = (next) => {
    phase = next;
    phaseTimer.enter(next);
    storyProgress.phase(next);
  };
  const setObservedGates = (gates) => {
    observedGates = gates;
  };
  try {
    const startedAtMs = Date.now();
    const deps = resolveCloseDeps(options, injected);
    storyProgress = createStoryProgress({
      storyId: options.storyId,
      stage: 'close',
      config: deps.config,
    });
    return await runClosePipeline(
      {
        options,
        setPhase,
        setObservedGates,
        phaseTimer,
        startedAtMs,
        recordPrNumber: storyProgress.prNumber,
      },
      deps,
    );
  } catch (err) {
    tagCloseError(err, { phaseTimer, phase, observedGates });
    throw err;
  }
}

async function loadStoryPhase(ctx, deps) {
  progress('INIT', `Closing standalone Story #${ctx.storyId}...`);
  ctx.story = await deps.provider.getTicket(ctx.storyId);
  if (ctx.story.state !== 'closed') {
    await acquireLease(ctx, deps);
    return null;
  }
  await reconcileDoneLabel(ctx, deps, progress);
  return await alreadyClosedResult(
    ctx.storyId,
    ctx.story.stateReason,
    deps.config,
    ctx.worker,
  );
}

/** One cheap GraphQL read here beats the gate chain plus a push. */
async function graphqlPreflightPhase(ctx, deps) {
  const preflight = await runGraphqlPreflight({
    storyId: ctx.storyId,
    provider: deps.provider,
    progress,
    ghFacade: deps.gh,
    probe: deps.graphqlProbe,
  });
  if (!preflight) return null;
  return await preflightBlockedResult({
    storyId: ctx.storyId,
    preflight,
    config: deps.config,
    startedAtMs: ctx.startedAtMs,
    worker: ctx.worker,
  });
}

/**
 * The base the run was SEEDED from (init receipt); throws before any merge
 * when it disagrees with current config. Also the Story worktree every later
 * phase runs in — recreated before any git operation when it is missing.
 */
async function resolveBasePhase(ctx, deps) {
  const { values, confirmed } = await resolveRunScopedConfig({
    storyId: ctx.storyId,
    config: deps.config,
    progress,
  });
  ctx.baseBranch = values.baseBranch;
  ctx.baseConfirmed = confirmed;
  ctx.worktreePath = await resolveCloseWorktree(ctx, deps);
  return null;
}

/** Every pertinent coordination event since the Story started; advisory. */
async function coordinationPhase(ctx, deps) {
  ctx.coordination = await surfaceInbox({
    storyId: ctx.storyId,
    config: deps.config,
    provider: deps.provider,
    cwd: ctx.worktreePath ?? ctx.options.cwd,
    mode: 'since-start',
    ...deps.coordination,
  });
  return null;
}

/** First SHA of a `show-ref` / `ls-remote` line; `''` on an empty read. */
function firstSha(stdout) {
  return String(stdout ?? '')
    .trim()
    .split(/\s+/)[0];
}

/**
 * Tip SHAs of the surviving story refs (local, then origin). Only
 * `ls-remote`'s "no such ref" (exit 2) proves the remote gone; any other
 * failure yields `''`, which matches no PR head.
 */
function survivingStoryHeads(ctx) {
  const cwd = ctx.options.cwd;
  const heads = [];
  const local = gitSpawn(
    cwd,
    'show-ref',
    '--verify',
    `refs/heads/${ctx.storyBranch}`,
  );
  if (local.status === 0) heads.push(firstSha(local.stdout));
  const remote = gitSpawn(
    cwd,
    'ls-remote',
    '--exit-code',
    '--heads',
    'origin',
    ctx.storyBranch,
  );
  if (remote.status !== 2)
    heads.push(remote.status === 0 ? firstSha(remote.stdout) : '');
  return heads;
}

/**
 * The Story's PR, when it already merged and nothing newer is in flight. A
 * surviving branch is not evidence of unlanded work (the land tail's reap may
 * be pending or failed), but a surviving tip past the merged PR's head is: it
 * takes the normal path. An OPEN PR on the head wins (a re-delivery), as
 * `ensurePullRequestWith` decides. Any read failure reads as "not merged".
 *
 * @returns {Promise<{ prUrl: string, prNumber: number|null, mergedAt: string }|null>}
 */
async function findLandedPr(ctx, deps) {
  try {
    const rows = await (deps.gh ?? defaultGh).pr.list(
      ['--head', ctx.storyBranch, '--state', 'all'],
      ['url', 'state', 'mergedAt', 'headRefOid'],
    );
    const head = pickHeadPullRequest(rows);
    if (head?.state !== 'MERGED') return null;
    const row = rows.find((r) => String(r?.url ?? '').trim() === head.url);
    const landed = survivingStoryHeads(ctx).every(
      (sha) => sha === row.headRefOid,
    );
    return landed
      ? {
          prUrl: head.url,
          prNumber: parsePrNumber(head.url),
          mergedAt: row.mergedAt ?? 'an unknown time',
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * A head whose PR already merged short-circuits to the confirm before any
 * worktree restore; otherwise a missing worktree is recreated.
 */
async function resolveCloseWorktree(ctx, deps) {
  ctx.landedPr = await findLandedPr(ctx, deps);
  if (ctx.landedPr) {
    ctx.recordPrNumber(ctx.landedPr.prNumber);
    return null;
  }
  return await resolveStoryWorktree({
    cwd: ctx.options.cwd,
    config: deps.config,
    storyId: ctx.storyId,
    storyBranch: ctx.storyBranch,
    progress,
    gitSpawn,
    WorktreeManager,
  });
}

/** A landed PR has nothing left to validate, push or open. */
function unlessLanded(phase, onLanded) {
  return (ctx, deps) => (ctx.landedPr ? onLanded(ctx) : phase(ctx, deps));
}

function landedPrePush(ctx) {
  progress(
    'INIT',
    `⏭  PR ${ctx.landedPr.prUrl} already merged at ${ctx.landedPr.mergedAt} — skipping validation, sync and push.`,
  );
  ctx.options = { ...ctx.options, skipValidation: true, skipSync: true };
  ctx.prePush = {
    validationGates: null,
    lockWait: null,
    suiteTimings: null,
    pending: false,
    coverageDeferred: null,
  };
  return null;
}

function landedPr(ctx) {
  ctx.pr = {
    ...ctx.landedPr,
    alreadyMerged: true,
    reviewOverride: null,
    reviewSkipped: true,
  };
  return null;
}

async function prePushPhase(ctx, deps) {
  ctx.prePush = await runPrePushPhases(ctx, deps);
  if (!ctx.prePush.pending) return null;
  discardHeldReview(ctx.heldReview, 'validation pending', progress);
  return await finishDeferred(ctx.prePush.lockWait, {
    storyId: ctx.storyId,
    storyBranch: ctx.storyBranch,
    baseBranch: ctx.baseBranch,
    config: deps.config,
    startedAtMs: ctx.startedAtMs,
    phaseTimer: ctx.phaseTimer,
    worker: ctx.worker,
    coordination: ctx.coordination,
  });
}

async function openPrPhase(ctx, deps) {
  ctx.pr = await openAndReviewPr(ctx, deps);
  return null;
}

/**
 * No lease release here: only the post-land tail releases it. The Story
 * worktree is still live at the arm, and that is safe: a `gh pr merge
 * --delete-branch` whose only failure is the LOCAL delete of a branch the
 * worktree holds is classified `localCleanupDeferred` (`LOCAL_CLEANUP_FAILURE`
 * in `phases/auto-merge.js`), and the tail reaps the worktree, then the ref.
 */
async function armPhase(ctx, deps) {
  ctx.setPhase('auto-merge');
  const ciDelivery = getCiDelivery(deps.config);
  const { prUrl, prNumber, alreadyMerged } = ctx.pr;
  ctx.arm = await resolveAutoMergeOutcome({
    alreadyMerged,
    cwd: ctx.options.cwd,
    prNumber,
    prUrl,
    noAutoMerge: ctx.options.noAutoMerge,
    autoMergePolicy: ciDelivery.autoMerge,
    blockOnAdvisoryFailure: ciDelivery.blockOnAdvisoryFailure,
    advisoryAllowlist: ciDelivery.advisoryAllowlist,
    gh: deps.gh,
    progress,
  });
  await flipLabelAndNotify({
    provider: deps.provider,
    notifyFn: deps.notify,
    storyId: ctx.storyId,
    story: ctx.story,
    prUrl,
    autoMergeEnabled: ctx.arm.autoMergeEnabled,
    autoMergeReason: ctx.arm.autoMergeReason,
    config: deps.config,
    progress,
  });
  return null;
}

function buildPrContext(ctx, deps) {
  const { options, arm } = ctx;
  return {
    storyId: ctx.storyId,
    storyBranch: ctx.storyBranch,
    baseBranch: ctx.baseBranch,
    prNumber: ctx.pr.prNumber,
    prUrl: ctx.pr.prUrl,
    autoMergeEnabled: arm.autoMergeEnabled,
    autoMergeReason: arm.autoMergeReason,
    armTransient: arm.armTransient === true,
    advisoryGate: arm.advisoryGate,
    worktreePath: ctx.worktreePath,
    localCleanupDeferred: arm.localCleanupDeferred,
    directMerged: arm.directMerged,
    config: deps.config,
    startedAtMs: ctx.startedAtMs,
    phaseTimer: ctx.phaseTimer,
    worker: ctx.worker,
    lockWait: ctx.prePush.lockWait,
    baseSync: ctx.baseSync?.decision ?? null,
    pushOutcome: ctx.pr.pushOutcome ?? null,
    revalidation: ctx.prePush.revalidation,
    suiteTimings: envelopeSuiteTimings(ctx, deps),
    coordination: ctx.coordination,
    gates: closeEnvelopeGates(
      options,
      ctx.prePush.validationGates,
      ctx.pr.reviewOverride,
      ctx.pr.reviewDegradations,
      { reviewSkipped: ctx.pr.reviewSkipped === true },
    ),
  };
}

/**
 * The suite close spawned (`source: 'close'`), else — when its gates ran and
 * honoured the handoff's credit — the credited run's figures.
 */
function envelopeSuiteTimings(ctx, deps) {
  const { validationGates, suiteTimings } = ctx.prePush;
  if (suiteTimings || !validationGates) return suiteTimings;
  const credit = readCreditTimings(ctx.storyId, deps.config);
  return credit && sourcedTimings(credit, 'credited-run');
}

function decideWaitForMerge(ctx, deps) {
  const { options, arm } = ctx;
  const decision = resolveWaitForMerge({
    waitForMergeExplicit: options.waitForMergeExplicit,
    noWaitForMerge: options.noWaitForMerge,
    config: deps.config,
    autoMergeReason: arm.autoMergeReason,
  });
  reportOperatorMergeSkip({
    waitForMergeReason: decision.reason,
    autoMergeReason: arm.autoMergeReason,
    storyId: ctx.storyId,
    waitForMergeExplicit: options.waitForMergeExplicit,
  });
  return decision;
}

/** Wait-for-merge needs the arm outcome, so it is resolved here. */
async function finishPhase(ctx, deps) {
  const { options } = ctx;
  const { waitForMerge, reason } = decideWaitForMerge(ctx, deps);
  const prCtx = buildPrContext(ctx, deps);
  if (!waitForMerge) {
    return await finishWithoutMergeWait(prCtx, reason);
  }
  return await finishWithMergeWait(prCtx, {
    cwd: options.cwd,
    provider: deps.provider,
    maxWaitSeconds: options.maxWaitSeconds,
    mergeWatchMode: options.mergeWatchMode,
    rerunAdvisory: options.rerunAdvisory,
    setPhase: ctx.setPhase,
    injectedGh: deps.gh,
    injectedNotify: deps.notify,
    runConfirmMergePhase: deps.runConfirmMergePhase,
    releaseLease: deps.releaseLease,
  });
}

/** Each phase extends the shared context; a non-null return ends the run. */
const CLOSE_PIPELINE = Object.freeze([
  publishStagePhase('close'),
  loadStoryPhase,
  graphqlPreflightPhase,
  resolveBasePhase,
  coordinationPhase,
  unlessLanded(prePushPhase, landedPrePush),
  unlessLanded(openPrPhase, landedPr),
  armPhase,
  finishPhase,
]);

/**
 * @param {object} run
 * @param {object} deps
 * @returns {Promise<{ success: boolean, result: object, terminal: object }>}
 */
async function runClosePipeline(run, deps) {
  const ctx = {
    ...run,
    storyId: run.options.storyId,
    storyBranch: getStoryBranch(run.options.storyId),
    worker: {
      workerTokens: resolveWorkerTokens(run.options.workerTokens),
      workerModel: resolveWorkerModel(run.options.workerModel),
      workerEffort: resolveWorkerEffort(run.options.workerEffort),
    },
  };
  for (const phase of CLOSE_PIPELINE) {
    const ending = await phase(ctx, deps);
    if (ending) return ending;
  }
}
