#!/usr/bin/env node

/**
 * single-story-close.js — close a Story against the base branch: base-sync,
 * the handoff when no `ready` one covers the branch, push, PR, Story-scope review, arm auto-merge, flip to
 * `agent::closing`, reap the worktree, then (by default) wait for the merge.
 * The arm and the wait are skipped when the operator owns the merge
 * (`--no-wait-merge`, `--no-auto-merge`, `autoMerge: "strict"`); an arm
 * FAILURE still waits and
 * blocks, keeping the must-land contract.
 *
 * Every invocation emits ONE terminal envelope, carrying the
 * `sessionTitle` for its status; the exit code mirrors its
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
import { printOwnUsage } from './lib/observability/gh-usage.js';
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
import { CLOSE_FLAGS } from './lib/orchestration/single-story-close/phases/options.js';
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

runAsCli(import.meta.url, () => main().finally(printOwnUsage), {
  source: 'single-story-close',
  ownsRateLimit: true,
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/single-story-close.js --story <id> [--cwd <main-repo>] [options]',
    summary:
      'Run the whole delivery tail for one Story — base sync, branch check, push, PR to the base branch, merge wait, agent::done flip — and emit the terminal envelope.',
    flags: CLOSE_FLAGS,
    notes: [
      'Exit codes:\n  0  landed\n  1  blocked or failed\n  3  pending (resumable — run the envelope’s nextCommand)',
      `Pipeline, in order:
  0. Early merged-PR probe: a merged PR whose head every surviving branch tip equals short-circuits to the land tail, before any sync or gate.
  1. Base sync: git fetch origin <base>, then git merge --no-edit origin/<base> in the worktree, so the checked tree is the pushed tree. A no-op, fast-forward or clean merge proceeds. A conflict on a confirmed base aborts the merge, posts friction listing the files, and ends failed at base-sync with labels unchanged; so does a failed fetch (with its stderr). A missing merge driver, a conflict on an unconfirmed base or any other merge failure blocks as base-sync-refused (recovery: operator, agent::blocked).
  2. Branch check: no gate starts here when a handoff ended ready over the content now on the branch, for the same base branch and gate settings (.agentrc.local.json included), nor when step 1 merged the base without a conflict into such content and the base has a required check: every gate then reads deferred and the revalidation field names the checks that take over, or says why the branch was checked again. Otherwise close runs story-handoff.js itself, in this process and in the Story worktree under its own .agentrc.json, and goes on when it is ready. A handoff that is not ends close the same way: an expired full-suite lock wait is pending (run close again); anything the branch must fix is failed at close-validation, naming every finding and the handoff command, the app check’s flags included (close takes none); a block is blocked (review-cap, review-no-verdict, base-sync-refused, or handoff-blocked for the rest), with the next command the handoff named. --skip-validation skips the whole step.
  3. Push story-<id>. pushOutcome reads pushed, or skipped-already-at-head when origin already held the tip (no git push, no pre-push); --skip-validation, an unreadable tip or a failed ls-remote always pushes. Unless --skip-validation, the push carries MANDREL_HANDOFF_STEP=push, on which a pre-push hook may exit early.
  4. Open (or reuse) the PR story-<id> → <base> carrying Closes #<id> and each delivery.pullRequest.bodyTrailers git trailer (the last branch commit carrying it wins), and arm native auto-merge (--auto --squash --delete-branch) unless --no-auto-merge or ci.autoMerge "strict". An arm failure is non-fatal.
  5. Flip agent::closing and leave the issue open; agent::done follows only a confirmed merge.
  6. Leave the worktree: only the post-land tail reaps it (tail.worktreeReap, before tail.refCleanup; reapOnSuccess: false keeps it). A missing worktree is recreated from story-<id> before the first git operation, here and in the --wait resume, never falling back to the main checkout.
  7. Release the lease only after the merge is confirmed (a no-op when the operator no longer holds it); every other ending keeps it and the next close re-affirms it. A failed release is logged and reported as leaseReleased.`,
      'Merge wait: a DIRTY PR is merged with origin/<base> in the worktree in the same poll (baseline-only conflicts auto-resolve) and pushed with hooks, spending one BEHIND update attempt; a conflict, other sync failure or spent budget posts friction and ends failed at base-sync naming the files and the worktree. A PR a new head disarmed is re-armed once per head SHA, only when close armed it — never under --no-auto-merge or strict, nor when the CI digest recorded a red at that head.',
    ],
  },
});
