/**
 * The single halting rule: a surviving Critical finding halts delivery. Every
 * consumer routes through this rather than re-deriving `critical > 0`.
 * Accepts a severity count object or a `Finding[]`; a non-numeric `critical`
 * (e.g. an unparseable-body `null`) is not a halt — the caller owns that path.
 *
 * @param {{ critical?: unknown }|Array<{ severity?: string }>|null|undefined} input
 * @returns {boolean} `true` when at least one surviving Critical is present.
 */
export function hasSurvivingCritical(input) {
  if (Array.isArray(input)) {
    return input.some((finding) => finding?.severity === 'critical');
  }
  const critical = input?.critical;
  return typeof critical === 'number' && critical > 0;
}
