/**
 * commit-body.js — the body of the handoff's own baseline commits, each line
 * bounded to commitlint's `body-max-line-length` (100), never by bypassing the
 * project's hook; a refusal is described by the rule the hook named.
 */

const BODY_LINE_MAX = 100;

const ROW_PREFIX = '- ';
const CONTINUATION = '  ';
const LEFT_ELLIPSIS = '…/';

/** Keep the path's tail, cut at a segment boundary. */
function truncatePathLeft(rowPath, max) {
  if (rowPath.length <= max) return rowPath;
  const tail = rowPath.slice(rowPath.length - (max - LEFT_ELLIPSIS.length));
  const cut = tail.indexOf('/');
  const kept = cut >= 0 && cut < tail.length - 1 ? tail.slice(cut + 1) : tail;
  return `${LEFT_ELLIPSIS}${kept}`;
}

function truncateRight(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** `- <path>: <detail>`, or the path then an indented detail line. */
function formatBodyRow(rowPath, detail) {
  const oneLine = `${ROW_PREFIX}${rowPath}: ${detail}`;
  if (oneLine.length <= BODY_LINE_MAX) return [oneLine];
  return [
    `${ROW_PREFIX}${truncatePathLeft(rowPath, BODY_LINE_MAX - ROW_PREFIX.length)}`,
    `${CONTINUATION}${truncateRight(detail, BODY_LINE_MAX - CONTINUATION.length)}`,
  ];
}

/** Re-flow over-long rows (split at the last `: `); cut other long lines. */
export function boundBody(body) {
  return body
    .split('\n')
    .flatMap((line) => {
      if (line.length <= BODY_LINE_MAX) return [line];
      const split = line.lastIndexOf(': ');
      if (!line.startsWith(ROW_PREFIX) || split < 0) {
        return [truncateRight(line, BODY_LINE_MAX)];
      }
      return formatBodyRow(
        line.slice(ROW_PREFIX.length, split),
        line.slice(split + 2),
      );
    })
    .join('\n');
}

/**
 * The commitlint rule(s) the hook printed, else its last line.
 *
 * @param {string} output a refused `git commit`'s output.
 */
export function describeCommitRefusal(output) {
  const text = String(output ?? '');
  const rules = [
    ...new Set([...text.matchAll(/\[([a-z][a-z0-9-]*)\]/g)].map((m) => m[1])),
  ];
  if (rules.length > 0)
    return `commit-msg hook refused it [${rules.join(', ')}]`;
  const lines = text.split('\n').map((l) => l.trim());
  return truncateRight(lines.filter(Boolean).at(-1) ?? 'unknown', 200);
}
