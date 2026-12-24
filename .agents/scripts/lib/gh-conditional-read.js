/**
 * gh-conditional-read.js — REST reads GitHub does not charge for: a GET that
 * carries the ETag of its last answer gets a free 304 while nothing changed.
 */

/**
 * GitHub's 304. `gh api` exits 1 on one and says so on stderr; the status line
 * is on stdout only with `--include`.
 *
 * @param {{ stdout?: string, stderr?: string }|string|null|undefined} result
 */
export function isNotModified(result) {
  return (
    /^HTTP\/\S+ 304\b/.test(String(result?.stdout ?? '')) ||
    /^gh: HTTP 304\b/m.test(String(result?.stderr ?? ''))
  );
}

/** The header block `--include` prints before the body. */
const HEADER_BLOCK = /^HTTP\/[\s\S]*?\r?\n\r?\n/;

/** @returns {string} the headers `text` starts with, or `''`. */
export function headerBlockOf(text) {
  return HEADER_BLOCK.exec(text)?.[0] ?? '';
}

/** An answer printed without headers has no ETag and is all body. */
function splitHeaders(result) {
  const text = typeof result === 'string' ? result : result?.stdout;
  const headers = headerBlockOf(String(text ?? ''));
  if (!headers) return { etag: null, answer: result };
  return {
    etag: /^etag:[ \t]*(\S+)/im.exec(headers)?.[1] ?? null,
    answer: text.slice(headers.length),
  };
}

/**
 * GET an endpoint, sending the ETag of its last answer: GitHub charges no
 * request for a 304, which returns that answer again. An answer without an
 * ETag is not kept, so the next read is a plain one.
 *
 * @param {Function} api
 * @param {(answer: object|string) => unknown} parse
 * @returns {(endpoint: string) => Promise<unknown>} the parsed body.
 */
export function createConditionalRead(api, parse) {
  /** @type {Map<string, { etag: string, body: unknown }>} */
  const answers = new Map();
  return async (endpoint) => {
    const last = answers.get(endpoint);
    const result = await api({
      method: 'GET',
      endpoint,
      include: true,
      ifNoneMatch: last?.etag,
    });
    if (last && isNotModified(result)) return last.body;
    const { etag, answer } = splitHeaders(result);
    const body = parse(answer);
    if (etag) answers.set(endpoint, { etag, body });
    else answers.delete(endpoint);
    return body;
  };
}
