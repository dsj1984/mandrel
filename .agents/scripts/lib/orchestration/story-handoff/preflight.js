/** The preflight stage: the fast lane, then the credited gates and the ratchets. */

import fs from 'node:fs';
import path from 'node:path';
import { isBiomeNoFilesProcessed } from '../../close-validation/commands.js';
import { BASELINES_GATE_NAMES } from '../../close-validation/gates.js';
import { getFirstChecks } from '../../config/handoff.js';
import { getQuality } from '../../config/quality.js';
import { extractFailureRows, joinFailureRows } from '../../failure-rows.js';
import { STANDALONE_RATCHETS } from '../../standalone-ratchets.js';
import { handoffTestWeakening } from '../../test-weakening.js';
import {
  baselineComparePreflight,
  creditedPreflight,
} from '../handoff-gates.js';
import { acknowledgeCrapFloor } from '../handoff-state.js';
import { runPreflightLanes } from '../preflight-lanes.js';
import { ratchetArgs, runRatchet } from './ratchet-run.js';
import {
  commandOf,
  recordResult,
  resultOf,
  settingsCommandOf,
} from './results.js';
import {
  ensureReview,
  haltSignal,
  startEarlyReview,
  startRetryReview,
} from './review.js';
import {
  creditSkip,
  fixRequired,
  gitLine,
  MAX_OFFENDING_LINES,
  ran,
  runLogged,
  SCRIPTS_DIR,
  SIGNALS,
} from './shared.js';

const NAME = 'preflight';

/**
 * Typecheck, lint and format (deposited), quality-preview, then each ratchet
 * whose baseline is committed. `command` is what a pass is stored under.
 *
 * @returns {Array<{ key: string, cmd: string, args: string[], command: string, gated?: boolean, deposit?: object }>}
 */
function preflightChecks(ctx) {
  return [
    ...creditedPreflight(ctx),
    ownCheck(ctx, 'quality-preview', [
      path.join(SCRIPTS_DIR, 'quality-preview.js'),
      '--changed-since',
      `origin/${ctx.baseBranch}`,
      '--crap-floor',
    ]),
    ...ratchetChecks(ctx),
  ];
}

function ownCheck(ctx, key, args) {
  const spawn = { cmd: 'node', args };
  return { key, ...spawn, command: settingsCommandOf(ctx, spawn) };
}

function ratchetChecks(ctx) {
  const { coveredByLint, coveredByCi } = getQuality(ctx.config).ratchets;
  return STANDALONE_RATCHETS.filter((r) =>
    fs.existsSync(path.join(ctx.cwd, r.baseline)),
  ).map((r) => ({
    ...ownCheck(ctx, r.key, ratchetArgs(r)),
    gated: true,
    ratchet: r,
    coveredByLint: coveredByLint.includes(r.key),
    coveredByCi: coveredByCi.includes(r.key),
  }));
}

/**
 * The fast lane: each `delivery.handoff.firstChecks` entry, then the
 * artifact-free baseline compare.
 */
function fastLaneChecks(ctx) {
  const first = getFirstChecks(ctx.config).map(({ cmd, args }, i) => ({
    key: `first-check-${i + 1}`,
    label: `first check \`${[cmd, ...args].join(' ')}\``,
    cmd,
    args,
    command: commandOf(ctx, { cmd, args }),
  }));
  return [...first, ...baselineComparePreflight(ctx)];
}

/**
 * A ratchet also fails on `(gate fail)`; its finding names the `+`/`!` rows.
 * Any other check quotes the failure rows its output carries.
 *
 * @param {{ key: string, gated?: boolean }} check
 * @param {{ status: number, output: string }} run
 * @returns {string|null} the finding, `null` when the check passed.
 */
