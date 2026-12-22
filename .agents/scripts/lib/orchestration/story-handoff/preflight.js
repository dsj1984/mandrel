/** The preflight stage: the fast lane, then close's credited and ratchet checks. */

import fs from 'node:fs';
import path from 'node:path';
import { BASELINES_GATE_NAMES } from '../../close-validation/gates.js';
import { isBiomeNoFilesProcessed } from '../../close-validation/process.js';
import { getFirstChecks } from '../../config/handoff.js';
import { getQuality } from '../../config/quality.js';
import { extractFailureRows, joinFailureRows } from '../../failure-rows.js';
import { STANDALONE_RATCHETS } from '../../standalone-ratchets.js';
import { handoffTestWeakening } from '../../test-weakening.js';
import { hashCommandConfig } from '../../validation-evidence.js';
import {
  baselineComparePreflight,
  carryCredit,
  carryPreflightCredits,
  creditedPreflight,
  DUPLICATION_COMPARE,
  recordCompareCredit,
  recordPreflightCredit,
} from '../handoff-gates.js';
import {
  joinDuplicationScan,
  raisedDuplicationSuffix,
  startDuplicationScan,
} from '../handoff-rescore.js';
import { acknowledgeCrapFloor } from '../handoff-state.js';
import { runPreflightLanes } from '../preflight-lanes.js';
import { carryBaselinesOnly, lintReadsBaselines } from './carry.js';
import { ensureReview, startEarlyReview } from './review.js';
import {
  creditSkip,
  fixRequired,
  gitLine,
  headSha,
  MAX_OFFENDING_LINES,
  ran,
  runLogged,
  SCRIPTS_DIR,
  SIGNALS,
} from './shared.js';

/**
 * Typecheck, lint and format (deposited), quality-preview, then each ratchet
 * whose baseline is committed.
 *
 * @returns {Array<{ key: string, cmd: string, args: string[], gated?: boolean, deposit?: object, awaitsRescore?: boolean }>}
 */
function preflightChecks(ctx) {
  const lintWaits = ctx.overlapRescore && lintReadsBaselines(ctx.config);
  return [
    ...creditedPreflight(ctx).map((check) =>
      check.key === 'lint' ? { ...check, awaitsRescore: lintWaits } : check,
    ),
    {
      key: 'quality-preview',
      cmd: 'node',
      args: [
        path.join(SCRIPTS_DIR, 'quality-preview.js'),
        '--changed-since',
        `origin/${ctx.baseBranch}`,
        '--crap-floor',
      ],
    },
    ...ratchetChecks(ctx),
  ];
}

function ratchetChecks(ctx) {
  const { coveredByLint, coveredByCi } = getQuality(ctx.config).ratchets;
  return STANDALONE_RATCHETS.filter((r) =>
    fs.existsSync(path.join(ctx.cwd, r.baseline)),
  ).map((r) => ({
    key: r.key,
    cmd: 'node',
    args: [path.join(SCRIPTS_DIR, r.script), ...r.args],
    gated: true,
    coveredByLint: coveredByLint.includes(r.key),
    coveredByCi: coveredByCi.includes(r.key),
  }));
}

/**
 * The fast lane: each `delivery.handoff.firstChecks` entry, then close's
 * artifact-free baseline compare.
 */
