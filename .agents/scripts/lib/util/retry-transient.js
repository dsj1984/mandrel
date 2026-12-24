/**
 * retry-transient.js — one bounded retry for a transport-class failure (a
 * spawn timeout, DNS or connection error, HTTP 5xx, secondary rate limit), so
 * a single network blip never blocks a Story. Every call site classifies
 * through `isTransientFailure`, so they agree on what is worth retrying.
 *
 * @module lib/util/retry-transient
 */

import { retryAfterMsOf } from '../gh-rate-limit.js';
import { defaultSleep } from './sleep.js';

/** Waits between attempts: three attempts in all. */
const TRANSIENT_BACKOFF_MS = Object.freeze([2_000, 6_000]);

/**
 * A refusal a retry cannot change; it wins over any transport match. A 403
 * naming a secondary rate limit is GitHub's throttle, not a refusal.
 */
const NEVER_TRANSIENT =
  /requires authentication|not logged into|authentication (required|failed)|bad credentials|(http|returned error:) 40[134]\b(?![^\n]*secondary rate limit)|permission|denied|not permitted|forbidden|protected branch|branch protection|review required|approving review|required_status_checks|not found|could not resolve to a/i;

const TRANSPORT_CLASS =
  /etimedout|timed out|enotfound|econnrefused|econnreset|eai_again|dial tcp|error connecting to|could not resolve host|network is unreachable|connection (refused|reset|closed)|unable to access|could not read from remote|remote end hung up|early eof|tls handshake|http 5\d\d\b|returned error: 5\d\d\b|\b50[0-4] (internal server error|bad gateway|service unavailable|gateway time-?out)|secondary rate limit|base branch was modified/i;

const TRANSPORT_ERROR_NAMES = new Set([
  'GhExecTimeoutError',
  'GhTransportError',
]);

const SPAWN_TIMEOUT_CODES = new Set(['ETIMEDOUT']);

/** @param {unknown} failure */
function failureText(failure) {
  if (failure == null) return '';
  if (typeof failure !== 'object') return String(failure);
  const f = /** @type {Record<string, unknown>} */ (failure);
  return [f.stderr, f.message, f.detail, f.reason]
    .filter((part) => part != null)
    .join('\n');
}

/**
 * Whether `failure` — a string, a thrown error, or a `{ stderr, timedOut }`
 * result — is a transport-class failure worth retrying.
 */
export function isTransientFailure(failure) {
  const text = failureText(failure);
  if (NEVER_TRANSIENT.test(text)) return false;
  if (typeof failure === 'object' && failure !== null) {
    const f = /** @type {Record<string, any>} */ (failure);
    if (f.timedOut === true) return true;
    if (TRANSPORT_ERROR_NAMES.has(f.name)) return true;
    if (SPAWN_TIMEOUT_CODES.has(f.code)) return true;
  }
  return TRANSPORT_CLASS.test(text);
}

/** The backoff, never shorter than a `Retry-After` the failure carries. */
function waitMs(backoffMs, failure) {
  return Math.max(backoffMs, retryAfterMsOf(failure));
}

/**
 * Run `operation` until it succeeds, fails with something not transient, or
 * runs out of attempts; the last result (or throw) is the caller's.
 *
 * @template T
 * @param {(attempt: number) => T|Promise<T>} operation
 * @param {{
 *   failureOf?: (result: T) => unknown,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   backoffMs?: readonly number[],
 * }} [opts] `failureOf` maps a returned result to its failure, `null` on
 *   success; without it only a throw counts as a failure.
 * @returns {Promise<T>}
 */
export async function retryTransient(
  operation,
  {
    failureOf = () => null,
    sleepFn = defaultSleep,
    backoffMs = TRANSIENT_BACKOFF_MS,
  } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt > backoffMs.length;
    let result;
    try {
      result = await operation(attempt);
    } catch (err) {
      if (last || !isTransientFailure(err)) throw err;
      await sleepFn(waitMs(backoffMs[attempt - 1], err));
      continue;
    }
    const failure = failureOf(result);
    if (failure == null || last || !isTransientFailure(failure)) return result;
    await sleepFn(waitMs(backoffMs[attempt - 1], failure));
  }
}
