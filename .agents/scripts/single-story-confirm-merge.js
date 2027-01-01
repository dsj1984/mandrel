#!/usr/bin/env node

/**
 * single-story-confirm-merge.js — the post-merge half of close: auto-merge
 * lands asynchronously after close exits, so this confirms the PR merged and
 * flips `agent::closing → agent::done`. An unmerged PR leaves the Story at
 * `agent::closing` (re-run later). Idempotent.
 *
 * @see .agents/workflows/helpers/deliver-story.md
 */

import path from 'node:path';
import { parseStandardCliArgs } from './lib/cli/standard-args.js';
import { parseSprintArgs, parseSprintArgsTolerant } from './lib/cli-args.js';
import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { formatCliError } from './lib/error-redactor.js';
import { createGh } from './lib/gh-exec.js';
import { findPrimaryLimit, rethrowPrimaryLimit } from './lib/gh-rate-limit.js';
import { getStoryBranch } from './lib/git-utils.js';
import { Logger } from './lib/Logger.js';
import { emitTerminalFriction } from './lib/observability/runtime-friction.js';
import { recordStoryOutcome } from './lib/observability/story-outcome.js';
import { emitTerseResult } from './lib/observability/terse-result.js';
import { isClaimed, readBlocked } from './lib/orchestration/block-claim.js';
import { probeCloseArtifacts } from './lib/orchestration/deliver-recover.js';
import { MERGE_WAIT_GH_TIMEOUT_MS } from './lib/orchestration/merge-poll.js';
import { boundedLookup } from './lib/orchestration/run-session-title.js';
import { closeArmedPr } from './lib/orchestration/single-story-close/phases/auto-merge.js';
import { runConfirmMergePhase as defaultRunConfirmMergePhase } from './lib/orchestration/single-story-close/phases/confirm-merge.js';
import { resolveMergeWaitConfig } from './lib/orchestration/single-story-close/phases/merge-wait-decision.js';
import { runThroughLimits } from './lib/orchestration/single-story-close/phases/merge-wait-pause.js';
import { runPostLandTail } from './lib/orchestration/single-story-close/phases/post-land.js';
import { resolveStoryWorktree } from './lib/orchestration/single-story-close/phases/worktree-restore.js';
import { closeTitle } from './lib/orchestration/single-story-close/result.js';
import {
  buildTerminalEnvelope,
  emitTerminalEnvelope,
  exitCodeForTerminal,
  NEXT_COMMANDS,
  terminalFromWaitOutcome,
} from './lib/orchestration/story-deliver-terminal.js';
import { resolveStoryHeadPr } from './lib/orchestration/story-head-pr.js';
import {
  STATE_LABELS,
  transitionTicketState,
} from './lib/orchestration/ticketing.js';
import { PROJECT_ROOT } from './lib/project-root.js';
import { createProvider } from './lib/provider-factory.js';
import { confirmAndLand } from './lib/single-story/confirm-and-land.js';

const progress = Logger.createProgress('single-story-confirm-merge', {
  stderr: true,
});

/**
 * Pass as `tool` on every friction emit: `emitTerminalFriction` defaults to
 * the close CLI's name and would misattribute the record.
 */
const CLI_SOURCE = 'single-story-confirm-merge';

/**
 * Time-boxed: this is a background resume surface with no host tool ceiling,
 * so a hung `gh` call would strand the resume.
 */
const defaultGh = createGh(undefined, { timeoutMs: MERGE_WAIT_GH_TIMEOUT_MS });

const USAGE =
  'Usage: node single-story-confirm-merge.js --story <STORY_ID> [--pr <n>] [--wait] ' +
  '[--max-wait-seconds <n>] [--cwd <main-repo>]\n\n' +
  '  --wait              resume the bounded merge wait instead of probing once\n' +
  '  --max-wait-seconds  per-invocation wait bound override, threaded to\n' +
  '                      resolveMergeWaitConfig exactly as the close does (wins\n' +
  '                      over delivery.mergeWatch.maxWaitSeconds and the async\n' +
  '                      probe-window cap; only meaningful with --wait). Unset,\n' +
  '                      --wait runs for the remaining cumulative budget';

