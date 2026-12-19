/**
 * The coverage minimum a file with no base row must meet. Consumers import
 * this module so a pre-screen applies the gate's exact rule.
 */

import { pathMatchesGlobs, resolveComponents } from './components.js';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Per path: the entry of the first declared component (skipping `*`) that
 * matches and has one, else `newFileMinimum["*"]`, else `floors["*"]`, else
 * `null`. The chosen entry is used whole; there is no per-axis merge.
 *
 * @param {object} [gateBlock] The coverage gate config.
 * @returns {(path: string) => Record<string, number> | null}
 */
export function resolveNewFileMinimum(gateBlock) {
  const minimums = isRecord(gateBlock?.newFileMinimum)
    ? gateBlock.newFileMinimum
    : {};
  let fallback = null;
  if (isRecord(minimums['*'])) fallback = minimums['*'];
  else if (isRecord(gateBlock?.floors?.['*'])) fallback = gateBlock.floors['*'];
  const scoped = Object.entries(resolveComponents(gateBlock)).filter(
    ([id]) => id !== '*' && isRecord(minimums[id]),
  );
  return (path) => {
    const hit = scoped.find(([, globs]) => pathMatchesGlobs(path, globs));
    return hit ? minimums[hit[0]] : fallback;
  };
}

/**
 * Ids under `newFileMinimum` that are neither `*` nor a key of `components`.
 *
 * @param {object} [gateBlock]
 * @returns {string[]}
 */
export function unknownNewFileMinimumIds(gateBlock) {
  const minimums = gateBlock?.newFileMinimum;
  if (!isRecord(minimums)) return [];
  const declared = isRecord(gateBlock.components) ? gateBlock.components : {};
  return Object.keys(minimums).filter(
    (id) => id !== '*' && !Object.hasOwn(declared, id),
  );
}
