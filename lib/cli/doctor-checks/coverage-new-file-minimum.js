import { unknownNewFileMinimumIds } from '../../../.agents/scripts/lib/baselines/new-file-minimum.js';

/**
 * A doctor failure for `newFileMinimum` ids that are neither `*` nor a
 * declared component, else `null`.
 *
 * @param {object} gate The effective coverage gate config.
 * @param {string} key Its config path, for the message.
 * @returns {{ ok: false, detail: string, remedy: string } | null}
 */
export function unknownNewFileMinimumFailure(gate, key) {
  const unknown = unknownNewFileMinimumIds(gate);
  if (unknown.length === 0) return null;
  const ids = unknown.map((id) => `"${id}"`).join(', ');
  return {
    ok: false,
    detail: `${key}.newFileMinimum names ${ids}, neither "*" nor a declared component — check-baselines fails closed on it`,
    remedy: `Declare each id under ${key}.components, or remove it from ${key}.newFileMinimum.`,
  };
}
