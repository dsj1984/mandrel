/**
 * `delivery.ci`. `autoMerge: 'strict'` leaves the merge to the operator. The
 * branch's required checks are the only merge gate, so nothing else is set
 * here.
 */

export const CI_DELIVERY_DEFAULTS = Object.freeze({ autoMerge: 'trust-ci' });

/**
 * Accepts the full config, the `delivery` bag, or the `ci` bag; an invalid
 * value degrades to the default.
 *
 * @returns {{ autoMerge: 'trust-ci' | 'strict' }}
 */
export function getCiDelivery(config) {
  const ci = config?.delivery?.ci ?? config?.ci ?? config ?? {};
  const known = ci.autoMerge === 'trust-ci' || ci.autoMerge === 'strict';
  return { autoMerge: known ? ci.autoMerge : CI_DELIVERY_DEFAULTS.autoMerge };
}
