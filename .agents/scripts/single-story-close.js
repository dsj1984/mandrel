#!/usr/bin/env node

/**
 * single-story-close.js — close a Story against the base branch: gates,
 * base-sync, push, PR, Story-scope review, arm auto-merge, flip to
 * `agent::closing`, reap the worktree, then (by default) wait for the merge.
 * The wait is skipped when the operator owns the merge (`--no-wait-merge`,
 * `--no-auto-merge`, `autoMerge: "strict"`); an arm FAILURE still waits and
 * blocks, keeping the must-land contract.
 *
 * Usage:
 *   node single-story-close.js --story <STORY_ID> [--cwd <main-repo>]
 *                              [--skip-validation] [--skip-sync]
 *                              [--no-auto-merge]
 *                              [--wait-merge | --no-wait-merge]
 *                              [--merge-watch-mode <sync|async>]
 *                              [--rerun-advisory <n>]
 *                              [--override-review-block <reason>]
 *                              [--worker-tokens <n>]
 *                              [--worker-model <model>]
 *                              [--worker-effort <level>]
 *
 * `--worker-tokens <n>` is the story-worker's host-reported token total,
 * recorded best-effort in the close result's `telemetry` (absent or invalid →
 * `null` plus a warning; never a change of status or exit code).
 * `--worker-model <model>` is the dispatched story-worker's resolved model,
 * which deliver-run renders on every worker-dispatched close
 * (`telemetry.workerModel`; an inline close omits it and records `null`).
 * `--worker-effort <level>` is the per-call effort a resumed story-worker ran
 * at (`telemetry.workerEffort`), rendered beside it when the Story resumed
 * after a prior block.
 * `--override-review-block <reason>` is the audited escape past a code-review
 * CRITICAL blocker (instead of a hand-merge that records no override).
 * `--merge-watch-mode async` is passed per close by the orchestrator, the only
 * party that knows the run has N Stories and a foreground wait is dead time.
 *
 * Every invocation emits ONE terminal envelope, carrying the
 * `sessionTitle` command for its status; the exit code mirrors its
 * status: 0 `landed`; 3 `pending` (resumable — the per-invocation wait
 * expired with the PR healthy, or the operator owns the merge; nothing
 * mutated, run `nextCommand`); 1 `blocked` or `failed`.
 *
 * @see .agents/workflows/helpers/deliver-story.md
 * @see .agents/schemas/story-deliver-terminal.schema.json
 */

import { parseSprintArgsTolerant } from './lib/cli-args.js';
import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { formatCliError } from './lib/error-redactor.js';
import { Logger } from './lib/Logger.js';
import { emitCloseCrashSignals } from './lib/observability/story-outcome.js';
import { resolveRunScopedConfig } from './lib/orchestration/run-scoped-config.js';
import {
  failedTerminalFor,
  gatesForFailedPhase,
} from './lib/orchestration/single-story-close/failed-terminal.js';
import {
  buildSyncFailureCommentBody,
  handleSyncFailure,
} from './lib/orchestration/single-story-close/phases/base-sync.js';
import {
  buildStoryReviewCrossRefBody,
  parsePrNumber,
  runStoryScopeReview,
} from './lib/orchestration/single-story-close/phases/code-review.js';
import { closeTitle } from './lib/orchestration/single-story-close/result.js';
import {
  emitTerminalEnvelope,
  exitCodeForTerminal,
} from './lib/orchestration/story-deliver-terminal.js';

// Pure helpers re-exported as this CLI's public surface; the runner is
// reached only via dynamic import, so this is where they are statically
// visible.
export {
  buildStoryReviewCrossRefBody,
  buildSyncFailureCommentBody,
  gatesForFailedPhase,
  handleSyncFailure,
  parsePrNumber,
  resolveRunScopedConfig,
  runStoryScopeReview,
};

