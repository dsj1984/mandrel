/** The credited-run stage: the one suite run close credits, aborted by a halted review. */

import path from 'node:path';
import { resolveTestGateArgv } from '../../close-validation/commands.js';
import { resolveCreditedDepositor } from '../../close-validation/gates.js';
import { skipBranchDeposit } from '../../close-validation/skip-branch-test.js';
import { substituteChangedSince } from '../../close-validation/test-delta.js';
import { getQuality } from '../../config/quality.js';
import { COVERAGE_HOST_RESOURCES_EXIT_CODE } from '../../coverage-capture.js';
import {
  ADMISSION_REFUSED_EXIT_CODE,
  LOCK_WAIT_EXPIRED_EXIT_CODE,
} from '../../full-suite-lock.js';
import { TIMEOUT_EXIT_CODE } from '../../process-group.js';
import {
  clearCoverageDeferral,
  isOverBudgetExit,
  settleOverBudget,
} from '../handoff-gates.js';
import { settleSuiteOfRecord } from '../handoff-suite-of-record.js';
import { settleHostResources } from './host-resources.js';
import { withLockProgress } from './lock-progress.js';
import {
  creditSkip,
  fixRequired,
  gitLine,
  ran,
  runLogged,
  SCRIPTS_DIR,
  SIGNALS,
} from './shared.js';

const SUITE_FAILURE_CAUSES = Object.freeze({
  [LOCK_WAIT_EXPIRED_EXIT_CODE]: 'lock-wait-expired',
  [ADMISSION_REFUSED_EXIT_CODE]: 'host-admission',
  [TIMEOUT_EXIT_CODE]: 'suite-timeout',
});

/**
 * The suite exit codes § 5 distinguishes from a red run.
 *
 * @param {number} status
 * @returns {string}
 */
function describeSuiteFailure(status) {
  if (status === LOCK_WAIT_EXPIRED_EXIT_CODE) {
    return `suite deferred (exit ${status}): another full suite holds the host lock — re-run the handoff once it frees`;
  }
  if (status === ADMISSION_REFUSED_EXIT_CODE) {
    return `suite refused (exit ${status}): its declared delivery.execution.workloads weight exceeds capacity — fix the declaration, then re-run`;
  }
  if (status === TIMEOUT_EXIT_CODE) {
    return `suite timed out (exit ${status}) — usually host contention; re-run the handoff`;
  }
  return `red suite (exit ${status}) — fix the failing tests, commit, re-run`;
}

/**
 * The depositor close will credit, from the one shared predicate.
 *
 * @param {{ config: object, scripts: Record<string, string>|null, cwd: string, getChangedFilesImpl?: Function }} args
 * @returns {{ depositor: 'coverage-capture'|'test', skipBranch: boolean }}
 */
export function selectCreditedDepositor({ config, ...probe }) {
  const baseBranch = config?.project?.baseBranch ?? 'main';
  return resolveCreditedDepositor({ config, baseBranch, ...probe });
}

/**
 * The `test` deposit's evidence-gate argv tail and step label: on the skip
 * branch the scoped run (or the full suite, naming why), else close's argv.
 */
function testDeposit(ctx) {
  if (!ctx.skipBranch) {
    const { cmd, args } = resolveTestGateArgv(ctx.config);
    return { argv: ['--', cmd, ...args], label: ctx.depositor };
  }
  const deposit = skipBranchDeposit({
    config: ctx.config,
    cwd: ctx.cwd,
    baseBranch: ctx.baseBranch,
    gitSpawnImpl: ctx.git,
  });
  if (deposit.fallback)
    ctx.progress('credited-run', `full suite: ${deposit.fallback}`);
  return deposit;
}

/** The depositor's node argv and its step label. */
function depositorArgv(ctx) {
  if (ctx.depositor === 'coverage-capture') {
    const script = path.join(SCRIPTS_DIR, 'coverage-capture.js');
    return { args: [script, '--cwd', ctx.cwd], label: ctx.depositor };
  }
  const deposit = testDeposit(ctx);
  const args = [
    path.join(SCRIPTS_DIR, 'evidence-gate.js'),
    '--standalone',
    '--scope-id',
    String(ctx.storyId),
    '--gate',
    'test',
    '--worktree',
    ctx.cwd,
    // Credited under close's `test` identity, whichever argv runs.
    ...deposit.argv,
  ];
  return { args, label: deposit.label };
}

/**
 * The `ci` posture's changed-tests guard: `testChanged` keyed on the
 * `origin/<base>` merge-base, outside the full-suite lock, bounded by
 * `coverage.timeoutMs`.
 */