const CONFIRM_MERGE_FLAGS = Object.freeze({
  pr: { type: 'string' },
  wait: { type: 'boolean' },
  'max-wait-seconds': { type: 'string' },
  cwd: { type: 'string' },
});

function positiveIntOrUndefined(value) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The close's vocabulary is validated first, so a malformed close flag fails
 * `init` with the close's own message.
 */
function parseConfirmMergeArgv(fullArgv) {
  const argv = fullArgv.slice(2);
  parseSprintArgs(fullArgv);
  const { values } = parseStandardCliArgs({
    argv,
    extras: CONFIRM_MERGE_FLAGS,
  });
  // The standard parser accepts it; ignoring it would confirm for real.
  if (values.dryRun) {
    throw new Error('unknown flag --dry-run. Nothing was changed.');
  }
  return {
    storyId: values.storyId,
    cwd: values.cwd,
    pr: values.pr,
    wait: values.wait,
    maxWaitSeconds: positiveIntOrUndefined(values.maxWaitSeconds),
  };
}

/**
 * The PR a confirm should read: the open one, the one that landed the current
 * branch tip, or a closed one. An older delivery's merged PR is never it.
 * Throws only on a used-up rate limit: read as "no PR", it would send the
 * caller to recovery.
 *
 * @param {{ storyBranch: string, gh: object, cwd: string, gitSpawnFn?: Function }} args
 */
export async function resolvePrNumber({ storyBranch, gh, cwd, gitSpawnFn }) {
  try {
    const head = await resolveStoryHeadPr({
      gh,
      storyBranch,
      cwd,
      gitSpawnFn,
      fields: ['number'],
    });
    if (head.kind !== 'superseded' && head.kind !== 'unknown') {
      return head.number ?? null;
    }
    const why =
      head.detail === undefined
        ? `${storyBranch} has commits it does not contain`
        : `could not read ${head.detail}`;
    Logger.warn(
      `[single-story-confirm-merge] ⚠️ PR #${head.number} is MERGED but not taken as this Story's landing: ${why}. Pass --pr ${head.number} to confirm it anyway.`,
    );
    return head.closed?.number ?? null;
  } catch (err) {
    rethrowPrimaryLimit(err);
    Logger.warn(
      `[single-story-confirm-merge] ⚠️ \`gh pr list\` probe failed: ${err?.message ?? err}`,
    );
    return null;
  }
}

/**
 * No phase here hands back the Story title, so a due one is read, bounded;
 * a failed read leaves the id alone.
 */
async function confirmTitle(terminal, { config, provider }) {
  if (!closeTitle(config, terminal)) return null;
  const ticketTitle = await boundedLookup(
    async () => (await provider.getTicket(terminal.storyId))?.title,
  );
  return closeTitle(config, terminal, ticketTitle);
}

async function logConfirmResult(result, terminal, { config, provider }) {
  emitTerseResult({
    label: 'CONFIRM MERGE RESULT',
    result,
    scope: result?.storyId,
    summary: {
      storyId: result?.storyId,
      action: result?.action,
      reason: result?.reason,
      status: terminal?.status,
    },
  });
  terminal.sessionTitle = await confirmTitle(terminal, { config, provider });
  emitTerminalEnvelope(terminal, { config });
  await emitTerminalFriction({ envelope: terminal, tool: CLI_SOURCE, config });
  await recordStoryOutcome({
    envelope: terminal,
    result,
    config,
    provider,
    tool: CLI_SOURCE,
  });
  return { success: terminal.status !== 'failed', result, terminal };
}

/** @returns {'MERGED'|'CLOSED'|'OPEN'} */
function confirmPrState(confirmation) {
  if (confirmation.merged) return 'MERGED';
  return confirmation.reason === 'pr-not-merged' ? 'CLOSED' : 'OPEN';
}

/** @returns {{ number: number, state: string }|null} */
function confirmPr(prNumber, confirmation) {
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  return { number: prNumber, state: confirmPrState(confirmation) };
}

function confirmBlocked(blockClass, reason, nextCommand) {
  return {
    status: 'blocked',
    phase: 'confirm-merge',
    blocked: { blockClass, reason, frictionCommentId: null },
    nextCommand,
  };
}

