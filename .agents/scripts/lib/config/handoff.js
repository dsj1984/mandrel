/** `delivery.handoff`: consumer checks the handoff runs beside the built-in ones. */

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

/** Whether the held review may start beside preflight once the fast lane is clean. */
export function getEarlyReview(config) {
  return config?.delivery?.handoff?.earlyReview === true;
}
