/**
 * handoff-gates.js — the gate list as the handoff's steps: what preflight
 * spawns, what scores the coverage artifact, how a coverage deferral changes
 * both, and each gate's outcome for the terminal envelope.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveTestGateArgv } from '../close-validation/commands.js';
import {
  BASELINES_GATE_NAMES,
  buildDefaultGates,
  OVER_BUDGET_BLOCK_HINT,
  overBudgetPolicy,
  QUALITY_PREVIEW_CRAP_GATE,
} from '../close-validation/gates.js';
import { getPostSeatChecks } from '../config/handoff.js';
import { COVERAGE_OVER_BUDGET_EXIT_CODE } from '../coverage-capture.js';
import {
  COVERAGE_DEFERRED_REASONS,
  deferralEnvelope,
  SUITE_GATE_NAMES,
} from '../coverage-deferral.js';
import { quoteFailureRows } from '../failure-rows.js';
import {
  assertCleanTree,
  digestFor,
  recordPass,
} from '../validation-evidence.js';
import {
  commandOf,
  recordResult,
  resultOf,
  settingsCommandOf,
} from './story-handoff/results.js';

const EVIDENCE_GATE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'evidence-gate.js',
);

function gateList(ctx) {
  return buildDefaultGates({
    config: ctx.config,
    baseBranch: ctx.baseBranch,
    baselineRef: ctx.baselineRef,
    cwd: ctx.cwd,
    packageScripts: ctx.scripts,
    presentBaselines: ctx.presentBaselines,
    getChangedFilesImpl: ctx.getChangedFilesFn,
  });
}

/**
 * With `postSeatChecks` declared, `lint` runs bare: its credit is held until
 * those checks pass at HEAD (story-handoff's `releaseHeldLint`).
 */
function holdsLint(ctx, gate) {
  return gate.name === 'lint' && getPostSeatChecks(ctx.config).length > 0;
}

function preflightArgv(ctx, gate, run) {
  if (ctx.reportAll || holdsLint(ctx, gate)) {
    return { cmd: run.cmd, args: run.args, held: true };
  }
  return {
    cmd: 'node',
    args: [
      EVIDENCE_GATE,
      '--standalone',
      '--scope-id',
      String(ctx.storyId),
      '--gate',
      gate.name,
      '--worktree',
      ctx.cwd,
      '--cwd',
      ctx.evidenceCwd,
      '--',
      run.cmd,
      ...run.args,
    ],
  };
}

/** A lint whose argv is never narrowed to the changed files. */
function isWholeTreeLint(gate, run) {
  return (
    gate.name === 'lint' &&
    !gate.changedFileScope &&
    run.cmd === gate.cmd &&
    run.args.length === gate.args.length &&
    run.args.every((arg, i) => arg === gate.args[i])
  );
}

/** The artifact-free baseline compare, as a preflight check. */
export function baselineComparePreflight(ctx) {
  return gateList(ctx)
    .filter((g) => g.name === BASELINES_GATE_NAMES.independent && !g.skip)
    .map((gate) => ({
      key: gate.name,
      label: describeGate(gate),
      cmd: gate.cmd,
      args: gate.args,
      env: gate.env,
      hint: gate.hint,
      command: settingsCommandOf(ctx, gate),
    }));
}

/**
 * Typecheck, lint and format wrapped in `evidence-gate.js`, so a project's
 * push hook can replay each pass; a disabled or scoped-out gate deposits
 * nothing.
 */
export function creditedPreflight(ctx) {
  const checks = [];
  for (const gate of gateList(ctx).filter((g) =>
    ['typecheck', 'lint', 'format'].includes(g.name),
  )) {
    const run = ctx.scopeGate({
      gate,
      spawnCwd: ctx.cwd,
      log: (m) => ctx.progress('preflight', m),
    });
    if (run.skip) continue;
    checks.push({
      key: gate.name,
      ...preflightArgv(ctx, gate, run),
      deposit: { cmd: run.cmd, args: run.args },
      // The gate's own argv: which files `format` is handed follows from the
      // content its result is stored under.
      command: commandOf(ctx, gate),
      tolerateNoFilesProcessed: run.tolerateNoFilesProcessed,
      wholeTree: isWholeTreeLint(gate, run),
      ...(gate.name === 'format' ? { hint: gate.hint } : {}),
    });
  }
  return checks;
}

/** Record a held lint for the push hooks, once every post-seat check passed. */
export function releaseHeldLint(ctx) {
  const held = ctx.state.results.lint;
  const digest = digestFor('lint', ctx.digests);
  if (ctx.reportAll || !held?.held || held.digest !== digest) return;
  delete held.held;
  try {
    assertCleanTree(ctx.cwd, ctx.git);
    recordPass(
      {
        storyId: ctx.storyId,
        gateName: 'lint',
        digest,
        configHash: held.command,
      },
      { cwd: ctx.evidenceCwd, standalone: true },
    );
  } catch (err) {
    ctx.progress('seat', `⚠️ lint pass not recorded: ${err?.message ?? err}`);
  }
}

/** What the credited run spends: the capture, or the `test` command itself. */
const creditCommand = (ctx) =>
  ctx.depositor === 'coverage-capture'
    ? settingsCommandOf(ctx, { cmd: ctx.depositor })
    : commandOf(ctx, resolveTestGateArgv(ctx.config));

