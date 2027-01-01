#!/usr/bin/env node

/**
 * story-handoff.js — the story-worker's whole post-implementation tail in one
 * command: Story body, light-scope and app checks → merge origin/<base> →
 * preflight (lint + quality-preview + baselined ratchets) → lowered baselines
 * banked → the Story's scoped verify[] entries → the one credited run → `--seat-missing` baseline seating →
 * push + remote-ref check → held Story-scope review. Prints one JSON envelope on stdout.
 * Close runs the same sequence in process for a branch no `ready` run covers.
 *
 * Exit 0 `ready` (hand off) · 2 `fix-required` (fix, commit, re-run; labels
 * untouched) · 1 `blocked` (flips agent::blocked + posts friction) or a usage
 * error. Idempotent: a re-run over unchanged content spawns no check, seats
 * nothing, pushes nothing and recomputes no review. A run on a new commit takes
 * off the agent::blocked an earlier run set for `review-cap`. Never runs close,
 * opens a PR, or writes any other label.
 *
 * @see .agents/scripts/lib/orchestration/story-handoff.js
 */

import { parseStoryCwdArgv } from './lib/cli-args.js';
import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { parseAppCheck } from './lib/orchestration/story-handoff/app-check.js';
import { runStoryHandoff } from './lib/orchestration/story-handoff.js';
import { createProvider } from './lib/provider-factory.js';
import { computeStoryReviewDeposit } from './story-review-compute.js';

const USAGE = {
  invocation:
    'node .agents/scripts/story-handoff.js --story <id> [--cwd <workCwd>] [--app-check checked|not-possible --app-evidence "<text>"] [--report-all]',
  summary:
    'Check, push and review a committed Story branch, and print one JSON envelope: ready (exit 0), fix-required (exit 2) or blocked (exit 1). It is the only place the gates run, so do not run them first. Safe to run again: a check that already passed over the same content is not repeated.',
  flags: [
    ['--story <id>', 'Story issue number; the branch is story-<id>.'],
    ['--cwd <path>', "The Story's worktree (default: the current directory)."],
    [
      '--app-check <status>',
      '`checked` or `not-possible`. Required when the project ships .claude/skills/verify/SKILL.md, has a web surface and the change touches it: follow that skill for the changed screens and fix what fails first. The answer is kept until a changed screen file changes again.',
    ],
    [
      '--app-evidence <text>',
      'What was opened and seen, or why the app check was not possible. Goes with --app-check.',
    ],
    [
      '--report-all',
      'List every finding in one fix-required envelope and stop: no suite, no review, no commit, no push.',
    ],
  ],
  notes: [
    `Exit codes, and what to do:
  0  ready         The branch is pushed and reviewed. Hand off, or close the Story.
  2  fix-required  Labels are untouched. Fix what cause, detail and findings[] name, commit, and run the same command again. evidencePath is the log.
  1  blocked       agent::blocked is set and a friction comment names the reason. Run nextCommand when the envelope carries one, not the handoff again; else an operator clears it and re-runs, except for review-cap below. A usage error also exits 1.
 79  The GitHub rate limit stopped the run. Run it again after the reset it names.`,
    `Causes with a remedy of their own:
  base-merge-conflict   git merge origin/<base> in the worktree, resolve, commit.
  base-branch-changed   The config names another base branch than the one the Story started from: restore it, or run init again.
  app-check             Pass the two --app flags above.
  test-weakening        Restore the test, or put this line in a commit body: Test-weakening: <path> — <reason>
  verify                Fix each entry; one that cannot pass for a reason outside the change takes this line in a commit body: Verify-waiver: <command> — <reason>
  crap-floor            Lower the complexity, or run again at the same HEAD to accept the rise.
  review-critical       Fix each open CRITICAL; an unmet acceptance[] item is one.
  lock-wait-expired     Another full suite holds the host: run it again.
  review-cap (blocked)  The finding is right: commit a fix and run again, which moves the Story back to agent::executing first. The finding is wrong: an operator overrides it with single-story-close.js --override-review-block "<reason>". A block anyone else set stays.
  light-scope (blocked) The change outgrew the light path: run nextCommand, /mandrel-plan <id>.`,
    'It can take longer than a foreground command may: run it in the background with an explicit timeout and wait for its completion. A lost envelope is the envelope field of temp/orchestration/story-handoff-<id>.json.',
    'sessionTitle is present when this run set agent::blocked or took it off: the title for the new state, { title, apply: true }, or null with delivery.routing.sessionTitles false.',
    'How each step works: .agents/workflows/helpers/deliver-reference.md, section "How the handoff works".',
  ],
};

/**
 * @param {{
 *   resolveConfigImpl?: typeof resolveConfig,
 *   runHandoffImpl?: typeof runStoryHandoff,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 *   cwd?: string,
 * }} [deps]
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
export async function runStoryHandoffCli(
  argv = process.argv.slice(2),
  deps = {},
) {
  const {
    resolveConfigImpl = resolveConfig,
    runHandoffImpl = runStoryHandoff,
    stdout = process.stdout,
    stderr = process.stderr,
    cwd: defaultCwd = process.cwd(),
  } = deps;
  const { storyId, cwd } = parseStoryCwdArgv(argv);
  if (!storyId) {
    throw new Error(
      'story-handoff: --story <id> is required (a positive integer).',
    );
  }
  const workCwd = cwd ?? defaultCwd;
  const config = resolveConfigImpl({ cwd: workCwd });
  const outcome = await runHandoffImpl(
    {
      storyId,
      cwd: workCwd,
      config,
      reportAll: argv.includes('--report-all'),
      appCheck: parseAppCheck(argv),
    },
    {
      computeReview: computeStoryReviewDeposit,
      createProviderFn: createProvider,
      progress: (tag, msg) => stderr.write(`[story-handoff] [${tag}] ${msg}\n`),
    },
  );
  stdout.write(`${JSON.stringify(outcome.envelope, null, 2)}\n`);
  return outcome;
}

async function main() {
  const { exitCode } = await runStoryHandoffCli();
  return exitCode;
}

runAsCli(import.meta.url, main, {
  source: 'story-handoff',
  ownsRateLimit: true,
  propagateExitCode: true,
  errorPrefix: '[story-handoff] ❌ Fatal error',
  usage: USAGE,
});
