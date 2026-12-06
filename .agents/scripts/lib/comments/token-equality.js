// The safety property of every edit: nothing but comments changed.

import { loadAll } from 'js-yaml';

import { parseJs } from './inventory.js';

const isComment = (token) =>
  token.type === 'CommentLine' || token.type === 'CommentBlock';

function jsTokens(source, file) {
  return parseJs(source, file)
    .tokens.filter((token) => !isComment(token))
    .map((token) => `${token.type.label}:${JSON.stringify(token.value)}`);
}

const FINGERPRINTS = {
  js: (source, file) => jsTokens(source, file).join('\n'),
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
