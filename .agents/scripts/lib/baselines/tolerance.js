/**
 * The one reading of a gate's `tolerance` (`{ kind, value }`): `absolute` is
 * points, `percent` is a share of the base value, so 0 at a base of 0.
 */

/** Keeps a move of exactly the tolerance from landing under it as a float. */
const FLOAT_SLACK = 1e-9;

/**
 * Points a value may move from `base`.
 *
 * @param {{ kind?: string, value?: number } | null | undefined} tolerance
 * @param {number} base
 */
export function toleranceMargin(tolerance, base) {
  const value = Number(tolerance?.value);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return tolerance.kind === 'percent' ? (Math.abs(base) * value) / 100 : value;
}

/**
 * The gate's rule: a worsened axis is tolerated only while it moved by less
 * than the margin.
 *
 * @param {{ delta: number, base: number }} move
 * @param {{ kind?: string, value?: number } | null | undefined} tolerance
 */
export function exceedsTolerance({ delta, base }, tolerance) {
  return delta > 0 && delta >= toleranceMargin(tolerance, base) - FLOAT_SLACK;
}

/**
 * The previews' rule for a move of `delta` from `base`. It is the gate's,
 * except that an absolute tolerance also passes a move of exactly its value.
 *
 * @param {number} delta
 * @param {number} base
 * @param {{ kind?: string, value?: number }} tolerance
 */
export function passesPreviewTolerance(delta, base, tolerance) {
  return tolerance.kind === 'percent'
    ? !exceedsTolerance({ delta, base }, tolerance)
    : delta <= toleranceMargin(tolerance, base) + FLOAT_SLACK;
}