function preflightFinding(check, run) {
  const gateFailed = check.gated === true && SIGNALS.gateFail.test(run.output);
  if (run.status === 0 && !gateFailed) return null;
  if (check.tolerateNoFilesProcessed && isBiomeNoFilesProcessed(run.output)) {
    return null;
  }
  const offending = check.gated
    ? run.output
        .split(/\r?\n/)
        .filter((line) => SIGNALS.offending.test(line))
        .slice(0, MAX_OFFENDING_LINES)
    : extractFailureRows(run.output, { max: MAX_OFFENDING_LINES });
  const rows =
    offending.length > 0
      ? `: ${joinFailureRows(offending, offending.dropped)}`
      : '';
  const hint = check.hint ? `. ${check.hint}` : '';
  return `${check.label ?? check.key}${check.gated ? ' ratchet' : ''} finding${rows} — fix and commit, then re-run${hint}`;
}

/** Every check already passed over this content, whatever its command. */
export const preflightProven = (ctx) => resultOf(ctx, NAME, NAME) !== null;

const isProven = (ctx, check) =>
  resultOf(ctx, check.key, check.command) !== null;

/** Nothing would spawn: each check is proven, or a cover speaks for it. */
function nothingToRun(ctx, checks) {
  const lint = checks.find((c) => c.key === 'lint' && c.wholeTree);
  const lintProven = Boolean(lint) && isProven(ctx, lint);
  return (
    preflightProven(ctx) &&
    checks.every(
      (c) =>
        isProven(ctx, c) || c.coveredByCi || (c.coveredByLint && lintProven),
    )
  );
}

/**
 * The fast lane runs first; a finding there settles before any other check
 * (`--report-all` runs on). The rest run serially or over admitted lanes
 * (preflight-lanes.js); one `fix-required` lists every finding in check
 * order. A check that already passed over this content is not spawned. The held
 * review starts once the whole preflight is clean, under
 * `delivery.handoff.earlyReview` once the fast lane is, or beside all of it
 * after a review CRITICAL, whose repeat then stops the check in progress.
 */
export async function stepPreflight(ctx) {
  let fast;
  let rest;
  try {
    fast = fastLaneChecks(ctx);
    rest = preflightChecks(ctx);
  } catch (err) {
    return fixRequired(
      NAME,
      `could not resolve the typecheck/lint/format gates: ${err?.message ?? err}`,
      { cause: 'preflight-unresolved' },
    );
  }
  if (nothingToRun(ctx, [...fast, ...rest])) {
    ensureReview(ctx);
    return creditSkip(NAME, 'preflight already passed over this content');
  }
  startRetryReview(ctx);
  const pass = newPass(ctx, [...fast, ...rest]);
  const first = await runFastLane(ctx, fast, pass);
  const run = await runChecks(ctx, slowChecks(ctx, rest, first), pass);
  run.findings.unshift(...first);
  if (pass.signal.aborted && run.findings.length === 0) return haltedPass(ctx);
  const settled = settlePreflight(ctx, run);
  if (!settled.stop) ensureReview(ctx);
  return settled;
}

/** `lint`: how this pass's lint ended, known at once when it is proven. */
function newPass(ctx, checks) {
  const lint = checks.find((c) => c.key === 'lint');
  return {
    checks,
    lint: lint && isProven(ctx, lint) ? 'passed' : null,
    covered: [],
    ciCovered: [],
    degraded: [],
    proven: [],
    signal: ctx.reviewRetry ? haltSignal(ctx) : new AbortController().signal,
  };
}

const haltedPass = (ctx) => [
  {
    name: NAME,
    outcome: 'aborted',
    detail: 'aborted: the held review found a CRITICAL while it ran',
  },
  ctx.reviewSettled,
];

/** Clean, it starts an eligible early review. */
async function runFastLane(ctx, checks, pass) {
  const findings = testWeakeningFindings(ctx, pass);
  findings.push(...(await runSerial(ctx, checks, pass)));
  if (findings.length === 0) startEarlyReview(ctx);
  return findings;
}

/** None after a fast-lane finding, unless `--report-all` runs on. */
function slowChecks(ctx, rest, first) {
  return first.length > 0 && !ctx.reportAll ? [] : rest;
}

/** The built-in test-weakening scan, ahead of every spawned check. */
function testWeakeningFindings(ctx, pass) {
  const { finding, degraded } = handoffTestWeakening(
    () =>
      ctx.scanTestWeakening({
        cwd: ctx.cwd,
        base: `origin/${ctx.baseBranch}`,
        git: ctx.git,
      }),
    MAX_OFFENDING_LINES,
  );
  if (degraded) pass.degraded.push(degraded);
  return finding ? [finding] : [];
}

