/** The post-capture stage: the artifact-reading gates and the post-seat checks. */

import { getPostSeatChecks } from '../../config/handoff.js';
import { getQuality } from '../../config/quality.js';
import {
  isCoverageDeferred,
  postCaptureGates,
  releaseHeldLint,
  scorePostCapture,
} from '../handoff-gates.js';
import { recordResult, resultOf, settingsCommandOf } from './results.js';
import { creditSkip, fixRequired, ran, runLogged, skipped } from './shared.js';

const NAME = 'post-capture';

/** What this stage runs: every gate's argv and every post-seat check's. */
function stageCommand(ctx, gates) {
  const argvOf = ({ cmd, args }) => [cmd, ...args];
  const runs = [...gates, ...getPostSeatChecks(ctx.config)].map(argvOf);
  return settingsCommandOf(ctx, { cmd: NAME, args: [JSON.stringify(runs)] });
}

/** Pure scoring after depositor and seat: no lock, no suite, no evidence. */
export async function stepPostCapture(ctx) {
  const gates = postCaptureGates(ctx);
  const command = stageCommand(ctx, gates);
  if (resultOf(ctx, NAME, command)) {
    releaseHeldLint(ctx);
    return creditSkip(NAME, 'already clean for this content');
  }
  if (ctx.reportAll && !hasFreshArtifact(ctx)) {
    return skipped(NAME, 'no fresh coverage artifact to score');
  }
  const run = (...a) => runLogged(ctx, ...a);
  const failures = await scorePostCapture(ctx, gates, run);
  const post = await runPostSeatChecks(ctx, run);
  const findings = [...failures, ...post.failures];
  if (findings.length > 0) return postCaptureFixRequired(NAME, findings);
  recordResult(ctx, NAME, command);
  return settledPostCapture(NAME, gates, post);
}

function hasFreshArtifact(ctx) {
  const { coveragePath, targetDirs } = getQuality(ctx.config).crap;
  return ctx.isCaptureFresh({ coveragePath, targetDirs }, { cwd: ctx.cwd });
}

function postSeatSkipReason(ctx) {
  if (ctx.reportAll) return 'report-all seats nothing';
  return isCoverageDeferred(ctx) ? 'coverage deferred' : null;
}

/**
 * Run every `delivery.handoff.postSeatChecks` entry through `run`; each
 * non-zero exit is a finding, and a clean set releases the held lint. A
 * coverage deferral skips the checks but still releases it: no seat ran, so
 * there is nothing new for them to judge.
 *
 * @returns {Promise<{ checks: object[], skipped?: string, failures: object[] }>}
 */
async function runPostSeatChecks(ctx, run) {
  const checks = getPostSeatChecks(ctx.config);
  if (checks.length === 0) return { checks, failures: [] };
  const skipReason = postSeatSkipReason(ctx);
  if (skipReason) {
    releaseHeldLint(ctx);
    return { checks, skipped: skipReason, failures: [] };
  }
  const failures = [];
  for (const [i, check] of checks.entries()) {
    const res = await run(`post-seat-${i + 1}`, check.cmd, check.args);
    if (res.status !== 0) failures.push(postSeatFailure(check, res));
  }
  if (failures.length === 0) releaseHeldLint(ctx);
  return { checks, failures };
}

function postSeatFailure(check, res) {
  const label = [check.cmd, ...check.args].join(' ');
  return {
    gate: 'post-seat',
    finding: `post-seat check \`${label}\` failed (exit ${res.status}) — fix and commit, then re-run`,
    evidencePath: res.evidencePath,
  };
}

function postCaptureFixRequired(name, failed) {
  const findings = failed.map((f) => ({
    check: f.gate,
    detail: f.finding,
    evidencePath: f.evidencePath,
  }));
  return fixRequired(name, findings.map((f) => f.detail).join('\n'), {
    evidencePath: findings[0].evidencePath,
    gate: findings[0].check,
    findings,
    cause: 'post-capture',
  });
}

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
