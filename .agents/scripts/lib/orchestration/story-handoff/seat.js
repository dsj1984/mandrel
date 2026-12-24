/** The seat stage: the CRAP and coverage rows the capture's artifact yields. */

import { isCrapGateEnabled } from '../../close-validation/gates.js';
import { seatableKinds } from '../handoff-gates.js';
import { commitRowsOf, runSeats } from './seat-commit.js';

/** A coverage gate block that is present and not disabled. */
function isCoverageGateEnabled(config) {
  const block = config?.delivery?.quality?.gates?.coverage;
  return Boolean(block) && typeof block === 'object' && block.enabled !== false;
}

/**
 * The post-capture seat's kinds: CRAP by the gate list's own predicate, coverage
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
    kinds: seatableKinds(ctx, seatKinds(ctx)),
    verb: 'seated',
    subject: 'seat rows for new methods',
  };
  return commitRowsOf(ctx, step, () => runSeats(ctx, step));
}
