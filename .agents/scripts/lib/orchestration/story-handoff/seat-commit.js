/** The commit both seat stages make of the baseline rows they wrote, and the `--seat-missing` passes. */

import path from 'node:path';
import {
  moveOverCommit,
  recordResult,
  resultOf,
  settingsCommandOf,
} from './results.js';
import {
  changedPaths,
  creditSkip,
  fixRequired,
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
  { name, verb, subject },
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
  moveOverCommit(ctx, paths);
  return ran(name, `${verb} ${total} row(s) and committed them`, {
    evidencePath,
  });
}

/**
 * `kinds` the baselines the step seats, when a deferral can change them.
 * `verb` and `subject` name what the step does to rows, in its result and in
 * its commit.
 *
 * @typedef {{ name: string, kinds?: string[], verb: string, subject: string }} SeatStep
 */

/**
 * Run `writeRows` and commit what it wrote; done already for this content, or
 * nothing written, is a skip.
 *
 * @param {SeatStep} step
 * @param {() => Promise<StepResult|{ total: number, evidencePath?: string|null }>} writeRows
 */
export async function commitRowsOf(ctx, step, writeRows) {
  const { name, kinds, verb } = step;
  const command = settingsCommandOf(ctx, { cmd: name, args: kinds });
  if (resultOf(ctx, name, command)) {
    return creditSkip(name, 'no row to move for this content');
  }
  const written = await writeRows();
  if (written.stop) return written;
  const settled =
    written.total === 0
      ? skipped(name, `${verb}: 0`, { evidencePath: written.evidencePath })
      : await commitWrittenRows(ctx, written, step);
  if (!settled.stop) recordResult(ctx, name, command);
  return settled;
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
