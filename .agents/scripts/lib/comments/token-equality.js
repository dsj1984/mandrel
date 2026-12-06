// The safety property of every edit: nothing but comments changed.

import { loadAll } from 'js-yaml';

import { parseJs, shellCommentLines } from './inventory.js';

const isComment = (token) =>
  token.type === 'CommentLine' || token.type === 'CommentBlock';

function jsTokens(source, file) {
  return parseJs(source, file)
    .tokens.filter((token) => !isComment(token))
    .map((token) => `${token.type.label}:${JSON.stringify(token.value)}`);
}

/** Every line the shell scanner does not call a comment, blank lines aside. */
function codeLines(source) {
  const comment = shellCommentLines(source);
  return source
    .split('\n')
    .filter((line, index) => !comment[index] && line.trim() !== '')
    .map((line) => line.trimEnd());
}

const FINGERPRINTS = {
  js: (source, file) => jsTokens(source, file).join('\n'),
  yaml: (source) => JSON.stringify(loadAll(source)),
  shell: (source) => codeLines(source).join('\n'),
};

/**
 * True when `before` and `after` differ only in comments: equal non-comment
 * token streams (JS/TS), equal parsed documents (YAML), or equal non-comment
 * lines (shell). A file that no longer parses is not equal.
 *
 * @param {'js' | 'yaml' | 'shell'} lang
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
