/** The seat-static stage: CRAP rows of methods the change removed, pruned before preflight. */

import path from 'node:path';
import { SeatRefusal } from '../../baselines/seat-missing.js';
import { isCrapGateEnabled } from '../../close-validation/gates.js';
import { getBaselines } from '../../config/baselines.js';
import { commitRowsOf } from './seat-commit.js';
import { fixRequired } from './shared.js';

const STEP = Object.freeze({
  name: 'seat-static',
  headKey: 'staticSeatHead',
  kinds: ['crap'],
  verb: 'pruned',
  subject: 'drop rows of removed methods',
});

/**
 * Drop the stale CRAP rows of change-set files; a refusal stops the step.
 *
 * @returns {Promise<StepResult|{ total: number }>}
 */
async function pruneCrapRows(ctx) {
  if (!isCrapGateEnabled(ctx.config)) return { total: 0 };
  try {
    const { pruned } = await ctx.pruneStaleCrap({
      writePath: path.resolve(ctx.cwd, getBaselines(ctx.config).crap.path),
      baseRef: `origin/${ctx.baseBranch}`,
      cwd: ctx.cwd,
    });
    ctx.progress(STEP.name, `pruned ${pruned} stale CRAP row(s)`);
    return { total: pruned };
  } catch (err) {
    if (!(err instanceof SeatRefusal)) throw err;
    return fixRequired(STEP.name, err.message, {
      evidencePath: ctx.writeEvidence('seat-prune', err.message),
      cause: 'seat-refused',
    });
  }
}

export function stepSeatStatic(ctx) {
  return commitRowsOf(ctx, STEP, () => pruneCrapRows(ctx));
}
