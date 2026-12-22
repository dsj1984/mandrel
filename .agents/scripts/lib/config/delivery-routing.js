/**
 * `delivery.routing`: spawn boot context, landing and session titles.
 * `roleScopedAgents: false` falls every converted spawn back to
 * `general-purpose` with the full closure — a revert that drops no gate.
 */

export const DELIVERY_ROUTING_DEFAULTS = Object.freeze({
  roleScopedAgents: true,
  /** Land through merge in one close; opt out with `--no-wait-merge`. */
  closeAndLand: true,
  /** Retitle the host session with a state glyph (`session-title.js`). */
  sessionTitles: true,
});

/**
 * Accepts the full config, the `delivery` bag, or the `routing` bag.
 *
 * @returns {{
 *   roleScopedAgents: boolean,
 *   closeAndLand: boolean,
 *   sessionTitles: boolean,
 * }}
 */
export function getDeliveryRouting(config) {
  const routing = config?.delivery?.routing ?? config?.routing ?? config ?? {};
  const flag = (key) =>
    typeof routing[key] === 'boolean'
      ? routing[key]
      : DELIVERY_ROUTING_DEFAULTS[key];
  return {
    roleScopedAgents: flag('roleScopedAgents'),
    closeAndLand: flag('closeAndLand'),
    sessionTitles: flag('sessionTitles'),
  };
}