/** A red CI ratchet on a deferred PR: blocked until an operator decides. */
function ratchetBlocked(storyId, { detail }) {
  return confirmBlocked(
    'ci-ratchet-red',
    detail,
    NEXT_COMMANDS.confirmMerge(storyId),
  );
}

function confirmOutcomeFields({ storyId, confirmation, tail }) {
  if (confirmation.action === 'done' || confirmation.action === 'noop') {
    return {
      status: 'landed',
      phase: tail ? 'post-land' : 'done',
      tail,
      nextCommand: null,
    };
  }
  if (confirmation.action === 'flip-failed') {
    return {
      status: 'pending',
      phase: 'confirm-merge',
      pendingReason: confirmation.reason,
      nextCommand: NEXT_COMMANDS.confirmMerge(storyId),
    };
  }
  if (confirmation.action === 'blocked') {
    return ratchetBlocked(storyId, confirmation);
  }
  if (confirmation.reason === 'pr-not-merged') {
    return confirmBlocked(
      'api-race-other',
      'the PR was closed without merging (state=CLOSED)',
      NEXT_COMMANDS.recover(storyId),
    );
  }
  return {
    status: 'pending',
    phase: 'confirm-merge',
    nextCommand:
      confirmation.reason === 'no-pr'
        ? NEXT_COMMANDS.recover(storyId)
        : NEXT_COMMANDS.confirmMerge(storyId),
  };
}

function buildConfirmTerminal({
  storyId,
  storyBranch,
  baseBranch,
  prNumber,
  confirmation,
  tail,
  elapsedSeconds,
}) {
  return buildTerminalEnvelope({
    storyId,
    storyBranch,
    baseBranch,
    pr: confirmPr(prNumber, confirmation),
    elapsedSeconds,
    ...confirmOutcomeFields({ storyId, confirmation, tail }),
  });
}

function pendingResult(storyId, reason) {
  return {
    storyId,
    standalone: true,
    action: 'pending',
    reason,
    merged: false,
  };
}

/**
 * The PR could not be looked up before the rate limit resets: `pending`, with
 * the last close's PR facts carried so a later resume still finds its arm
 * evidence.
 */
async function pendAtRateLimit(ctx, limit) {
  const { storyId, config, wait } = ctx;
  const { envelope } = ctx.readCloseEnvelopeFn({ storyId, config });
  const { resumeLand, confirmMerge } = NEXT_COMMANDS;
  progress('CONFIRM', `⏸  ${limit.message}. Labels unchanged — resumable.`);
  return await logConfirmResult(
    pendingResult(storyId, 'rate-limited'),
    buildTerminalEnvelope({
      storyId,
      storyBranch: ctx.storyBranch,
      baseBranch: ctx.baseBranch,
      status: 'pending',
      phase: 'confirm-merge',
      pr: envelope?.storyId === storyId ? envelope.pr : null,
      pendingReason: limit.message,
      nextCommand: (wait ? resumeLand : confirmMerge)(storyId),
      elapsedSeconds: elapsedSeconds(ctx),
    }),
    ctx,
  );
}

/**
 * `read`, slept through a used-up rate limit under `--wait`. Throws the limit
 * without `--wait`, or when the explicit bound ends before its reset.
 */
function readThroughLimits(ctx, read) {
  if (!ctx.wait) return read();
  const { maxWaitSeconds, startedAtMs } = ctx;
  const deadlineMs = maxWaitSeconds && startedAtMs + maxWaitSeconds * 1000;
  const onPause = (pause) => ctx.pauses.push(pause);
  const wait = { ...ctx.waitClock, progress, deadlineMs, onPause };
  return runThroughLimits(read, wait);
}

/** @returns {Promise<{ prNumber?: number|null, limit?: Error }>} */
async function findConfirmPr(ctx, { pr, gitSpawnFn }) {
  const { storyBranch, gh, cwd } = ctx;
  const read = () =>
    resolveConfirmPrNumber({ pr, storyBranch, gh, cwd, gitSpawnFn });
  try {
    return { prNumber: await readThroughLimits(ctx, read) };
  } catch (err) {
    const limit = findPrimaryLimit(err);
    if (!limit) throw err;
    return { limit };
  }
}

