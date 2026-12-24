/**
 * cached-fetch.js — coalesce redundant `git fetch origin <ref>` calls (they
 * contend on `packed-refs.lock`) by caching successes per `(cwd, ref)` for a
 * window.
 */

import { gitFetchWithRetry as defaultGitFetchWithRetry } from '../git-utils.js';

const DEFAULT_WINDOW_MS = 30_000;

/** Cache state keyed by `(cwd, ref)`; constructible for isolated tests. */
export class FetchCache {
  constructor({ now = () => Date.now() } = {}) {
    /** @type {Map<string, number>} */
    this._lastFetchAt = new Map();
    this._now = now;
  }

  static _key(cwd, ref) {
    return `${cwd}\u0000${ref}`;
  }

  shouldFetch(cwd, ref, windowMs = DEFAULT_WINDOW_MS) {
    const key = FetchCache._key(cwd, ref);
    const last = this._lastFetchAt.get(key);
    if (last === undefined) return true;
    return this._now() - last >= windowMs;
  }

  recordFetch(cwd, ref) {
    this._lastFetchAt.set(FetchCache._key(cwd, ref), this._now());
  }

  reset() {
    this._lastFetchAt.clear();
  }

  size() {
    return this._lastFetchAt.size;
  }
}

const moduleCache = new FetchCache();

export function __resetModuleCache() {
  moduleCache.reset();
}

export function __moduleCacheSize() {
  return moduleCache.size();
}

/**
 * @param {string} ref  `''` fetches without a ref.
 * @param {FetchCache} [opts.cache]
 * @param {typeof defaultGitFetchWithRetry} [opts.fetchFn]
 * @returns {Promise<{ status: 0, cached: true, attempts: 0 } | { status: number, stdout: string, stderr: string, attempts: number, cached: false }>}
 */
export async function cachedGitFetch(
  cwd,
  ref,
  {
    windowMs = DEFAULT_WINDOW_MS,
    cache = moduleCache,
    fetchFn = defaultGitFetchWithRetry,
  } = {},
) {
  if (!cache.shouldFetch(cwd, ref, windowMs)) {
    return { status: 0, cached: true, attempts: 0 };
  }
  const args = ref ? [ref] : [];
  const result = await fetchFn(cwd, ...args);
  if (result.status === 0) {
    cache.recordFetch(cwd, ref);
  }
  return { ...result, cached: false };
}

export const __DEFAULT_WINDOW_MS = DEFAULT_WINDOW_MS;
