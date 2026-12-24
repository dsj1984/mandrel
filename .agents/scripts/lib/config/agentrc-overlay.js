/**
 * The `.agentrc.local.json` overlay, shared by the runtime resolver and the
 * read-only `sync-agentrc` check so both validate the same effective config.
 */

import path from 'node:path';
import { isObject } from '../json-utils.js';
import { overlayRoot } from './git-roots.js';

const LOCAL_AGENTRC = '.agentrc.local.json';

/**
 * Deep-merge plain objects for the overlay. Arrays and scalars from
 * `override` replace the base value at that key.
 *
 * @param {unknown} base
 * @param {unknown} override
 * @returns {unknown}
 */
export function deepMergeObjects(base, override) {
  if (!isObject(override)) return override;
  if (!isObject(base)) return { ...override };
  const out = { ...base };
  for (const key of Object.keys(override)) {
    out[key] = mergeValue(base[key], override[key]);
  }
  return out;
}

function mergeValue(baseVal, overrideVal) {
  if (isObject(overrideVal) && isObject(baseVal)) {
    return deepMergeObjects(baseVal, overrideVal);
  }
  return overrideVal;
}

/**
 * Merge the project's overlay (located by `overlayRoot`), when present, over
 * the committed config. Throws a parse error naming `.agentrc.local.json`.
 *
 * @param {{ fsImpl: typeof import('node:fs'), projectRoot: string, committed: object, exec?: Function }} opts
 * @returns {{ effective: object, localPath: string|null }}
 */
export function applyLocalOverlay({ fsImpl, projectRoot, committed, exec }) {
  const localPath = path.join(
    overlayRoot(projectRoot, exec, fsImpl),
    LOCAL_AGENTRC,
  );
  if (!fsImpl.existsSync(localPath)) {
    return { effective: committed, localPath: null };
  }
  const local = parseOverlay(fsImpl, localPath);
  return { effective: deepMergeObjects(committed, local), localPath };
}

function parseOverlay(fsImpl, localPath) {
  try {
    return JSON.parse(fsImpl.readFileSync(localPath, 'utf8'));
  } catch (err) {
    const wrapped = new Error(
      `Failed to parse ${LOCAL_AGENTRC}: ${err.message}`,
    );
    wrapped.localPath = localPath;
    throw wrapped;
  }
}

const OPERATOR_HANDLE_REMEDY = `set github.operatorHandle in the gitignored ${LOCAL_AGENTRC} (per-operator), or keep the "@[USERNAME]" placeholder committed in .agentrc.json`;

function isMissingOperatorHandle(e) {
  return (
    e.keyword === 'required' &&
    e.instancePath === '/github' &&
    e.params?.missingProperty === 'operatorHandle'
  );
}

const RETIRED_KEY_REMEDY =
  'if an unknown key was valid before an upgrade, run `npx mandrel migrate`';

/** The key AJV refused by name; its own message leaves the name out. */
function unknownKey(e) {
  return e.params?.additionalProperty ?? e.params?.propertyName;
}

function errorNote(e) {
  if (isMissingOperatorHandle(e)) return ` — ${OPERATOR_HANDLE_REMEDY}`;
  return unknownKey(e) ? `: "${unknownKey(e)}"` : '';
}

/**
 * Render AJV errors for an `.agentrc` validation failure, one string per
 * error. A missing `github.operatorHandle` carries where to put it, an unknown
 * key its name, and the last unknown key the command that removes retired ones.
 *
 * @param {Array<{ instancePath?: string, message?: string, keyword?: string, params?: object }>|null|undefined} errors
 * @returns {string[]}
 */
export function formatAgentrcErrors(errors) {
  const all = errors || [];
  const lastUnknown = all.findLast(unknownKey);
  const remedy = (e) => (e === lastUnknown ? ` — ${RETIRED_KEY_REMEDY}` : '');
  return all.map(
    (e) =>
      `${e.instancePath || '(root)'} ${e.message}${errorNote(e)}${remedy(e)}`,
  );
}