/** What an explicit `--max-wait-seconds` leaves; `undefined` when unset. */
function remainingWaitSeconds(ctx) {
  if (ctx.maxWaitSeconds === undefined) return undefined;
  return Math.max(1, ctx.maxWaitSeconds - elapsedSeconds(ctx));
}

async function resolveConfirmPrNumber({ pr, ...head }) {
  let prNumber = Number.parseInt(String(pr ?? ''), 10);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    prNumber = await resolvePrNumber(head);
  }
  return Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
}

function elapsedSeconds(ctx) {
  const nowMs = (ctx.waitClock.nowMsFn ?? Date.now)();
  return Math.round((nowMs - ctx.startedAtMs) / 1000);
}

async function confirmWithoutPr(ctx) {
  progress(
    'CONFIRM',
    `⚠️ No PR to confirm for ${ctx.storyBranch}; cannot confirm merge. Story stays at agent::closing.`,
  );
  const noPr = pendingResult(ctx.storyId, 'no-pr');
  return await logConfirmResult(
    noPr,
    buildConfirmTerminal({
      storyId: ctx.storyId,
      storyBranch: ctx.storyBranch,
      baseBranch: ctx.baseBranch,
      prNumber: null,
      confirmation: noPr,
      tail: null,
      elapsedSeconds: elapsedSeconds(ctx),
    }),
    ctx,
  );
}

/** Lazy: only a DIRTY sync needs the worktree, never confirming a merge. */
function lazyWaitWorktree({ cwd, config, storyId, storyBranch, ...ctx }) {
  return () =>
    ctx.resolveWorktreeFn({ cwd, config, storyId, storyBranch, progress });
}

/**
 * What the last close recorded about the arm, off its persisted envelope.
 * Only positive evidence that close armed the PR lets the wait re-arm it.
 *
 * @returns {{ armed: boolean, reason: string|null }}
 */
function readCloseArmEvidence({ storyId, config, readCloseEnvelopeFn }) {
  const { envelope } = readCloseEnvelopeFn({ storyId, config });
  const pr = envelope?.storyId === storyId ? envelope.pr : null;
  return { armed: closeArmedPr(pr), reason: pr?.autoMergeReason ?? null };
}

/**
 * Take off the `agent::blocked` the last merge wait set, so a resumed wait
 * reads as landing while it runs. Anyone else's block stays. Best-effort: the
 * wait runs either way, and blocks again on a condition that still holds.
 */
async function releaseOwnMergeBlock(ctx) {
  const { storyId, provider, config } = ctx;
  const { envelope } = ctx.readCloseEnvelopeFn({ storyId, config });
  const block = envelope?.storyId === storyId ? envelope.blocked : null;
  if (!block?.blockEventId || !block.frictionCommentId) return;
  const claim = {
    eventId: block.blockEventId,
    commentId: block.frictionCommentId,
  };
  try {
    if (!(await readBlocked(provider, storyId))) return;
    if (!(await isClaimed(provider, storyId, claim))) {
      progress('CONFIRM', 'agent::blocked stays: someone else has blocked it.');
      return;
    }
    await transitionTicketState(provider, storyId, STATE_LABELS.CLOSING, {
      config,
    });
    progress('CONFIRM', `🏷️  Story #${storyId} resumed → agent::closing`);
  } catch (err) {
    progress(
      'CONFIRM',
      `⚠️ Could not clear agent::blocked: ${err?.message ?? err}`,
    );
  }
}

/**
 * `--wait` runs the SAME phase as close so the cumulative budget give-up
 * (the only path to `agent::blocked`) is reachable from a
 * resume. The budget is anchored at the latest auto-merge arm or head
 * commit, which a resume does not move, so resuming does not restart the
 * clock. This background command has no foreground slot to free, so with no
 * explicit bound it is bounded by the whole budget: the anchored cumulative
 * clock then ends it at the remaining budget, in either merge-watch mode.
 * The Story worktree is resolved (and recreated when missing) exactly as
 * close does, so a DIRTY PR syncs there.
 */
