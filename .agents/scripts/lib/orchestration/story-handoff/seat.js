/** The seat stage: the CRAP and coverage rows the capture's artifact lets close derive. */

import { isCrapGateEnabled } from '../../close-validation/gates.js';
import { seatableKinds } from '../handoff-gates.js';
import { commitRowsOf, runSeats } from './seat-commit.js';

/** A coverage gate block that is present and not disabled, as close reads it. */
function isCoverageGateEnabled(config) {
  const block = config?.delivery?.quality?.gates?.coverage;
  return Boolean(block) && typeof block === 'object' && block.enabled !== false;
}

/**
 * The post-capture seat's kinds: CRAP by close's own predicate, coverage
 * when the capture deposits the artifact and its gate is enabled.
 *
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

export function stepSeat(ctx) {
  const step = {
    name: 'seat',
    headKey: 'seatHead',
    kinds: seatableKinds(ctx, seatKinds(ctx)),
    verb: 'seated',
    subject: 'seat rows for new methods',
  };
  return commitRowsOf(ctx, step, () => runSeats(ctx, step));
}
