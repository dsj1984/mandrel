import { Logger } from '../../lib/Logger.js';
import { concurrentMap } from '../../lib/util/concurrent-map.js';
import { isNotFound, withTransientRetry } from './errors.js';

export const DEFAULT_PAGE_CAP = 50;
export const DEFAULT_PER_PAGE = 100;

/** `null` for an empty body (e.g. a 204 DELETE). */
export function parseApiJson(result) {
  const stdout = result?.stdout ?? '';
  if (!stdout.trim()) return null;
  return JSON.parse(stdout);
}

/** One greppable `[gh-api retry]` shape for every call site. */
export function defaultRetryWarn({ attempt, maxAttempts, delay, err, label }) {
  const msg =
    typeof err === 'object' && err && typeof err.message === 'string'
      ? err.message
      : String(err);
  Logger.warn(
    `[gh-api retry] ${label} transient (attempt ${attempt}/${maxAttempts}); ` +
      `retrying in ${delay}ms: ${msg}`,
  );
}

/**
 * PATCH with the transient retries.
 *
 * @returns {Promise<boolean>} false when GitHub answers 404; any other
 *   failure throws.
 */
export async function patchIfPresent(ghFacade, endpoint, body) {
  try {
    await withTransientRetry(
      () => ghFacade.api({ method: 'PATCH', endpoint, body }),
      { label: `PATCH ${endpoint}`, onRetry: defaultRetryWarn },
    );
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

const isLastPage = (batch, items, perPage, stopWhen) =>
  batch.length < perPage || Boolean(stopWhen?.(batch, items));

/**
 * Concatenate pages until a short page lands. Each page retries transient
 * errors on its own, so a blip on page N keeps pages 1..N-1. Hitting the page
 * cap throws (naming endpoint and count) rather than truncating silently.
 * An aborted `signal` throws its reason before the next page is requested.
 * `stopWhen` returning true after a page ends the read with the rows held.
 *
 * @param {{
 *   pageCap?: number,
 *   perPage?: number,
 *   retry?: object,
 *   label?: string,
 *   onRetry?: (info: object) => void,
 *   signal?: AbortSignal,
 *   stopWhen?: (batch: Array<*>, items: Array<*>) => boolean,
 * }} [opts]
 */
export async function paginateRest(ghFacade, endpoint, opts = {}) {
  const pageCap =
    Number.isInteger(opts.pageCap) && opts.pageCap > 0
      ? opts.pageCap
      : DEFAULT_PAGE_CAP;
  const perPage =
    Number.isInteger(opts.perPage) && opts.perPage > 0
      ? opts.perPage
      : DEFAULT_PER_PAGE;
  const label = opts.label ?? `paginateRest ${endpoint}`;
  const onRetry = opts.onRetry ?? defaultRetryWarn;

  const items = [];
  const separator = endpoint.includes('?') ? '&' : '?';

  for (let page = 1; page <= pageCap; page++) {
    opts.signal?.throwIfAborted();
    const result = await withTransientRetry(
      () =>
        ghFacade.api({
          method: 'GET',
          endpoint: `${endpoint}${separator}page=${page}&per_page=${perPage}`,
        }),
      { ...opts.retry, label, onRetry },
    );
    const batch = parseApiJson(result);
    if (!Array.isArray(batch)) return items;
    items.push(...batch);
    if (isLastPage(batch, items, perPage, opts.stopWhen)) return items;
    if (page === pageCap) {
      throw new Error(
        `[paginateRest] page cap exceeded for ${endpoint} ` +
          `(cap=${pageCap}, perPage=${perPage}, collected=${items.length}). ` +
          'Pass a larger pageCap via opts when the caller expects deeper pagination.',
      );
    }
  }
  return items;
}

/**
 * POST one request per edge, `concurrency` in flight; never throws — a failed
 * POST is warned (`describe(edge): message`) and counted.
 *
 * @param {{
 *   edges: Array<*>,
 *   endpointFor: (edge: *) => string,
 *   bodyFor: (edge: *) => object,
 *   describe: (edge: *) => string,
 *   gh: object,
 *   concurrency: number,
 * }} opts
 * @returns {Promise<{ added: number, failed: number }>}
 */
export async function postEdges({
  edges,
  endpointFor,
  bodyFor,
  describe,
  gh,
  concurrency,
}) {
  const perEdge = await concurrentMap(
    edges,
    async (edge) => {
      try {
        await gh.api({
          method: 'POST',
          endpoint: endpointFor(edge),
          body: bodyFor(edge),
        });
        return true;
      } catch (err) {
        Logger.warn(`${describe(edge)}: ${err.message}`);
        return false;
      }
    },
    { concurrency },
  );
  const added = perEdge.filter(Boolean).length;
  return { added, failed: perEdge.length - added };
}
