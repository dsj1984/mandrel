/** `delivery.handoff`: consumer checks the handoff runs beside close's gates. */

const isStringArray = (v) =>
  Array.isArray(v) && v.every((a) => typeof a === 'string');

const isCheck = (c) =>
  typeof c?.cmd === 'string' &&
  c.cmd.length > 0 &&
  (c.args === undefined || isStringArray(c.args));

function checksAt(config, key) {
  const checks = config?.delivery?.handoff?.[key];
  if (!Array.isArray(checks)) return [];
  return checks
    .filter(isCheck)
    .map(({ cmd, args }) => ({ cmd, args: args ?? [] }));
}

/**
 * @returns {Array<{ cmd: string, args: string[] }>}
 */
export function getPostSeatChecks(config) {
  return checksAt(config, 'postSeatChecks');
}

/**
 * @returns {Array<{ cmd: string, args: string[] }>}
 */
export function getFirstChecks(config) {
  return checksAt(config, 'firstChecks');
}
