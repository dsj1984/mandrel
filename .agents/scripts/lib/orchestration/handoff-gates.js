/**
 * handoff-gates.js — the handoff's view of close's own gate list, so argv,
 * env and evidence keys never drift from close.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  deferCoverage,
  deferralEnvelope,
} from '../coverage-deferral.js';
import { quoteFailureRows } from '../failure-rows.js';
import {
  assertCleanTree,
  hashCommandConfig,
  recordPass,
  treeFingerprint,
} from '../validation-evidence.js';

const EVIDENCE_GATE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'evidence-gate.js',
);

function closeGates(ctx) {
  return buildDefaultGates({
    config: ctx.config,
    baseBranch: ctx.baseBranch,
    baselineRef: ctx.baselineRef,
    cwd: ctx.cwd,
    evidenceCwd: ctx.evidenceCwd,
    storyId: ctx.storyId,
    packageScripts: ctx.scripts,
    presentBaselines: ctx.presentBaselines,
    getChangedFilesImpl: ctx.getChangedFilesFn,
    gitSpawnImpl: ctx.git,
  });
}

/** Gates whose credit outlives a baselines-only commit the handoff makes. */
const CARRYABLE_GATES = new Set(['typecheck', 'lint', 'format']);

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

/** A lint whose argv close never narrows to the changed files. */
function isWholeTreeLint(gate, run) {
  return (
    gate.name === 'lint' &&
    !gate.changedFileScope &&
    run.cmd === gate.cmd &&
    run.args.length === gate.args.length &&
    run.args.every((arg, i) => arg === gate.args[i])
  );
}

/** Close's artifact-free baseline compare, as a preflight check. */
export function baselineComparePreflight(ctx) {
  return closeGates(ctx)
    .filter((g) => g.name === BASELINES_GATE_NAMES.independent && !g.skip)
    .map((gate) => ({
      key: gate.name,
      label: describeGate(gate),
      cmd: gate.cmd,
      args: gate.args,
      env: gate.env,
      closeGate: gate,
    }));
}

/**
 * Deposit the compare as close's gate at HEAD, once it passed.
 * `kinds` names the rows it read, so a commit that moves one voids it.
 *
 * @param {Array<{ closeGate?: object }>} checks the preflight's checks.
 */
export function recordCompareCredit(ctx, checks) {
  const gate = checks.find((c) => c.closeGate)?.closeGate;
  if (!gate) return;
  const { name, cmd, args } = gate;
  ctx.state.preflightCredits[name] = carryCredit(ctx, name, {
    configHash: hashCommandConfig({ cmd, args, cwd: ctx.cwd }),
    kinds: gateKinds(gate).split(','),
  });
}

/**
 * Close's preflight entries wrapped in `evidence-gate.js` with the argv close
 * executes; a disabled or scoped-out gate deposits nothing.
 */
export function creditedPreflight(ctx) {
  const checks = [];
  for (const gate of closeGates(ctx).filter((g) =>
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
      tolerateNoFilesProcessed: run.tolerateNoFilesProcessed,
      wholeTree: isWholeTreeLint(gate, run),
      ...(gate.name === 'format' ? { hint: gate.hint } : {}),
    });
  }
  return checks;
}

/**
 * Record a passed carryable check's credit, hashed as close hashes it.
 */
export function recordPreflightCredit(ctx, check) {
  if (!CARRYABLE_GATES.has(check.key)) return;
  ctx.state.preflightCredits[check.key] = creditOf(ctx, check);
}

const creditOf = (ctx, check) => ({
  head: ctx.head,
  configHash: hashCommandConfig({ ...check.deposit, cwd: ctx.cwd }),
});

/** Re-key one credit onto the seated HEAD; best-effort, like close's rerun. */
export function carryCredit(ctx, gateName, credit) {
  try {
    assertCleanTree(ctx.cwd, ctx.git);
    recordPass(
      {
        storyId: ctx.storyId,
        gateName,
        sha: ctx.head,
        configHash: credit.configHash,
        inputFingerprint: treeFingerprint(ctx.cwd, ctx.git),
      },
      { cwd: ctx.evidenceCwd, standalone: true },
    );
    return { ...credit, head: ctx.head };
  } catch (err) {
    ctx.progress(
      'seat',
      `⚠️ ${gateName} credit not carried: ${err?.message ?? err}`,
    );
    return credit;
  }
}

