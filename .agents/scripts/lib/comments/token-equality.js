// The safety property of every edit: nothing but comments changed.

import { loadAll } from 'js-yaml';

import { jsTokens } from './js-tokens.js';

const FINGERPRINTS = {
  js: (source, file) => jsTokens(source, file).join(''),
  yaml: (source) => JSON.stringify(loadAll(source)),
};

/**
 * True when `before` and `after` differ only in comments: equal non-comment
 * token streams (JS/TS) or equal parsed documents (YAML). A file that no longer parses is not equal.
 *
 * @param {'js' | 'yaml'} lang
 * @param {string} before
 * @param {string} after
 * @param {string} file
 */
export function sameCode(lang, before, after, file) {
  const fingerprint = FINGERPRINTS[lang];
  try {
    return fingerprint(before, file) === fingerprint(after, file);
  } catch {
    return false;
  }
}
