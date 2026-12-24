#!/usr/bin/env node

/**
 * story-handoff.js — the story-worker's whole post-implementation tail in one
 * command: Story body, light-scope and app checks → merge origin/<base> →
 * preflight (lint + quality-preview + baselined ratchets) → lowered baselines
 * banked → the Story's scoped verify[] entries → the one credited run → `--seat-missing` baseline seating →
 * push + remote-ref check → held Story-scope review. Prints one JSON envelope on stdout.
 *
 * Exit 0 `ready` (hand off) · 2 `fix-required` (fix, commit, re-run; labels
 * untouched) · 1 `blocked` (flips agent::blocked + posts friction) or a usage
 * error. Idempotent: a re-run on an unchanged tree spawns no suite, seats
 * nothing, pushes nothing and recomputes no review. Never runs close, opens a
 * PR, or writes any other label.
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
    "Run the story-worker's post-implementation tail — the size check of a light receipt, base merge, preflight, the Story’s verify[] entries, the one credited run, baseline seating, push and the held review that also judges acceptance[] — and print one envelope: ready (exit 0), fix-required (exit 2) or blocked (exit 1).",
  flags: [
    ['--story <id>', 'Story issue number; the branch is story-<id>.'],
    ['--cwd <path>', "The Story's worktree (default: the current directory)."],
    [
      '--app-check <status> --app-evidence <text>',
      'The app check: status `checked` or `not-possible`, with what was opened and seen or why it was not possible. Required, before any other cost, when the project ships .claude/skills/verify/SKILL.md, has a web surface and the change touches it; there is no failed value, since a failure is fixed first. The envelope shows it as appCheck. Never asked for under --report-all.',
    ],
    [
      '--report-all',
      'List every finding from preflight, verify and post-capture in one fix-required envelope: spawns no suite, records no credit, seats, commits and pushes nothing, and runs no review.',
    ],
  ],
  notes: [
    'Exit codes:\n  0  ready — hand off\n  2  fix-required — fix, commit, re-run (labels untouched)\n  1  blocked — agent::blocked + friction comment, or a usage error',
    `Steps, in order (steps[] names each; every spawned child gets MANDREL_HANDOFF_STEP=<step>, layered over any inherited value):
  base-merge         Merge origin/<baseBranch> first. A conflict, failed fetch or missing merge driver stops here.
  seat-static        Prune the CRAP rows of change-set methods that no longer exist (CRAP gate on), committed as "chore(baselines): baseline-refresh: drop rows of removed methods (refs #<id>)".
  restore-banked     Put back the baseline rows and totals an earlier round banked and this one needs again (below); listed only when it had some.
  preflight          Fast lane, then every check (below). Skipped on a re-run at the same HEAD only when fully clean.
  bank-lower-baselines  Commit the baselines this branch lowered (below). Skipped at the HEAD it left.
  verify             Each scoped verify[] entry in the worktree (below). Skipped at the HEAD it passed at.
  credited-run       The one credited suite (deliver-digest.md § 5).
  seat               update-crap-baseline.js --seat-missing (CRAP gate on) and update-coverage-baseline.js --seat-missing (capture depositor with the coverage gate on; never on the test path or under a coverage deferral).
  post-capture       Close’s quality-preview-crap (only when the depositor is coverage-capture) and every registered check-baselines entry, with close’s argv and env (BASELINE_REF); then each delivery.handoff.postSeatChecks entry. Pure scoring: no lock, no suite, no evidence. Skipped at a credited, unchanged HEAD.
  push               Push story-<id> and confirm the remote ref equals HEAD.
  review             Await the held review (below).`,
    'Story body: read once before anything runs; an unreadable one settles fix-required (failedStep precheck, cause story-body), labels untouched.\n\nLight scope: a Story whose body carries the line `<!-- light-receipt -->` (a receipt deliver-light.js opened) has its committed diff, origin/<baseBranch>...story-<id>, measured on every run, right after the branch check and before the app check, the base merge, any check, the review or a push. Over a limit (added implementation lines, churn, implementation files; tests, docs, baselines and lockfiles are exempt from the counts), on a security, billing or data-migration path, or unreadable, it pushes the branch and settles blocked (failedStep precheck, cause light-scope) with nextCommand "/mandrel-plan <id>": run that command, not the handoff again. A failed push changes the message, never the verdict. A branch with nothing committed settles fix-required, labels untouched. A Story without the line is never measured, and --report-all skips the check.\n\nVerify: the scoped verify[] entries run in the worktree after a clean preflight, credential-named variables removed, at most 10 minutes each; a dead test path fails an entry unspawned. A full-suite entry is covered by the credited run and a manual: one is skipped. Every entry runs, and one fix-required (cause verify) names each failure in findings[]. A line `Verify-waiver: <command> — <reason>` anywhere in a branch commit message (indented continuation lines allowed) skips the entry it names; one without a reason waives nothing. The envelope lists the waivers as verifyWaivers and the acceptance check reads each as a claim.\n\nAcceptance check: the held review judges acceptance[] in one fresh read-only call on the review host, once for the whole change however the bug review is chunked. Each unmet criterion is a CRITICAL naming it, then verified, recorded, capped and overridden like any other; it is never class-swept. A missing CLI or verdict is a verdict-missing degradation under delivery.codeReview.onNoVerdict. A changed Story body alone recomputes nothing: the deposit is keyed on the diff.',
    'Credited run: the depositor is the one close registers (resolveCreditedDepositor). With incrementalCoverage.skipWhenUnchanged on and no changed file under crap.targetDirs it is the test depositor for both; with project.commands.testChanged set that runs evidence-gate.js … --gate test --changed-since <merge-base> -- <testChanged> (the merge-base also substituted for a literal $MANDREL_CHANGED_SINCE and set in the env), and a green run credits close’s full-suite test identity with scope: delta. Unset testChanged or an unreadable merge-base falls back to project.commands.test, logging which. An exit 76 from any test form settles by coverage.onOverBudget. Under coverage.suiteOfRecord "ci" the depositor is deferred to CI: no lock, no credit, a Coverage-deferred: marker.',
    'Preflight: the built-in test-weakening scan first (lib/test-weakening.js; no configuration, no off switch): against the origin/<base> merge base, a test file that gains a skip, todo, only or commented-out-test marker (skipped), a test file removed while a source file of its stem remains (deleted), or a test file with fewer assertion calls than at base, less those moved to another changed test file (stripped), is a finding naming the file, the kind and the clearing trailer `Test-weakening: <path> — <reason>` on a branch commit (a declaration without a reason clears nothing); it settles fix-required with cause test-weakening and starts no review. A scan that errors adds a degraded note to the preflight step and never blocks. Then each delivery.handoff.firstChecks entry in config order, then close’s independent check-baselines compare (committed rows, and for duplication a scan of the branch and its merge base), deposited as close’s credit once the whole preflight is clean. A finding there settles fix-required naming the check and quoting its rows, and nothing else starts. A clean fast lane runs close’s typecheck, lint and format (from buildDefaultGates, through evidence-gate.js --standalone --gate <name>, so each pass is close’s credit keyed to the post-merge HEAD and tree; a disabled gate deposits nothing, and format runs close’s changed-file argv), quality-preview.js --changed-since origin/<base> --crap-floor, then check-dead-exports.js (default and --production), check-arch-cycles.js and check-cyclomatic.js — each ratchet only when its committed baseline exists, judged by exit code and its (gate fail) line. Every check runs even after a finding; one fix-required lists each finding in check order (findings[]: { check, detail, evidencePath }; the envelope’s evidencePath is the first). A format finding names project.commands.formatWrite; nothing in the handoff or close reformats a file. A non-ratchet finding quotes at most 10 parsed failure rows (lib/failure-rows.js), falling back to the bare <key> finding text; a ratchet finding names its + / ! rows; a baselines finding names its regressed rows and the kind’s diff-scoped remedy command. The preview never captures.',
    'Preflight lanes: delivery.execution.preflightConcurrency 1 (default) is serial. Above 1, one base lane takes every check in order and up to N-1 admitted lanes take only typecheck, lint and format, admitted through withSuiteAdmission under close’s argv with no wait; a miss (exit 75 or 78) hands the check back to the base lane, records no finding and retires that lane, while a check that throws once admitted fails the step as it would serially; no lane aborts another. The result gains concurrency: { requested, admitted }. Suite admission off (fullSuiteLock: false, MANDREL_FULL_SUITE_LOCK=0) or an inherited suite reservation keeps it serial, naming why.',
    'Ratchet coverage: a ratchet in delivery.quality.ratchets.coveredByLint is skipped (⏭ <key> covered by lint) only once this pass’s whole-tree lint exited 0, run or credited from fresh evidence; a failing lint spawns no covered ratchet, and an absent or changed-file-scoped lint covers nothing. One in coveredByCi (for a ratchet a required CI job runs) never spawns, is reported skipped, never clean, and wins over coveredByLint.',
    'Banked baselines: after a clean preflight one commit, "chore(baselines): baseline-refresh: bank what this branch lowered (refs #<id>)", writes the lower totals of baselines/context-budget.json, drops the rows the branch burnt down in both dead-export baselines and in cyclomatic.json, and lowers the improved cyclomatic ones. It reads the --json reports preflight produced; a ratchet covered by lint or CI is run once here. It adds nothing, raises nothing and writes no value above origin/<base>. A failed check, an unparseable file or an unreadable baseline skips that file by name; a refused commit restores every file and names the hook’s rule; neither stops the handoff. A later round first runs the ratchets whose committed rows are below origin/<base>, before the fast lane, and commits back what the change needs again, up to the base’s value, since lint and CI judge the committed file; preflight reads those same runs. A row worse than the base still fails. --report-all writes nothing, so it may list a row the next run puts back. Close banks nothing: a row it could lower after its own base merge waits for the next handoff.',
    'Credit re-key: close on the handed-off HEAD skips typecheck, lint, format and the independent baseline compare as evidence-match, and a consumer pre-push hook running the same argv through evidence-gate.js --gate typecheck replays the deposit. A baselines-only commit the handoff makes (banked or seated rows) re-keys the lint, typecheck and format records to its HEAD (state preflightCredits), format under the changed-file argv close then builds, and the compare’s unless it moved a kind the compare scored. Any other commit, or a close-time base move, re-runs them, except under the two carry rules. Same tree: once the base merge settles, every result recorded at a commit whose tree equals HEAD’s (preflight, each preflight credit, the verify pass, a held lint, both seats, the banking step, the suite credit and its timings, a coverage deferral, post-capture) is re-keyed to HEAD, credits through evidence, and each step settles skipped with skippedByCredit naming that commit; crapFloorHead and timeoutHead record an acknowledgement and are never re-keyed, and a marker whose commit no longer resolves is left alone. Baselines-only: at preflight start a typecheck credit whose commits since touch only baselines/ carries to HEAD under an unchanged command hash and is not spawned; lint carries the same way only while coveredByLint is empty and no postSeatChecks entry is declared; format and every other check run, and a failed or unreached check always runs. The preflight result lists them under carried, never clean. --report-all re-keys nothing. While any postSeatChecks entry is declared, preflight runs lint bare and holds its credit until every post-seat check passes at HEAD; under a coverage deferral the checks are skipped and the held lint pass is recorded then, so a check that downgrades itself at preflight is not re-asserted on a deferred host (CI must run it).',
    'CRAP floor: with no fresh coverage artifact the preview scores every method at full coverage (CRAP = cyclomatic) and prints one crap-coverage-not-fresh line; it reports only a baselined method whose complexity exceeds its baseline CRAP beyond tolerance, or a new method over newMethodCeiling, as cause crap-floor. Re-running at the same HEAD accepts the rise (state crapFloorHead); a new commit judges it again.',
    'Seating: each seat scores the files changed since the origin/<base> merge-base — after the base merge, the base tip, so a file only the merge brought in is never seated — and writes only rows whose key (path, or path and method for CRAP) is absent; existing rows stay byte-identical even when their scores moved (re-scoring them is a deliberate baseline refresh). It prints seated: N (seated: 0 writes nothing), commits as "chore(baselines): baseline-refresh: seat rows for new methods (refs #<id>)", and skips at an unchanged HEAD. The CRAP and coverage seats refuse unless a coverage-capture stamp is fresh for the tree, and the CRAP seat also needs 100% method resolution; a changed file the artifact did not measure is named, never seated at 0%. Neither capture-stamp digest reads baselines/, so a baseline-JSON-only seat commit leaves the capture credit standing; on the evidence-gate test path, whose credit is keyed on the tree, the seat precedes the suite instead.',
    'Held review: starts once the whole preflight is clean (or earlier, below), before the credited run (and before a test-depositor seat, whose generated-only commit keeps the digest), and is awaited after the push; a matching deposit skips the computation, and reviewMs sits beside suiteTimings. A preflight finding (its fix changes the diff), precheck refusal, unsettled base merge or any stop before preflight starts none. A CRITICAL settles fix-required naming the deposit; on a first run it never cuts preflight short. Class sweep: each CRITICAL still blocking after verification gets one follow-up pass (one call per review chunk) listing every other location of the same defect, added to its instances marked swept, so one fix commit covers the class and a later raise at a swept location is the same finding; at most three classes a run, none without a verifier, and a sweep that errors leaves the finding as it was and records a degradation. One that lands before the credited run stops the handoff there (no seat, no run, no lock, no credit, no push); one that lands mid-run aborts it with SIGTERM (the child frees the full-suite lock), recording no credit and pushing nothing; one after the run settles after the push. Any earlier stop still awaits the review and appends its result to steps[] once, so no provider is orphaned. A review that blocks outranks the first stop; a CRITICAL beside another fixable stop leads it (failedStep review, cause review-critical, with reviewRound set and detail listing the open CRITICALs before "also: <step>: <its finding>"). A review error never blocks. Review-first retry: when the previous run (its state file holds { state, envelope }) stopped on review-critical with preflight passed at that head, the next run merges the base and awaits the held review before the static seat and preflight; still CRITICAL, it settles at once and lists every step it did not run as skipped (review-first retry: held review still CRITICAL); clean, it continues normally and close adopts the deposit. Any other prior stop, no state file, and --report-all run as before. Early start (delivery.handoff.earlyReview, default false): the review starts once the fast lane is clean, beside the remaining preflight checks, when the run is not --report-all, no review deposit exists or the existing one matches the diff, and the probe could size the three-dot diff (one over delivery.codeReview.maxChunkChars starts early too, reviewed in chunks); otherwise it starts after a clean preflight. A fast-lane finding starts none. Preflight always runs to completion; a preflight finding awaits the early review, a CRITICAL leads it under the rule above (the preflight step keeps its findings[]), and a clean or errored review leaves the preflight stop as it is. The run after that combined stop is not a review-first retry: its deposit no longer matches, so the review follows a clean preflight. The review entry in steps[] carries early: true and the signals record reviewEarly: true.',
    'Review cap: a CRITICAL round is a run in story-review-history-<id>.json holding a CRITICAL that is not unverified, ungrounded or overridden; an adopted deposit adds no run, an early review is one recorded run (a round only when it holds a counted CRITICAL, with no discount once the diff changed; a clean one the preflight fix makes stale adds none). The envelope carries reviewRound: { round, cap, persistent, ceiling, stalled, hardStop }, cap being delivery.codeReview.maxRounds (below 1 counts as 1), persistent the most counted runs one still-open CRITICAL survived (at least 1), ceiling 2 × cap, stalled the rounds in which a CRITICAL open before the round was still evidenced, and hardStop 4 × cap. The run that first raises a CRITICAL counts one; a later run counts only when it raised it again at an overlapping location (same id, a shared file within 10 lines) and a verifier vote confirmed it at that head (with no verifier for the review, the re-raise alone counts; an uncertain or errored one still settles fix-required but adds nothing, a refuted one restarts the count and leaves the open list), or a recheck voter confirmed a carried one; a same-id finding elsewhere starts its own count, a carried one whose recheck ended uncertain or errored (an errored voter is retried once) still settles fix-required but adds nothing, and one re-opened after settling fixed or refuted counts from the re-opening run. It settles blocked (cause review-cap) when one CRITICAL survives cap runs, the stalled rounds reach the ceiling, or the CRITICAL rounds reach the hard stop, flipping agent::blocked and posting friction naming the trigger, then each open CRITICAL’s title.',
    'Telemetry: every steps[] entry carries durationMs (the review’s is reviewMs; 0 for a step a review-first retry never ran); a skip reusing a result recorded for this HEAD adds skippedByCredit: true. A stopped envelope names a cause from a closed set beside failedStep; every envelope carries attempt (null on a failed read). After the state write each run appends one record to the Story’s signals.ndjson (phase: handoff, emitter.tool: story-handoff): a retry when refused, a trace when ready; a step that throws settles fix-required with cause other, so both are still written. When either carry rule applied, the envelope gains carry: { reason: same-tree|baselines-only, from, carried } and the record repeats the reason and the carried keys. Details carry step names, durations and the cause, never a file path. lockWait and suiteTimings carry the credited run’s figures (null when it ran no suite). Best-effort: a failed write never changes the status or exit code.',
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