/**
 * `format`'s argv names the changed files, so a commit of baseline files gives
 * close a new one to look up. A preflight that was clean with no format credit
 * found no file to format, which is a pass too.
 */
function carryFormat(ctx, priorHead) {
  const { preflightCredits: credits = {}, preflightHead } = ctx.state;
  if ((credits.format?.head ?? preflightHead) !== priorHead) return;
  try {
    const check = creditedPreflight(ctx).find((c) => c.key === 'format');
    if (!check) return;
    const credit = { ...creditOf(ctx, check), head: priorHead };
    credits.format = carryCredit(ctx, 'format', credit);
  } catch (err) {
    ctx.progress('seat', `⚠️ format credit not carried: ${err?.message ?? err}`);
  }
}

/** @param {string[]} movedKinds baseline kinds the commit since rewrote. */
export function carryPreflightCredits(ctx, priorHead, movedKinds) {
  carryFormat(ctx, priorHead);
  const credits = ctx.state.preflightCredits ?? {};
  const readMoved = ({ kinds = [] }) =>
    kinds.some((kind) => movedKinds.includes(kind));
  for (const [gateName, credit] of Object.entries(credits)) {
    if (gateName === 'format') continue;
    if (credit?.head === priorHead && !readMoved(credit)) {
      credits[gateName] = carryCredit(ctx, gateName, credit);
    }
  }
}

/**
 * @param {{ head: string, state: { coverageDeferredHead?: string } }} ctx
 */
export function isCoverageDeferred(ctx) {
  return Boolean(ctx.head) && ctx.state.coverageDeferredHead === ctx.head;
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
    deferCoverage(ctx.state, ctx.head, COVERAGE_DEFERRED_REASONS.overBudget);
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
  if (!isCoverageDeferred(ctx)) return {};
  return { coverage: deferralEnvelope(ctx.state.coverageDeferredReason) };
}

/**
 * A real credit ends a deferral; the seat it skipped CRAP on is re-opened,
 * so the captured HEAD still seats its CRAP rows.
 *
 * @param {{ coverageDeferredHead?: string, seatHead?: string }} state
 */
export function clearCoverageDeferral(state) {
  if (state.coverageDeferredHead === undefined) return;
  delete state.coverageDeferredHead;
  delete state.coverageDeferredReason;
  delete state.seatHead;
}

/** A seat commit keeps a deferral its parent HEAD held. */
export function carryCoverageDeferral(state, priorHead, head) {
  if (state.coverageDeferredHead === priorHead) {
    state.coverageDeferredHead = head;
  }
}

/** Post-capture re-scores until the run is credited or deferred at HEAD. */
export function postCaptureSettled(ctx) {
  return ctx.state.creditHead === ctx.head || isCoverageDeferred(ctx);
}

/** Seat kinds that read the coverage artifact, which a deferral never writes. */
const ARTIFACT_SEATS = new Set(['crap', 'coverage']);

export function seatableKinds(ctx, kinds) {
  const deferred = isCoverageDeferred(ctx);
  return kinds.filter((kind) => !deferred || !ARTIFACT_SEATS.has(kind));
}

/**
 * The coverage-reading half of close's list: `quality-preview-crap` (capture
 * depositor only) and the baselines entries that read the artifact, none
 * after a deferral. The artifact-free compare runs at preflight.
 */
function postCaptureGates(ctx) {
  const names = new Set(Object.values(BASELINES_GATE_NAMES));
  if (ctx.depositor === 'coverage-capture') {
    names.add(QUALITY_PREVIEW_CRAP_GATE);
  }
  const keep = postCaptureFilter(names, isCoverageDeferred(ctx));
  return closeGates(ctx).filter(keep);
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
  return {
    gate: gate.name,
    finding: `${describeGate(gate)} finding (exit ${res.status})${quoteFailureRows(res.output)} — fix and commit, then re-run`,
    evidencePath: res.evidencePath,
  };
}

export async function scorePostCapture(ctx, run) {
  const gates = postCaptureGates(ctx);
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
  return { gates, failures };
}