function fastLaneChecks(ctx) {
  const first = getFirstChecks(ctx.config).map(({ cmd, args }, i) => ({
    key: `first-check-${i + 1}`,
    label: `first check \`${[cmd, ...args].join(' ')}\``,
    cmd,
    args,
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
  // Close downgrades biome's all-paths-ignored exit the same way.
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
  return `${check.label ?? check.key}${check.gated ? ' ratchet' : ''} finding${rows} — fix and commit, then re-run`;
}

/**
 * The fast lane runs first; a finding there settles before any other check
 * (`--report-all` runs on). The rest run serially or over admitted lanes
 * (preflight-lanes.js); one `fix-required` lists every finding in check
 * order. The held review starts once the whole preflight is clean, or under
 * `delivery.handoff.earlyReview` once the fast lane is. With the re-score
 * overlapped, the scan runs beside all of it, and only the checks that read
 * duplication rows wait for its join.
 */
export async function stepPreflight(ctx) {
  const name = 'preflight';
  if (preflightCredited(ctx)) {
    ensureReview(ctx);
    return creditSkip(
      name,
      `preflight already passed at ${ctx.head.slice(0, 12)}`,
    );
  }
  const prior = ctx.state.preflightCredits ?? {};
  ctx.state.preflightCredits = {};
  delete ctx.state.heldLint;
  let fast;
  let rest;
  try {
    fast = fastLaneChecks(ctx);
    rest = preflightChecks(ctx);
  } catch (err) {
    return fixRequired(
      name,
      `could not resolve close's typecheck/lint/format gates: ${err?.message ?? err}`,
      { cause: 'preflight-unresolved' },
    );
  }
  const pass = {
    checks: [...fast, ...rest],
    lint: null,
    covered: [],
    ciCovered: [],
    degraded: [],
    carried: carryBaselinesOnly(ctx, prior, rest),
  };
  const scan = ctx.overlapRescore ? startDuplicationScan(ctx) : null;
  const first = await runFastLane(ctx, fast, pass);
  const spawn = slowChecks(ctx, rest, pass, first);
  const run = await (scan
    ? runBesideScan(ctx, scan, { fast, spawn, pass })
    : runChecks(ctx, spawn, pass));
  run.findings.unshift(...first);
  const settled = settlePreflight(ctx, run);
  if (!settled.stop) ensureReview(ctx);
  return [run.rescore, settled].filter(Boolean);
}

/** What waits for no scan; clean, it starts an eligible early review. */
async function runFastLane(ctx, checks, pass) {
  const findings = testWeakeningFindings(ctx, pass);
  const atOnce = checks.filter((c) => !c.awaitsRescore);
  findings.push(...(await runSerial(ctx, atOnce, pass)));
  if (findings.length === 0) startEarlyReview(ctx);
  return findings;
}

/** None after a fast-lane finding, unless `--report-all` runs on. */
function slowChecks(ctx, rest, { carried }, first) {
  if (first.length > 0 && !ctx.reportAll) return [];
  return rest.filter((c) => !carried.includes(c.key));
}

/**
 * The checks after the fast lane, beside the running scan: the duplication
 * compare and a lint that may read baselines start after its join. A ratchet that lint covers
 * needs lint's verdict, so it follows the lanes. `format` reads the baseline
 * a join commit rewrote, so it runs again at the new HEAD.
 */
async function runBesideScan(ctx, scan, { fast, spawn, pass }) {
  const scannedHead = ctx.head;
  const lintWaits = spawn.some((c) => c.key === 'lint' && c.awaitsRescore);
  const afterLint = (c) => lintWaits && c.coveredByLint;
  const beside = [
    ...fast.filter((c) => c.awaitsRescore),
    ...spawn.filter((c) => !afterLint(c)),
  ];
  const join = joinRescore(ctx, scan);
  // Awaited below; a rejection meanwhile must not end the process.
  join.catch(() => {});
  let run;
  let rescore;
  try {
    run = await runChecks(ctx, beside, pass, join);
  } finally {
    rescore = await join;
  }
  const clean = spawn.length > 0 && run.findings.length === 0;
  const after = [
    ...spawn.filter(afterLint),
    ...(clean && ctx.head !== scannedHead ? formatCheck(ctx) : []),
  ];
  run.findings.push(...(await runSerial(ctx, after, pass)));
  return { ...run, rescore };
}

function formatCheck(ctx) {
  return creditedPreflight(ctx).filter((c) => c.key === 'format');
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

function preflightCredited(ctx) {
  const { preflightHead, duplicationRescore } = ctx.state;
  if (preflightHead !== ctx.head) return false;
  return !ctx.overlapRescore || duplicationRescore?.head === ctx.head;
}

async function runChecks(ctx, checks, pass, join) {
  if (!ctx.lanes || checks.length === 0) {
    return { findings: await runSerial(ctx, checks, pass), pass, extra: {} };
  }
  const run = await runPreflightLanes(
    ctx,
    checks,
    ctx.lanes,
    (check, env) => runPreflightCheck(ctx, check, pass, env),
    join,
  );
  const concurrency = { requested: ctx.lanes, admitted: run.admitted };
  return { findings: run.findings, pass, extra: { concurrency } };
}

function settlePreflight(ctx, { findings: all, pass, extra }) {
  const name = 'preflight';
  const findings = all.filter((f) => !crapFloorAccepted(ctx, f));
  if (findings.length > 0) {
    const { check, evidencePath, cause } = findings[0];
    return fixRequired(name, findings.map((f) => f.detail).join('\n'), {
      evidencePath,
      findings,
      check,
      cause: cause ?? preflightCause(check),
      ...carriedField(pass),
      ...extra,
    });
  }
  ctx.state.preflightHead = ctx.head;
  if (!ctx.reportAll) recordCompareCredit(ctx, pass.checks);
  return ran(name, preflightSummary(pass), { ...carriedField(pass), ...extra });
}

const carriedField = ({ carried, degraded = [] }) => ({
  ...(carried.length > 0 ? { carried } : {}),
  ...(degraded.length > 0 ? { degraded } : {}),
});

/**
 * Join the overlapped scan; a re-score commit touches only the duplication
 * baseline, so the credits minted at the prior HEAD carry onto it. A check
 * still running carries its own when it passes.
 */
async function joinRescore(ctx, scan) {
  const priorHead = ctx.head;
  const result = await joinDuplicationScan(ctx, scan, () => headSha(ctx));
  if (ctx.head !== priorHead) {
    carryBaselineCredits(ctx, priorHead, ['duplication']);
    if (ctx.state.staticSeatHead === priorHead) {
      ctx.state.staticSeatHead = ctx.head;
    }
  }
  return result;
}

/** A `crap-floor` finding already reported at this HEAD, now accepted. */
function crapFloorAccepted(ctx, finding) {
  if (finding.cause !== 'crap-floor') return false;
  const accepted = acknowledgeCrapFloor(ctx.state, ctx.head);
  if (accepted) {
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
  DUPLICATION_COMPARE,
  ...STANDALONE_RATCHETS.map((r) => r.key),
]);

/**
 * Runs one check unless CI or this pass's lint covers it; records the lint
 * result and credits a passed check. A CI-covered check is never spawned and
 * earns no credit.
 *
 * @returns {Promise<{ check: string, detail: string, evidencePath?: string }|null>}
 */
async function runPreflightCheck(ctx, check, pass, env) {
  if (skipCovered(ctx, check, pass)) return null;
  const { head } = ctx;
  const run = await runLogged(
    ctx,
    `preflight-${check.key}`,
    check.cmd,
    check.args,
    check.env ? { ...(env ?? ctx.env), ...check.env } : env,
  );
  const finding = preflightFinding(check, run);
  if (check.key === 'lint') pass.lint = finding ? 'failed' : 'passed';
  if (!finding) {
    creditCheck(ctx, check, head);
    return null;
  }
  const floor = crapFloorFinding(check, run);
  if (floor) return floor;
  const detail =
    finding +
    raisedDuplicationSuffix(ctx, check, MAX_OFFENDING_LINES) +
    seatHint(ctx, check);
  return { check: check.key, detail, evidencePath: run.evidencePath };
}

const FLOOR_LINE = /^\[crap-floor\] (.+)$/gm;

/**
 * A quality-preview whose only failure is the CRAP half's floor: violations
 * no test can clear, so the suite is not worth running before they are fixed
 * or accepted.
 */
function crapFloorFinding(check, run) {
  if (check.key !== 'quality-preview') return null;
  if (!/gate exits: mi=0 crap=1/.test(run.output)) return null;
  const methods = [...run.output.matchAll(FLOOR_LINE)].map((m) => m[1]);
  if (methods.length === 0) return null;
  const detail = [
    `crap-floor: ${methods.length} method(s) over their CRAP baseline even at full coverage:`,
    ...methods.slice(0, MAX_OFFENDING_LINES).map((m) => `  - ${m}`),
    '  remedies: lower the complexity and commit, or accept the rise by re-running the handoff at this HEAD',
  ].join('\n');
  return {
    check: check.key,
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

function preflightSummary({ checks, covered, ciCovered, carried }) {
  const skipped = new Set([...covered, ...ciCovered, ...carried]);
  const clean = checks.map((c) => c.key).filter((k) => !skipped.has(k));
  return `${clean.join(', ')} clean${coveredNote('lint', covered)}${coveredNote('CI', ciCovered)}${carriedNote(carried)}`;
}

function carriedNote(keys) {
  return keys.length > 0 ? `; carried: ${keys.join(', ')}` : '';
}

function coveredNote(label, keys) {
  return keys.length > 0 ? `; covered by ${label}: ${keys.join(', ')}` : '';
}

/**
 * A held `lint` waits for the post-seat checks; any other check credits now,
 * at the `head` it started from, carried on when the re-score moved HEAD.
 */
function creditCheck(ctx, check, head) {
  if (!check.held) {
    recordPreflightCredit(ctx, check, head);
    if (head !== ctx.head) carryBaselineCredits(ctx, head, ['duplication']);
    return;
  }
  ctx.state.heldLint = {
    head: ctx.head,
    configHash: hashCommandConfig({ ...check.deposit, cwd: ctx.cwd }),
  };
}

/**
 * A baselines-only commit re-keys the preflight credits and a held `lint`,
 * less any credit that read a kind of row the commit moved.
 *
 * @param {string[]} movedKinds
 */
export function carryBaselineCredits(ctx, priorHead, movedKinds) {
  carryPreflightCredits(ctx, priorHead, movedKinds);
  const held = ctx.state.heldLint;
  if (held?.head === priorHead) held.head = ctx.head;
}

/** Record a held `lint` once every post-seat check passed at HEAD. */
export function releaseHeldLint(ctx) {
  const held = ctx.state.heldLint;
  if (held?.head !== ctx.head) return;
  ctx.state.preflightCredits.lint = carryCredit(ctx, 'lint', held);
  delete ctx.state.heldLint;
}
