/** The post-capture stage: close's artifact-reading gates and the post-seat checks. */

import { getPostSeatChecks } from '../../config/handoff.js';
import { getQuality } from '../../config/quality.js';
import {
  isCoverageDeferred,
  postCaptureSettled,
  scorePostCapture,
} from '../handoff-gates.js';
import { raisedDuplicationSuffix } from '../handoff-rescore.js';
import { releaseHeldLint } from './preflight.js';
import {
  creditSkip,
  fixRequired,
  MAX_OFFENDING_LINES,
  ran,
  runLogged,
  skipped,
} from './shared.js';

/**
 * Pure scoring after depositor and seat: no lock, no suite, no evidence, so
 * close re-scores them and stays authoritative.
 *
 * @param {object} ctx @returns {Promise<StepResult>}
 */
export async function stepPostCapture(ctx) {
  const name = 'post-capture';
  const { postCaptureHead } = ctx.state;
  if (postCaptureHead === ctx.head && postCaptureSettled(ctx)) {
    return creditSkip(name, `already clean at ${ctx.head.slice(0, 12)}`);
  }
  if (ctx.reportAll && !hasFreshArtifact(ctx)) {
    return skipped(name, 'no fresh coverage artifact to score');
  }
  const run = (...a) => runLogged(ctx, ...a);
  const { gates, failures } = await scorePostCapture(ctx, run);
  const post = await runPostSeatChecks(ctx, run);
  const findings = [...failures, ...post.failures];
  if (findings.length > 0) return postCaptureFixRequired(ctx, name, findings);
  ctx.state.postCaptureHead = ctx.head;
  return settledPostCapture(name, gates, post);
}

/** Whether any capture stamp vouches for the CRAP artifact at this tree. */
function hasFreshArtifact(ctx) {
  const { coveragePath, targetDirs } = getQuality(ctx.config).crap;
  return ctx.isCaptureFresh({ coveragePath, targetDirs }, { cwd: ctx.cwd });
}

/** Why the post-seat checks do not run; a `--report-all` run seats nothing. */
function postSeatSkipReason(ctx) {
  if (ctx.reportAll) return 'report-all seats nothing';
  return isCoverageDeferred(ctx) ? 'coverage deferred' : null;
}

/**
 * Run every `delivery.handoff.postSeatChecks` entry through `run`; each
 * non-zero exit is a finding, and a clean set releases the held lint.
 *
 * @returns {Promise<{ checks: object[], skipped?: string, failures: object[] }>}
 */
async function runPostSeatChecks(ctx, run) {
  const checks = getPostSeatChecks(ctx.config);
  if (checks.length === 0) return { checks, failures: [] };
  const skipReason = postSeatSkipReason(ctx);
  if (skipReason) return { checks, skipped: skipReason, failures: [] };
  const failures = [];
  for (const [i, check] of checks.entries()) {
    const res = await run(`post-seat-${i + 1}`, check.cmd, check.args);
    if (res.status !== 0) failures.push(postSeatFailure(check, res));
  }
  if (failures.length === 0) releaseHeldLint(ctx);
  return { checks, failures };
}

/** A failed post-seat check as the handoff's finding. */
function postSeatFailure(check, res) {
  const label = [check.cmd, ...check.args].join(' ');
  return {
    gate: 'post-seat',
    finding: `post-seat check \`${label}\` failed (exit ${res.status}) — fix and commit, then re-run`,
    evidencePath: res.evidencePath,
  };
}

/** One `fix-required` listing every post-capture finding, in run order. */
function postCaptureFixRequired(ctx, name, failed) {
  const findings = failed.map((f) => ({
    check: f.gate,
    detail: `${f.finding}${raisedDuplicationSuffix(ctx, f, MAX_OFFENDING_LINES)}`,
    evidencePath: f.evidencePath,
  }));
  return fixRequired(name, findings.map((f) => f.detail).join('\n'), {
    evidencePath: findings[0].evidencePath,
    gate: findings[0].check,
    findings,
    cause: 'post-capture',
  });
}

/** The clean post-capture result, naming the post-seat checks' outcome. */
function settledPostCapture(name, gates, post) {
  const names = gates.map((g) => g.name);
  if (post.checks.length > 0) {
    names.push(
      post.skipped
        ? `post-seat checks skipped (${post.skipped})`
        : `${post.checks.length} post-seat check(s)`,
    );
  }
  return names.length > 0
    ? ran(name, `${names.join(', ')} clean`)
    : skipped(name, 'no post-capture gate registered');
}
