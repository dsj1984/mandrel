#!/usr/bin/env node

/**
 * single-story-confirm-merge.js — the post-merge half of close: auto-merge
 * lands asynchronously after close exits, so this confirms the PR merged and
 * flips `agent::closing → agent::done`. An unmerged PR leaves the Story at
 * `agent::closing` (re-run later). Idempotent.
 *
 * Usage:
 *   node single-story-confirm-merge.js --story <STORY_ID> [--pr <n>] [--wait]
 *                                      [--max-wait-seconds <n>]
 *                                      [--cwd <main-repo>]
 *
 * Exit codes: 0 ok (merged, pending, or noop), 1 error.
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
import { getStoryBranch } from './lib/git-utils.js';
import { Logger } from './lib/Logger.js';
import { emitTerminalFriction } from './lib/observability/runtime-friction.js';
import { recordStoryOutcome } from './lib/observability/story-outcome.js';
import { emitTerseResult } from './lib/observability/terse-result.js';
import { probeCloseArtifacts } from './lib/orchestration/deliver-recover.js';
import { MERGE_WAIT_GH_TIMEOUT_MS } from './lib/orchestration/merge-poll.js';
import { closeArmedPr } from './lib/orchestration/single-story-close/phases/auto-merge.js';
import { parsePrNumber } from './lib/orchestration/single-story-close/phases/code-review.js';
import { runConfirmMergePhase as defaultRunConfirmMergePhase } from './lib/orchestration/single-story-close/phases/confirm-merge.js';
import { resolveMergeWaitConfig } from './lib/orchestration/single-story-close/phases/merge-wait-decision.js';
import { assertNoRetiredFlags } from './lib/orchestration/single-story-close/phases/options.js';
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
import { publishDeliveryStage } from './lib/orchestration/story-stage-publish.js';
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
  // Resume the bounded wait; without it the CLI probes once.
  wait: { type: 'boolean' },
  'max-wait-seconds': { type: 'string' },
  cwd: { type: 'string' },
});

/** @returns {number|undefined} */
function positiveIntOrUndefined(value) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The close's vocabulary is validated first, so a malformed close flag fails
 * `init` with the close's own message.
 *
 * @param {string[]} fullArgv
 * @returns {object}
 */
function parseConfirmMergeArgv(fullArgv) {
  const argv = fullArgv.slice(2);
  assertNoRetiredFlags(argv);
  parseSprintArgs(fullArgv);
  const { values } = parseStandardCliArgs({
    argv,
    extras: CONFIRM_MERGE_FLAGS,
  });
  return {
    storyId: values.storyId,
    cwd: values.cwd,
    pr: values.pr,
    wait: values.wait,
    maxWaitSeconds: positiveIntOrUndefined(values.maxWaitSeconds),
  };
}

/**
 * `--state all` because a merged PR is no longer open.
 *
 * @param {{ storyBranch: string, gh: object }} args
 * @returns {Promise<number|null>}
 */
export async function resolvePrNumber({ storyBranch, gh }) {
  try {
    const rows = await gh.pr.list(
      ['--head', storyBranch, '--state', 'all'],
      ['number', 'url'],
    );
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0];
    if (Number.isInteger(row?.number) && row.number > 0) return row.number;
    return parsePrNumber(String(row?.url ?? ''));
  } catch (err) {
    Logger.warn(
      `[single-story-confirm-merge] ⚠️ \`gh pr list\` probe failed: ${err?.message ?? err}`,
    );
    return null;
  }
}

/**
 * The friction emit is awaited because `runAsCli` exits via `process.exit`
 * as soon as `main` resolves.
 */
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
  terminal.sessionTitle = closeTitle(config, terminal);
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

/**
 * done/noop → landed; flip-failed → pending (re-run this command, labels
 * untouched); pr-not-merged → blocked; a red CI ratchet → blocked
 * (`ci-ratchet-red`, operator); otherwise pending.
 */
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

async function resolveConfirmPrNumber({ pr, storyBranch, gh }) {
  let prNumber = Number.parseInt(String(pr ?? ''), 10);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    prNumber = await resolvePrNumber({ storyBranch, gh });
  }
  return Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
}

function elapsedSeconds(ctx) {
  return Math.round((Date.now() - ctx.startedAtMs) / 1000);
}

async function confirmWithoutPr(ctx) {
  progress(
    'CONFIRM',
    `⚠️ No PR found for ${ctx.storyBranch}; cannot confirm merge. Story stays at agent::closing.`,
  );
  const noPr = {
    storyId: ctx.storyId,
    standalone: true,
    action: 'pending',
    reason: 'no-pr',
    merged: false,
  };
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
 * `--wait` runs the SAME phase as close so the cumulative budget give-up
 * (the only path to `merge.unlanded` / `agent::blocked`) is reachable from a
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
  const waitOutcome = await ctx.runConfirmMergePhaseFn({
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
      ctx.maxWaitSeconds ?? resolveMergeWaitConfig(ctx.config).maxBudgetSeconds,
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
  return await logConfirmResult(
    { ...confirmation, standalone: true, tail },
    terminal,
    ctx,
  );
}

/** Reads no argv: `main()` parses it and passes the values in. */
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
  runConfirmMergePhaseFn = defaultRunConfirmMergePhase,
  resolveWorktreeFn = resolveStoryWorktree,
  readCloseEnvelopeFn = probeCloseArtifacts,
} = {}) {
  if (!storyId) {
    throw new Error(USAGE);
  }
  const startedAtMs = Date.now();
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
    maxWaitSeconds,
    injectedNotify,
    injectedReadPrMergeState,
    runConfirmMergePhaseFn,
    resolveWorktreeFn,
    readCloseEnvelopeFn,
  };

  progress('INIT', `Confirming merge for standalone Story #${storyId}...`);

  const prNumber = await resolveConfirmPrNumber({
    pr,
    storyBranch,
    gh: ctx.gh,
  });
  await publishDeliveryStage({
    provider: ctx.provider,
    storyId,
    stage: 'merge',
    prNumber,
  });
  if (prNumber == null) return await confirmWithoutPr(ctx);
  const withPr = { ...ctx, prNumber };
  return wait ? await resumeMergeWait(withPr) : await probeMergeOnce(withPr);
}

/**
 * The crash path's config, read only for the session-title opt-out; an
 * unreadable config titles by the defaults.
 *
 * @param {string} [cwd]
 * @returns {object | null}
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
 *
 * @returns {Promise<number>}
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

/**
 * Exit code comes from the envelope's status; `runAsCli` answers `--help`.
 *
 * @param {string[]} fullArgv
 * @returns {Promise<number>}
 */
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
