// The code-token fingerprint of a JS/TS file, comments excluded.

import { parseJs } from './inventory.js';

const isComment = (token) =>
  token.type === 'CommentLine' || token.type === 'CommentBlock';

const isCode = (token) => !isComment(token) && token.type.label !== 'eof';
const render = (token) => `${token.type.label}:${JSON.stringify(token.value)}`;

/**
 * Each code token, on a new line when a line break precedes it in source:
 * semicolon insertion depends on that, so joining two lines is a code change.
 */
export function jsTokens(source, file) {
  const tokens = parseJs(source, file).tokens.filter(isCode);
  const broken = (token, i) =>
    i > 0 && token.loc.start.line > tokens[i - 1].loc.end.line;
  return tokens.map(
    (token, i) => (broken(token, i) ? '\n' : ' ') + render(token),
  );
}
