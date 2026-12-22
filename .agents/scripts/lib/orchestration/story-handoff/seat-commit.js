/** The `--seat-missing` passes both seat stages run, and the commit of the rows they wrote. */

import path from 'node:path';
import { carryCoverageDeferral } from '../handoff-gates.js';
import { recordCredit } from './credited-run.js';
import { carryBaselineCredits } from './preflight.js';
import {
  changedPaths,
  creditSkip,
  fixRequired,
  headSha,
  ran,
  runLogged,
  SCRIPTS_DIR,
  SIGNALS,
  skipped,
} from './shared.js';

const SEAT_SCRIPTS = Object.freeze({
  coverage: 'update-coverage-baseline.js',
  crap: 'update-crap-baseline.js',
  maintainability: 'update-maintainability-baseline.js',
});

/**
 * A settled step. `stop` carries the envelope status that ends the run;
 * `cause` its handoff-telemetry cause.
 *
 * @typedef {{ name: string, outcome: 'ran'|'skipped'|'deferred'|'failed'|'error'|'aborted',
 *   detail: string, evidencePath?: string|null, conflictFiles?: string[],
 *   stop?: 'fix-required'|'blocked', reason?: string, cause?: string,
 *   durationMs?: number|null, skippedByCredit?: boolean }} StepResult
 */

/**
 * @param {{ total: number, evidencePath: string|null, kinds: string[] }} seated
 * @param {{ name: string, headKey: string }} step whose idempotency key it sets.
 * @returns {Promise<StepResult>}
 */
async function commitSeatedRows(
  ctx,
  { total, evidencePath, kinds },
  { name, headKey },
) {
  const paths = changedPaths(ctx.git, ctx.cwd);
  const add = ctx.git(ctx.cwd, 'add', '--', ...paths);
  const commit =
    add?.status === 0
      ? ctx.git(
          ctx.cwd,
          'commit',
          '-m',
          `chore(baselines): baseline-refresh: seat rows for new methods (refs #${ctx.storyId})`,
        )
      : add;
  if (commit?.status !== 0) {
    const detail = `${commit?.stderr ?? ''}${commit?.stdout ?? ''}`.trim();
    return fixRequired(
      name,
      `committing the seated rows failed: ${detail}`.trim(),
      {
        evidencePath: ctx.writeEvidence('seat-commit', detail),
        cause: 'seat-commit-failed',
      },
    );
  }
  const priorHead = ctx.head;
  const creditedPrior = ctx.state.creditHead === priorHead;
  ctx.head = headSha(ctx) ?? ctx.head;
  carryCoverageDeferral(ctx.state, priorHead, ctx.head);
  ctx.state[headKey] = ctx.head;
  // Both capture-stamp digests leave `baselines/` out, so a baseline-JSON-only
  // commit keeps the credit it already holds.
  if (creditedPrior && ctx.depositor === 'coverage-capture') {
    recordCredit(ctx, { ...ctx.state.creditTimings, head: ctx.head });
  }
  if (paths.every((p) => p.startsWith('baselines/'))) {
    carryBaselineCredits(ctx, priorHead, kinds);
  }
  return ran(name, `seated ${total} row(s) and committed them`, {
    evidencePath,
  });
}

/** Seat `kinds` and commit any rows under `step.name`, keyed by `step.headKey`. */
export async function seatAndCommit(ctx, kinds, step) {
  if (ctx.state[step.headKey] === ctx.head) {
    return creditSkip(step.name, `nothing to seat at ${ctx.head.slice(0, 12)}`);
  }
  const seats = await runSeats(ctx, step.name, kinds);
  if (seats.stop) return seats;
  const pruned = step.prune ? await step.prune(ctx, step.name) : { total: 0 };
  if (pruned.stop) return pruned;
  const seated = { ...seats, kinds, total: seats.total + pruned.total };
  if (seated.total === 0) {
    ctx.state[step.headKey] = ctx.head;
    return skipped(step.name, 'seated: 0 — nothing to seat', {
      evidencePath: seated.evidencePath,
    });
  }
  return commitSeatedRows(ctx, seated, step);
}

/**
 * Each kind's `--seat-missing` pass; a refusal or a missing `seated: N` stops.
 *
 * @returns {Promise<StepResult|{ total: number, evidencePath: string|null }>}
 */
async function runSeats(ctx, name, kinds) {
  let total = 0;
  let evidencePath = null;
  for (const kind of kinds) {
    const run = await runLogged(ctx, `seat-${kind}`, 'node', [
      path.join(SCRIPTS_DIR, SEAT_SCRIPTS[kind]),
      '--seat-missing',
    ]);
    evidencePath = run.evidencePath;
    const match = SIGNALS.seated.exec(run.output);
    if (run.status !== 0 || !match) {
      return fixRequired(
        name,
        `${kind} --seat-missing ${run.status !== 0 ? `refused (exit ${run.status})` : 'printed no `seated: N`'} — read the log for the fix`,
        { evidencePath: run.evidencePath, cause: 'seat-refused' },
      );
    }
    total += Number(match[1]);
  }
  return { total, evidencePath };
}