function runChangedTests(ctx, testChanged, signal) {
  const base = `origin/${ctx.baseBranch}`;
  const since = gitLine(ctx.git, ctx.cwd, ['merge-base', 'HEAD', base]) || base;
  const { cmd, args, env } = substituteChangedSince(testChanged, since);
  const timeoutMs = getQuality(ctx.config).coverage.timeoutMs;
  const bounded = { ...ctx, stream: { ...ctx.stream, timeoutMs } };
  return runLogged(
    bounded,
    'changed-tests',
    cmd,
    args,
    { ...ctx.env, ...env },
    signal,
  );
}

/** @param {object} ctx @param {AbortSignal} signal @returns {Promise<StepResult>} */
async function creditedRun(ctx, signal) {
  const name = 'credited-run';
  if (ctx.state.creditHead === ctx.head) {
    return creditSkip(
      name,
      `${ctx.depositor} credit already deposited at ${ctx.head.slice(0, 12)}`,
      { depositor: ctx.depositor },
    );
  }
  const guard = { run: (cmd) => runChangedTests(ctx, cmd, signal), signal };
  const ciOwned = await settleSuiteOfRecord(ctx, name, guard);
  if (ciOwned) return ciOwned;
  const capture = ctx.depositor === 'coverage-capture';
  const { args, label } = depositorArgv(ctx);
  const { result: run, timings } = await withLockProgress(ctx, (env) =>
    runLogged(ctx, 'credited-run', 'node', args, env, signal),
  );
  const { lockWait, suiteTimings, spawns } = timings;
  const extra = {
    evidencePath: run.evidencePath,
    depositor: ctx.depositor,
    lockWait,
    suiteTimings,
  };
  if (signal.aborted) {
    return {
      name,
      outcome: 'aborted',
      detail: 'aborted: the held review found a CRITICAL mid-run; no credit',
      ...extra,
    };
  }
  if (run.status !== 0) return settleSuiteExit(ctx, name, run, extra);
  const [ranSignal, freshSignal] = capture
    ? [SIGNALS.captureRan, SIGNALS.captureFresh]
    : [SIGNALS.testRan, SIGNALS.testFresh];
  const credit = { head: ctx.head, lockWait, suiteTimings, spawns };
  if (ranSignal.test(run.output)) {
    recordCredit(ctx, credit);
    return ran(name, `${label} deposited credit`, extra);
  }
  if (freshSignal.test(run.output)) {
    recordCredit(ctx, credit);
    return creditSkip(name, `${label} credit already fresh`, extra);
  }
  return fixRequired(
    name,
    `${ctx.depositor} exited 0 but printed no credit signal, so it deposited nothing`,
    { ...extra, cause: 'no-credit-signal' },
  );
}

/** A review that halts mid-run aborts the run. */
export async function stepCreditedRun(ctx) {
  const abort = new AbortController();
  let halted = null;
  ctx.reviewPending?.then((result) => {
    if (!result.stop) return;
    halted = result;
    abort.abort();
  });
  const run = await creditedRun(ctx, abort.signal);
  return run.outcome === 'aborted' ? [run, halted] : run;
}

/** A non-zero depositor exit: lost workers block, else {@link settleCodeExit}. */
function settleSuiteExit(ctx, name, { status, output }, extra) {
  return status === COVERAGE_HOST_RESOURCES_EXIT_CODE
    ? settleHostResources(ctx, name, output, extra)
    : settleCodeExit(ctx, name, status, extra);
}

/** An over-budget depositor settles by policy, anything else is a fix. */
function settleCodeExit(ctx, name, status, extra) {
  return isOverBudgetExit(status)
    ? settleOverBudget(ctx, name, extra)
    : fixRequired(name, suiteFailureDetail(ctx, status), {
        ...extra,
        cause: SUITE_FAILURE_CAUSES[status] ?? 'red-suite',
      });
}

/** A 124 records its HEAD, so a second one there stops recommending a re-run. */
function suiteFailureDetail(ctx, status) {
  if (status !== TIMEOUT_EXIT_CODE) return describeSuiteFailure(status);
  const repeated = ctx.state.timeoutHead === ctx.head;
  ctx.state.timeoutHead = ctx.head;
  return repeated
    ? `suite timed out again at this HEAD (exit ${status}) — a plain re-run will not help: raise delivery.quality.gates.coverage.timeoutMs, have the capture script declare the slice over budget (exit 76, onOverBudget), or run on a quieter host`
    : describeSuiteFailure(status);
}

/** Credit and its run's figures move together, keyed by the credited head. */
export function recordCredit(ctx, creditTimings) {
  ctx.state.creditHead = creditTimings.head;
  ctx.state.creditTimings = creditTimings;
  clearCoverageDeferral(ctx.state);
}