async function runSerial(ctx, checks, pass) {
  const findings = [];
  for (const check of checks) {
    const finding = await runPreflightCheck(ctx, check, pass);
    if (finding) findings.push(finding);
  }
  return findings;
}

async function runChecks(ctx, checks, pass) {
  if (!ctx.lanes || checks.length === 0) {
    return { findings: await runSerial(ctx, checks, pass), pass, extra: {} };
  }
  const run = await runPreflightLanes(ctx, checks, ctx.lanes, (check, env) =>
    runPreflightCheck(ctx, check, pass, env),
  );
  const concurrency = { requested: ctx.lanes, admitted: run.admitted };
  return { findings: run.findings, pass, extra: { concurrency } };
}

function settlePreflight(ctx, { findings: all, pass, extra }) {
  const findings = all.filter((f) => !crapFloorAccepted(ctx, f));
  if (findings.length > 0) {
    const { check, evidencePath, cause } = findings[0];
    return fixRequired(NAME, findings.map((f) => f.detail).join('\n'), {
      evidencePath,
      findings,
      check,
      cause: cause ?? preflightCause(check),
      ...degradedField(pass),
      ...extra,
    });
  }
  recordResult(ctx, NAME, NAME);
  return ran(NAME, preflightSummary(pass), {
    ...degradedField(pass),
    ...extra,
  });
}

const degradedField = ({ degraded }) =>
  degraded.length > 0 ? { degraded } : {};

/** A `crap-floor` finding already reported at this HEAD, now accepted. */
function crapFloorAccepted(ctx, finding) {
  if (finding.cause !== 'crap-floor') return false;
  const accepted = acknowledgeCrapFloor(ctx.state, ctx.head);
  if (accepted) {
    recordResult(ctx, finding.check, finding.command);
    ctx.progress(
      'preflight',
      `crap-floor accepted at ${ctx.head.slice(0, 12)}: the post-capture CRAP gate judges the rise`,
    );
  }
  return accepted;
}

function preflightCause(key) {
  const cause = key.replace(/^first-check-\d+$/, 'first-check');
  return RATCHET_KEYS.has(cause) ? 'ratchet' : cause;
}

const RATCHET_KEYS = new Set([
  BASELINES_GATE_NAMES.independent,
  ...STANDALONE_RATCHETS.map((r) => r.key),
]);

/**
 * Runs one check unless it already passed over this content, or CI or this
 * pass's lint covers it; records the lint result and each pass. A CI-covered
 * check is never spawned and records none.
 *
 * @returns {Promise<{ check: string, detail: string, evidencePath?: string }|null>}
 */
async function runPreflightCheck(ctx, check, pass, env) {
  if (needsNoSpawn(ctx, check, pass)) return null;
  const run = await spawnCheck(ctx, check, pass, env);
  if (pass.signal.aborted) return null;
  const finding = preflightFinding(check, run);
  if (check.key === 'lint') pass.lint = finding ? 'failed' : 'passed';
  if (!finding) {
    // A held lint waits for the post-seat checks before a push hook may read it.
    recordResult(ctx, check.key, check.command, check.held && { held: true });
    return null;
  }
  const floor = crapFloorFinding(check, run);
  if (floor) return floor;
  const detail = finding + seatHint(ctx, check);
  return { check: check.key, detail, evidencePath: run.evidencePath };
}

function needsNoSpawn(ctx, check, pass) {
  if (pass.signal.aborted) return true;
  if (!isProven(ctx, check)) return skipCovered(ctx, check, pass);
  pass.proven.push(check.key);
  ctx.progress('preflight', `⏭ ${check.key} already passed over this content`);
  return true;
}

function spawnCheck(ctx, check, { signal }, env) {
  const logName = `preflight-${check.key}`;
  if (check.ratchet) {
    return runRatchet(ctx, check.ratchet, { logName, env, signal });
  }
  return runLogged(
    ctx,
    logName,
    check.cmd,
    check.args,
    check.env ? { ...(env ?? ctx.env), ...check.env } : env,
    signal,
  );
}