async function resumeMergeWait(ctx) {
  const { storyId, storyBranch, baseBranch, prNumber } = ctx;
  const evidence = readCloseArmEvidence(ctx);
  await releaseOwnMergeBlock(ctx);
  const boundSeconds = remainingWaitSeconds(ctx);
  const waitOutcome = await ctx.runConfirmMergePhaseFn({
    ...ctx.waitClock,
    cwd: ctx.cwd,
    resolveWorktree: lazyWaitWorktree(ctx),
    closeArmed: evidence.armed,
    // `rest-merge-on-green` tells the wait it owns the merge.
    autoMergeReason: evidence.reason,
    storyId,
    storyBranch,
    baseBranch,
    prNumber,
    prUrl: `${storyBranch} PR #${prNumber}`,
    // Enters the wait; re-arming a disarmed PR needs `closeArmed` above.
    autoMergeEnabled: true,
    maxWaitSeconds:
      boundSeconds ?? resolveMergeWaitConfig(ctx.config).maxBudgetSeconds,
    boundIsBudget: boundSeconds === undefined,
    pauses: ctx.pauses,
    provider: ctx.provider,
    config: ctx.config,
    progress,
    injectedGh: ctx.gh,
    injectedNotify: ctx.injectedNotify,
    readPrMergeStateFn: ctx.injectedReadPrMergeState,
  });
  const terminal = terminalFromWaitOutcome({
    waitOutcome,
    storyId,
    storyBranch,
    baseBranch,
    prNumber,
    prUrl: null,
    // Carried forward, so the next resume reads the same evidence.
    autoMergeEnabled: evidence.armed,
    autoMergeReason: evidence.reason,
    // This CLI runs no close gates.
    gates: undefined,
    elapsedSeconds: elapsedSeconds(ctx),
  });
  return await logConfirmResult(
    {
      storyId,
      standalone: true,
      action: waitOutcome.terminal,
      resumed: true,
      tail: waitOutcome.tail ?? null,
    },
    terminal,
    ctx,
  );
}

async function probeMergeOnce(ctx) {
  const { storyId, storyBranch, baseBranch, prNumber, cwd, provider, config } =
    ctx;
  const { confirmation, tail } = await confirmAndLand({
    provider,
    storyId,
    prNumber,
    prUrl: `${storyBranch} PR #${prNumber}`,
    cwd,
    config,
    progress,
    injectedGh: ctx.gh,
    injectedNotify: ctx.injectedNotify,
    readPrMergeStateFn: ctx.injectedReadPrMergeState,
    storyBranch,
    baseBranch,
    // Bound at this module's own import, so a test's module mock reaches it.
    runPostLandTailFn: runPostLandTail,
  });

  const terminal = buildConfirmTerminal({
    storyId,
    storyBranch,
    baseBranch,
    prNumber,
    confirmation,
    tail,
    elapsedSeconds: elapsedSeconds(ctx),
  });
  if (confirmation.action === 'done') {
    progress('DONE', `✅ Story #${storyId} → agent::done (merged).`);
  }
  const { limit: _limit, ...result } = confirmation;
  return await logConfirmResult(
    { ...result, standalone: true, tail },
    terminal,
    ctx,
  );
}

/**
 * @param {{ nowMsFn?: () => number, sleepFn?: Function, randomFn?: () => number }} [args.waitClock]
 *   Test seam for every wait this command makes.
 */
