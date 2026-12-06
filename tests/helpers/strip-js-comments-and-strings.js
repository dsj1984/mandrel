/**
 * Blanks comments and string/template literals to spaces. Output length equals
 * input length and every newline keeps its index, so a match index or line
 * number in the result addresses the same place in the raw source.
 *
 * A grep aid, not a parser: template interpolations are blanked with their
 * template, and regex literals are not recognised.
 */
export function stripJsCommentsAndStrings(source) {
  const src = source ?? '';
  let out = '';
  let i = 0;
  const blankTo = (end) => {
    for (; i < end; i += 1) out += src[i] === '\n' ? '\n' : ' ';
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      blankTo(close === -1 ? src.length : close + 2);
    } else if (ch === '/' && src[i + 1] === '/') {
      const eol = src.indexOf('\n', i);
      blankTo(eol === -1 ? src.length : eol);
    } else if (ch === '"' || ch === "'" || ch === '`') {
      blankTo(literalEnd(src, i));
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Index just past the literal opening at `start`; a quoted one stops at an unescaped newline. */
function literalEnd(src, start) {
  const quote = src[start];
  let end = start + 1;
  while (end < src.length && src[end] !== quote) {
    if (src[end] === '\\') {
      end += 2;
      continue;
    }
    if (src[end] === '\n' && quote !== '`') return end;
    end += 1;
  }
  return Math.min(src.length, end + 1);
}
