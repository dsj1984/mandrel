/** The seat-static stage: maintainability rows, which need no capture, seated before preflight. */

import path from 'node:path';
import { SeatRefusal } from '../../baselines/seat-missing.js';
import { isCrapGateEnabled } from '../../close-validation/gates.js';
import { getBaselines } from '../../config/baselines.js';
import { seatAndCommit } from './seat-commit.js';
import { fixRequired } from './shared.js';

/**
 * Drop the stale CRAP rows of change-set files; a refusal stops the step.
 *
 * @returns {Promise<StepResult|{ total: number }>}
 */
async function pruneCrapRows(ctx, name) {
  if (!isCrapGateEnabled(ctx.config)) return { total: 0 };
  try {
    const { pruned } = await ctx.pruneStaleCrap({
      writePath: path.resolve(ctx.cwd, getBaselines(ctx.config).crap.path),
      baseRef: `origin/${ctx.baseBranch}`,
      cwd: ctx.cwd,
    });
    ctx.progress(name, `pruned ${pruned} stale CRAP row(s)`);
    return { total: pruned };
  } catch (err) {
    if (!(err instanceof SeatRefusal)) throw err;
    return fixRequired(name, err.message, {
      evidencePath: ctx.writeEvidence('seat-prune', err.message),
      cause: 'seat-refused',
    });
  }
}

/** Static MI needs no capture, so its seat runs before preflight. */
function staticSeatKinds(config) {
  const mi = config?.delivery?.quality?.gates?.maintainability?.enabled;
  return mi === false ? [] : ['maintainability'];
}

/** @param {object} ctx @returns {Promise<StepResult>} */
export function stepSeatStatic(ctx) {
  return seatAndCommit(ctx, staticSeatKinds(ctx.config), {
    name: 'seat-static',
    headKey: 'staticSeatHead',
    prune: pruneCrapRows,
  });
}