/** The credited run's result over this content: a credit or a deferral. */
const suiteResult = (ctx) => resultOf(ctx, ctx.depositor, creditCommand(ctx));

export function isCredited(ctx) {
  const result = suiteResult(ctx);
  return Boolean(result) && !result.deferred;
}

/** A new suite result leaves the artifact to be scored again. */
function recordSuite(ctx, data) {
  recordResult(ctx, ctx.depositor, creditCommand(ctx), data);
  delete ctx.state.results['post-capture'];
}

/** @param {{ lockWait: object|null, suiteTimings: object|null, spawns: object[] }} timings */
export const recordCredit = (ctx, timings) => recordSuite(ctx, timings);

/** @param {string} reason one of `COVERAGE_DEFERRED_REASONS`. */
export const deferCoverage = (ctx, reason) =>
  recordSuite(ctx, { deferred: reason });

export function isCoverageDeferred(ctx) {
  return Boolean(suiteResult(ctx)?.deferred);
}

export function isOverBudgetExit(status) {
  return status === COVERAGE_OVER_BUDGET_EXIT_CODE;
}

/**
 * An over-budget depositor's step result: deferred to CI (no credit, the
 * coverage-reading gates skipped) or `blocked`, by `coverage.onOverBudget`.
 */
export function settleOverBudget(ctx, name, extra) {
  const exit = `exit ${COVERAGE_OVER_BUDGET_EXIT_CODE}`;
  if (overBudgetPolicy(ctx.config) === 'defer-to-ci') {
    deferCoverage(ctx, COVERAGE_DEFERRED_REASONS.overBudget);
    return {
      name,
      outcome: 'deferred',
      detail: `coverage deferred to CI (${exit}, onOverBudget: defer-to-ci) — no suite ran and no credit was deposited`,
      ...extra,
    };
  }
  return {
    name,
    outcome: 'failed',
    detail: `${ctx.depositor} over budget (${exit}) under delivery.quality.gates.coverage.onOverBudget: block`,
    reason: OVER_BUDGET_BLOCK_HINT,
    cause: 'capture-over-budget',
    stop: 'blocked',
    ...extra,
  };
}

export function coverageEnvelope(ctx) {
  const reason = suiteResult(ctx)?.deferred;
  return reason ? { coverage: deferralEnvelope(reason) } : {};
}

/**
 * Each gate's outcome in a `ready` run, by name, for the terminal envelope. A
 * suite left to CI is `deferred`; a disabled gate, and one that reads the
 * coverage artifact where none was scored, is `skipped`.
 *
 * @returns {Record<string, 'passed'|'skipped'|'deferred'>}
 */
export function gateOutcomes(ctx) {
  const deferred = isCoverageDeferred(ctx);
  const scored = new Set(postCaptureGates(ctx).map((g) => g.name));
  const outcome = (gate) => {
    if (gate.skip) return 'skipped';
    if (deferred && SUITE_GATE_NAMES.has(gate.name)) return 'deferred';
    const unscored = gate.readsCoverageArtifact && !scored.has(gate.name);
    return unscored ? 'skipped' : 'passed';
  };
  return Object.fromEntries(gateList(ctx).map((g) => [g.name, outcome(g)]));
}

/** Seat kinds that read the coverage artifact, which a deferral never writes. */
const ARTIFACT_SEATS = new Set(['crap', 'coverage']);

export function seatableKinds(ctx, kinds) {
  const deferred = isCoverageDeferred(ctx);
  return kinds.filter((kind) => !deferred || !ARTIFACT_SEATS.has(kind));
}

/**
 * The coverage-reading half of the list: `quality-preview-crap` (capture
 * depositor only) and the baselines entries that read the artifact, none
 * after a deferral. The artifact-free compare runs at preflight.
 */
export function postCaptureGates(ctx) {
  const names = new Set(Object.values(BASELINES_GATE_NAMES));
  if (ctx.depositor === 'coverage-capture') {
    names.add(QUALITY_PREVIEW_CRAP_GATE);
  }
  const keep = postCaptureFilter(names, isCoverageDeferred(ctx));
  return gateList(ctx).filter(keep);
}

function postCaptureFilter(names, deferred) {
  return (g) =>
    names.has(g.name) && !g.skip && !deferred && g.readsCoverageArtifact;
}

/** The kinds a baselines entry scores; `null` without `--gate` (every kind). */
function gateKinds(gate) {
  const i = gate.args.indexOf('--gate');
  return i === -1 ? null : gate.args[i + 1];
}

function describeGate(gate) {
  const kinds = gateKinds(gate);
  return kinds ? `${gate.name} (kinds: ${kinds})` : gate.name;
}

function failure(gate, res) {
  const hint = gate.hint ? `. ${gate.hint}` : '';
  return {
    gate: gate.name,
    finding: `${describeGate(gate)} finding (exit ${res.status})${quoteFailureRows(res.output)} — fix and commit, then re-run${hint}`,
    evidencePath: res.evidencePath,
  };
}

/** @param {import('../close-validation/gates.js').Gate[]} gates */
export async function scorePostCapture(ctx, gates, run) {
  const failures = [];
  for (const gate of gates) {
    const env = gate.env ? { ...ctx.env, ...gate.env } : undefined;
    const res = await run(
      `post-capture-${gate.name}`,
      gate.cmd,
      gate.args,
      env,
    );
    if (res.status !== 0) failures.push(failure(gate, res));
  }
  return failures;
}