export async function runSingleStoryClose(opts) {
  const { search } = new URL(import.meta.url);
  const mod = await import(
    `./lib/orchestration/single-story-close/runner.js${search}`
  );
  return mod.runSingleStoryClose(opts);
}

/**
 * The crash path's config, read only for the session-title opt-out; an
 * unreadable config titles by the defaults.
 *
 * @returns {object | null}
 */
function crashConfig() {
  try {
    return resolveConfig();
  } catch {
    return null;
  }
}

/**
 * Exit code comes from the envelope's status. The catch parses argv with the
 * non-throwing wrapper: the strict parser may be what just threw, and every
 * invocation must still emit exactly one envelope.
 */
async function main() {
  try {
    const outcome = await runSingleStoryClose();
    return exitCodeForTerminal(outcome?.terminal ?? { status: 'failed' });
  } catch (err) {
    const terminal = failedTerminalFor(err, parseSprintArgsTolerant().args);
    if (!terminal) throw err;
    // Mirrors runAsCli's default error line, which this catch pre-empts.
    Logger.error(`[single-story-close] Fatal error: ${formatCliError(err)}`);
    terminal.sessionTitle = closeTitle(crashConfig(), terminal);
    emitTerminalEnvelope(terminal);
    await emitCloseCrashSignals(terminal);
    return exitCodeForTerminal(terminal);
  }
}