const FLOOR_LINE = /^\[crap-floor\] (.+)$/gm;

/**
 * A quality-preview whose only failure is the CRAP floor: violations no test
 * can clear, so the suite is not worth running before they are fixed
 * or accepted.
 */
function crapFloorFinding(check, run) {
  if (check.key !== 'quality-preview') return null;
  if (!/gate exit: crap=1/.test(run.output)) return null;
  const methods = [...run.output.matchAll(FLOOR_LINE)].map((m) => m[1]);
  if (methods.length === 0) return null;
  const detail = [
    `crap-floor: ${methods.length} method(s) over their CRAP baseline even at full coverage:`,
    ...methods.slice(0, MAX_OFFENDING_LINES).map((m) => `  - ${m}`),
    '  remedies: lower the complexity and commit, or accept the rise by re-running the handoff at this HEAD',
  ].join('\n');
  return {
    check: check.key,
    command: check.command,
    cause: 'crap-floor',
    detail,
    evidencePath: run.evidencePath,
  };
}

/**
 * Records and announces a check CI or this pass's lint covers; `true` when it
 * must not spawn (a lint-failed cover is silent: lint's finding stands).
 */
function skipCovered(ctx, check, pass) {
  if (skipCiCovered(ctx, check, pass)) return true;
  const cover = lintCovers(check, pass);
  if (cover === 'covered') {
    pass.covered.push(check.key);
    ctx.progress(
      'preflight',
      `⏭ ${check.key} covered by lint (delivery.quality.ratchets.coveredByLint)`,
    );
  }
  return cover !== null;
}

function skipCiCovered(ctx, check, pass) {
  if (!check.coveredByCi) return false;
  pass.ciCovered.push(check.key);
  ctx.progress(
    'preflight',
    `⏭ ${check.key} covered by CI (delivery.quality.ratchets.coveredByCi)`,
  );
  return true;
}

/**
 * A failed lint on a change set that adds files may be a missing coverage or
 * CRAP row the seat writes only after preflight: name the downgrade contract.
 */
function seatHint(ctx, check) {
  if (check.key !== 'lint') return '';
  const added = gitLine(ctx.git, ctx.cwd, [
    'diff',
    '--name-only',
    '--diff-filter=A',
    `origin/${ctx.baseBranch}...HEAD`,
  ]);
  if (!added) return '';
  return (
    '\n  hint: this change set adds files, whose coverage and CRAP rows are seated after preflight; ' +
    'a check refusing a missing row for a change-set file must downgrade under ' +
    'MANDREL_HANDOFF_STEP=preflight and be declared in delivery.handoff.postSeatChecks ' +
    '(.agents/docs/configuration.md § delivery.handoff.postSeatChecks)'
  );
}

/**
 * Why a covered ratchet does not spawn: `covered` once this pass's whole-tree
 * lint exited 0, `lint-failed` once it failed (its finding stands). Anything
 * else — no such lint, or not yet reached — runs the ratchet.
 *
 * @param {{ key: string, coveredByLint?: boolean }} check
 * @param {{ checks: Array<{ key: string, wholeTree?: boolean }>, lint: 'passed'|'failed'|null }} pass
 * @returns {'covered'|'lint-failed'|null}
 */
function lintCovers(check, { checks, lint }) {
  if (!check.coveredByLint || lint === null) return null;
  if (!checks.some((c) => c.key === 'lint' && c.wholeTree)) return null;
  return lint === 'passed' ? 'covered' : 'lint-failed';
}

function preflightSummary({ checks, covered, ciCovered, proven }) {
  const unrun = new Set([...covered, ...ciCovered, ...proven]);
  const clean = checks.map((c) => c.key).filter((k) => !unrun.has(k));
  return [
    `${clean.join(', ') || 'nothing left to run'} clean`,
    note('covered by lint', covered),
    note('covered by CI', ciCovered),
    note('already passed over this content', proven),
  ].join('');
}

const note = (label, keys) =>
  keys.length > 0 ? `; ${label}: ${keys.join(', ')}` : '';
