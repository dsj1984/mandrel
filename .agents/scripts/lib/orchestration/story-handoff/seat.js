/** The seat stage: the CRAP and coverage rows the capture's artifact lets close derive. */

import { isCrapGateEnabled } from '../../close-validation/gates.js';
import { seatableKinds } from '../handoff-gates.js';
import { seatAndCommit } from './seat-commit.js';

/** A coverage gate block that is present and not disabled, as close reads it. */
function isCoverageGateEnabled(config) {
  const block = config?.delivery?.quality?.gates?.coverage;
  return Boolean(block) && typeof block === 'object' && block.enabled !== false;
}

/**
 * The post-capture seat's kinds: CRAP by close's own predicate, coverage
 * when the capture deposits the artifact and its gate is enabled.
 *
 * @param {object} ctx
 * @returns {Array<keyof typeof SEAT_SCRIPTS>}
 */
function seatKinds(ctx) {
  return [
    ...(isCrapGateEnabled(ctx.config) ? ['crap'] : []),
    ...(seatsCoverage(ctx) ? ['coverage'] : []),
  ];
}

/** The capture deposits the artifact the coverage seat reads. */
function seatsCoverage(ctx) {
  return (
    ctx.depositor === 'coverage-capture' && isCoverageGateEnabled(ctx.config)
  );
}

/** @param {object} ctx @returns {Promise<StepResult>} */
export function stepSeat(ctx) {
  return seatAndCommit(ctx, seatableKinds(ctx, seatKinds(ctx)), {
    name: 'seat',
    headKey: 'seatHead',
  });
}