runAsCli(import.meta.url, main, {
  source: 'single-story-close',
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/single-story-close.js --story <id> [--cwd <main-repo>] [options]',
    summary:
      'Run the whole delivery tail for one Story — close gates, base sync, push, PR to the base branch, merge wait, agent::done flip — and emit the terminal envelope.',
    flags: [
      ['--story <id>', 'GitHub issue number of the Story (required).'],
      [
        '--cwd <main-repo>',
        'Main-repo checkout to run from (default: project root).',
      ],
      ['--skip-validation', 'Skip the close-validation gate chain.'],
      ['--skip-sync', 'Skip the base-branch sync phase.'],
      ['--no-auto-merge', 'Open the PR without arming native auto-merge.'],
      ['--wait-merge', 'Force the in-close merge wait.'],
      ['--no-wait-merge', 'Return as soon as the PR is open; do not wait.'],
      ['--max-wait-seconds <n>', 'Per-invocation merge-wait bound.'],
      [
        '--rerun-advisory <n>',
        'How many times this close may re-run a failed ADVISORY (non-required) workflow run before blocking on it. Overrides `delivery.ci.rerunAdvisory` for one invocation; BOTH default to 0, so close spends no CI minutes and issues no GitHub mutation on an advisory red unless you ask. At n > 0 the failed run(s) are re-run within that allowance and the merge wait keeps polling inside its existing budget, landing or blocking on the re-run verdict.',
      ],
      [
        '--merge-watch-mode <sync|async>',
        'Override delivery.mergeWatch.mode for this invocation only. `async` caps the merge wait to a short probe window and returns the resumable `pending` terminal instead of holding the foreground slot — pass it on every close of a multi-Story run. An invalid value exits non-zero before any phase runs.',
      ],
      [
        '--override-review-block <reason>',
        // Must not spell the merge CLI invocation: `check-lifecycle-lint.js`
        // forbids that literal outside `phases/auto-merge.js`.
        'Land despite a Story-scope code-review CRITICAL blocker you have reviewed and judged wrong. The reason is mandatory (≥12 chars) and is recorded on the Story, on the PR, and as a `review-block-overridden` friction signal; the terminal envelope reports `gates.codeReview: "overridden"`. Use this instead of merging the PR by hand with the GitHub CLI — a hand-merge bypasses the gate with no override record, and the land then records it as unreviewed or as a merged CRITICAL.',
      ],
      [
        '--worker-tokens <n>',
        'The story-worker’s host-reported total tokens, recorded in the close result’s `telemetry.workerTokens`. Best-effort: an absent or non-integer value records null with a warning and never changes the status or exit code.',
      ],
      [
        '--worker-model <model>',
        'The dispatched story-worker’s resolved model, recorded in the close result’s `telemetry.workerModel` beside `workerTokens`. deliver-run renders it on every worker-dispatched close (a multi-Story run, or a one-Story resume); an inline close omits it and records null. Best-effort: an invalid value records null with a warning and never changes the status or exit code.',
      ],
      [
        '--worker-effort <level>',
        'The per-call effort (low|medium|high|xhigh|max) the dispatched story-worker ran at, recorded in the close result’s `telemetry.workerEffort` beside `workerModel`. deliver-run renders it when the Story resumed after a prior block; absent, it records null. Best-effort: an invalid value records null with a warning and never changes the status or exit code.',
      ],
    ],
    notes: [
      'Exit codes:\n  0  landed\n  1  blocked or failed\n  3  pending (resumable — run the envelope’s nextCommand)',
      `Pipeline, in order:
  0. Early merged-PR probe: a merged PR whose head every surviving branch tip equals short-circuits to the land tail, before any sync or gate.
  1. Base sync: git fetch origin <base>, then git merge --no-edit origin/<base> in the worktree, so the gated tree is the pushed tree. A no-op, fast-forward or clean merge proceeds. A conflict on a confirmed base aborts the merge, posts friction listing the files, and ends failed at base-sync with labels unchanged; so does a failed fetch (with its stderr). A missing merge driver, a conflict on an unconfirmed base or any other merge failure blocks as base-sync-refused (recovery: operator, agent::blocked).
  2. Gates, cheapest first: typecheck, lint, format and check-baselines-independent in parallel; only once they are green, coverage-capture then check-baselines-coverage. Gate lines go to temp/orchestration/close-gates-<id>.log, with a one-line digest on success and the failed gate’s tail replayed inline; AGENT_LOG_LEVEL=verbose streams them live.
  3. Push story-<id>. pushOutcome reads pushed, or skipped-already-at-head when origin already held the tip (no git push, no pre-push); --skip-validation, an unreadable tip or a failed ls-remote always pushes.
  4. Open (or reuse) the PR story-<id> → <base> carrying Closes #<id> and each delivery.pullRequest.bodyTrailers git trailer (the last branch commit carrying it wins), and arm native auto-merge (--auto --squash --delete-branch) unless --no-auto-merge or ci.autoMerge "strict". An arm failure is non-fatal.
  5. Flip agent::closing and leave the issue open; agent::done follows only a confirmed merge.
  6. Leave the worktree: only the post-land tail reaps it (tail.worktreeReap, before tail.refCleanup; reapOnSuccess: false keeps it). A missing worktree is recreated from story-<id> before the first git operation, here and in the --wait resume, never falling back to the main checkout.
  7. Release the lease only after the merge is confirmed (a no-op when the operator no longer holds it); every other ending keeps it and the next close re-affirms it. A failed release is logged and reported as leaseReleased.`,
      'Merge wait: a DIRTY PR is merged with origin/<base> in the worktree in the same poll (baseline-only conflicts auto-resolve) and pushed with hooks, spending one BEHIND update attempt; a conflict, other sync failure or spent budget posts friction and ends failed at base-sync naming the files and the worktree. A PR a new head disarmed is re-armed once per head SHA, only when close armed it — never under --no-auto-merge or strict, nor when the CI digest recorded a red at that head.',
      'Delta re-credit: when the base sync merged incoming paths, the pre-sync head holds test credit and project.commands.testChanged is set, close runs testChanged (pre-sync head in MANDREL_CHANGED_SINCE, under the full-suite lock) instead of the full suite, logged as "test (delta since <sha12>, <n> incoming path(s))"; green deposits test evidence for the merged tree (scope: delta). An incoming coverage-config or Story file, no credit, no command, or coverage-capture running the suite logs "test delta re-credit not eligible (<reason>)" and runs the full suite.',
    ],
  },
});
