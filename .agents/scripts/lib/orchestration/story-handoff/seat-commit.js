/** The commit both seat stages make of the baseline rows they wrote, what every handoff commit carries over it, and the `--seat-missing` passes. */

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
 * @param {{ total: number, evidencePath?: string|null }} written
 * @param {SeatStep} step
 * @returns {Promise<StepResult>}
 */
async function commitWrittenRows(
  ctx,
  { total, evidencePath },
  { name, headKey, kinds, verb, subject },
) {
  const paths = changedPaths(ctx.git, ctx.cwd);
  const add = ctx.git(ctx.cwd, 'add', '--', ...paths);
  const commit =
    add?.status === 0
      ? ctx.git(
          ctx.cwd,
          'commit',
          '-m',
          `chore(baselines): baseline-refresh: ${subject} (refs #${ctx.storyId})`,
        )
      : add;
  if (commit?.status !== 0) {
    const detail = `${commit?.stderr ?? ''}${commit?.stdout ?? ''}`.trim();
    return fixRequired(
      name,
      `committing the baseline rows failed: ${detail}`.trim(),
      {
        evidencePath: ctx.writeEvidence('seat-commit', detail),
        cause: 'seat-commit-failed',
      },
    );
  }
  rekeyOverCommit(ctx, { kinds, paths });
  ctx.state[headKey] = ctx.head;
  return ran(name, `${verb} ${total} row(s) and committed them`, {
    evidencePath,
  });
}

/**
 * Move to the commit the handoff just made and keep every result it cannot
 * void: a baselines-only commit costs no check a second run.
 *
 * @param {{ kinds: string[], paths: string[] }} commit the baseline kinds
 *   `check-baselines` compares whose rows it moved, and every path in it.
 */
export function rekeyOverCommit(ctx, { kinds, paths }) {
  const priorHead = ctx.head;
  const creditedPrior = ctx.state.creditHead === priorHead;
  ctx.head = headSha(ctx) ?? ctx.head;
  carryCoverageDeferral(ctx.state, priorHead, ctx.head);
  // Both capture-stamp digests leave `baselines/` out, so a baseline-JSON-only
  // commit keeps the credit it already holds.
  if (creditedPrior && ctx.depositor === 'coverage-capture') {
    recordCredit(ctx, { ...ctx.state.creditTimings, head: ctx.head });
  }
  if (paths.every((p) => p.startsWith('baselines/'))) {
    carryBaselineCredits(ctx, priorHead, kinds);
  }
}

/**
 * `headKey` is the state key a settled step records its HEAD under, `kinds`
 * the baselines whose rows a commit moves. `verb` and `subject` name what the
 * step does to rows, in its result and in its commit.
 *
 * @typedef {{ name: string, headKey: string, kinds: string[], verb: string, subject: string }} SeatStep
 */

/**
 * Run `writeRows` and commit what it wrote; done already at this HEAD, or
 * nothing written, is a skip.
 *
 * @param {SeatStep} step
 * @param {() => Promise<StepResult|{ total: number, evidencePath?: string|null }>} writeRows
 */
export async function commitRowsOf(ctx, step, writeRows) {
  const { name, headKey, verb } = step;
  if (ctx.state[headKey] === ctx.head) {
    return creditSkip(name, `no row to move at ${ctx.head.slice(0, 12)}`);
  }
  const written = await writeRows();
  if (written.stop) return written;
  if (written.total === 0) {
    ctx.state[headKey] = ctx.head;
    return skipped(name, `${verb}: 0`, { evidencePath: written.evidencePath });
  }
  return commitWrittenRows(ctx, written, step);
}

/**
 * Each kind's `--seat-missing` pass; a refusal or a missing `seated: N` stops.
 *
 * @returns {Promise<StepResult|{ total: number, evidencePath: string|null }>}
 */
export async function runSeats(ctx, { name, kinds }) {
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
