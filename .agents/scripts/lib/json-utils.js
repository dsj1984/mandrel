/**
 * json-utils.js — predicates for JSON-shaped data only (no Dates, Maps,
 * Sets, RegExps or class instances).
 */

import fs from 'node:fs';

/**
 * @param {unknown} v
 * @returns {boolean}
 */
export function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Missing or unparsable → `null`; never throws. */
export function readJsonOrNull(file, fsImpl = fs) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