export async function runConfirmMerge({
  storyId,
  cwd,
  pr,
  wait = false,
  maxWaitSeconds,
  injectedProvider,
  injectedConfig,
  injectedGh,
  injectedNotify,
  injectedReadPrMergeState,
  injectedGitSpawn,
  runConfirmMergePhaseFn = defaultRunConfirmMergePhase,
  resolveWorktreeFn = resolveStoryWorktree,
  readCloseEnvelopeFn = probeCloseArtifacts,
  waitClock = {},
} = {}) {
  if (!storyId) {
    throw new Error(USAGE);
  }
  const startedAtMs = (waitClock.nowMsFn ?? Date.now)();
  const resolvedCwd = path.resolve(cwd ?? PROJECT_ROOT);
  const config = injectedConfig || resolveConfig({ cwd: resolvedCwd });
  const storyBranch = getStoryBranch(storyId);
  const ctx = {
    storyId,
    cwd: resolvedCwd,
    startedAtMs,
    config,
    provider: injectedProvider || createProvider(config),
    gh: injectedGh ?? defaultGh,
    storyBranch,
    baseBranch: config.project?.baseBranch ?? 'main',
    wait,
    maxWaitSeconds,
    waitClock,
    pauses: [],
    injectedNotify,
    injectedReadPrMergeState,
    runConfirmMergePhaseFn,
    resolveWorktreeFn,
    readCloseEnvelopeFn,
  };

  progress('INIT', `Confirming merge for standalone Story #${storyId}...`);

  const found = await findConfirmPr(ctx, { pr, gitSpawnFn: injectedGitSpawn });
  if (found.limit) return await pendAtRateLimit(ctx, found.limit);
  const { prNumber } = found;
  if (prNumber == null) return await confirmWithoutPr(ctx);
  const withPr = { ...ctx, prNumber };
  return wait ? await resumeMergeWait(withPr) : await probeMergeOnce(withPr);
}

/**
 * The crash path's config, read only for the session-title opt-out; an
 * unreadable config titles by the defaults.
 */
function crashConfig(cwd) {
  try {
    return resolveConfig(cwd ? { cwd } : undefined);
  } catch {
    return null;
  }
}

/**
 * A throw still emits a `failed` envelope: it is the landing surface's
 * contract.
 */
async function failWithEnvelope(err, phase, fullArgv) {
  // Tolerant parse: a strict one would re-throw an argv rejection here.
  const { args, error: argvError } = parseSprintArgsTolerant(fullArgv);
  const storyId = Number(args.storyId);
  // No story id: nothing to report an envelope about.
  if (!Number.isInteger(storyId) || storyId <= 0) throw err;
  const terminal = buildTerminalEnvelope({
    storyId,
    status: 'failed',
    // An argv rejection precedes every phase.
    phase: argvError ? 'init' : phase,
    failure: { reason: String(err?.message ?? err) },
    nextCommand: NEXT_COMMANDS.recover(storyId),
    elapsedSeconds: 0,
  });
  Logger.error(
    `[single-story-confirm-merge] Fatal error: ${formatCliError(err)}`,
  );
  terminal.sessionTitle = closeTitle(crashConfig(args.cwd), terminal);
  emitTerminalEnvelope(terminal);
  await emitTerminalFriction({ envelope: terminal, tool: CLI_SOURCE });
  await recordStoryOutcome({
    envelope: terminal,
    cwd: args.cwd,
    tool: CLI_SOURCE,
  });
  return exitCodeForTerminal(terminal);
}

/** Exit code comes from the envelope's status; `runAsCli` answers `--help`. */
export async function runConfirmMergeCli(fullArgv) {
  let options;
  try {
    options = parseConfirmMergeArgv(fullArgv);
  } catch (err) {
    return await failWithEnvelope(err, 'init', fullArgv);
  }
  try {
    const outcome = await runConfirmMerge(options);
    return exitCodeForTerminal(outcome?.terminal ?? { status: 'failed' });
  } catch (err) {
    return await failWithEnvelope(err, 'confirm-merge', fullArgv);
  }
}

function main() {
  return runConfirmMergeCli(process.argv);
}

runAsCli(import.meta.url, main, {
  source: CLI_SOURCE,
  ownsRateLimit: true,
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/single-story-confirm-merge.js --story <id> [--pr <n>] [--wait] [--max-wait-seconds <n>] [--cwd <main-repo>]',
    summary:
      'Confirm a Story PR merged and flip the Story to agent::done. With --wait, resumes the bounded merge wait a close handed off.',
    flags: [
      ['--story <id>', 'GitHub issue number of the Story (required).'],
      ['--pr <n>', 'PR number (default: resolved from the Story branch).'],
      ['--wait', 'Resume the bounded merge wait instead of probing once.'],
      ['--max-wait-seconds <n>', 'Per-invocation bound for the --wait path.'],
      [
        '--cwd <main-repo>',
        'Main-repo checkout to run from (default: project root).',
      ],
    ],
  },
});
