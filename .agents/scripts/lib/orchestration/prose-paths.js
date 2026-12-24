/**
 * The one matcher for a file path written in prose: at least one `/` and a
 * dotted extension. URLs and absolute paths are not repo paths.
 */

const WORD = '[\\p{L}\\p{N}_@.+$-]';
/** Route segments: `[slug]`, `[[...slug]]`, `(group)`. */
const BRACKETED = '\\[{1,2}[\\w.-]+\\]{1,2}|\\([\\w.-]+\\)';
const SEGMENT = `(?:${WORD}|${BRACKETED})`;
const EXTENSION = '[\\p{L}\\p{N}]+(?:-[\\p{L}\\p{N}]+)*';

/** The lookahead refuses half a token: `lib/v1.2/x`, `tests/a.test*.js`. */
const PROSE_PATH_RE = new RegExp(
  `(?:^|[\\s\`'"([<=,|])(?:\\.{1,2}/)*(?![$+-])` +
    `((?:${SEGMENT}+/)+${SEGMENT}*\\.${EXTENSION})(?![\\p{L}\\p{N}_/*{<$-])`,
  'gmu',
);

/** A dot run outside brackets is a git range (`origin/main...HEAD`). */
const DOT_RUN_RE = /(?:^|[^[(.])\.\./;

/**
 * @param {unknown} text
 * @returns {string[]} Deduplicated, in order of first appearance.
 */
export function extractProsePaths(text) {
  if (typeof text !== 'string') return [];
  const found = [...text.matchAll(PROSE_PATH_RE)].map((match) => match[1]);
  return [...new Set(found)].filter(
    // A path without a letter is a ratio or a version: `0.5/1.5`.
    (path) => !DOT_RUN_RE.test(path) && /\p{L}/u.test(path),
  );
}
