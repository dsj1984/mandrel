/**
 * check-read-fault.js — tells a required-check read that got no answer from
 * one that answered with an empty set.
 */

import { rateLimitKind } from '../gh-rate-limit.js';
import { isTransportFailure } from '../gh-transport.js';

/** How `gh` prints GitHub's status, on an API error and a GraphQL one alike. */
const HTTP_ERROR = /\bHTTP ([45]\d\d)\b/;

/** Statuses the same read would get again: no access, or nothing there. */
const REFUSAL_STATUSES = new Set(['401', '403', '404']);

/**
 * Proof that a check read got no answer, which an empty required set is not.
 * Keyed on the HTTP status `gh` prints, never on its prose: `null` leaves an
 * unexplained non-zero exit to the caller.
 *
 * @param {{ stderr?: string, readFailed?: boolean }} probe
 * @returns {{ kind: 'refused'|'failed', detail: string }|null} `refused`: a
 *   retry cannot help.
 */
export function readFaultOf(probe) {
  const detail = String(probe.stderr ?? '').trim();
  const status = HTTP_ERROR.exec(detail)?.[1];
  const limited = rateLimitKind(detail) !== null;
  if (REFUSAL_STATUSES.has(status) && !limited) {
    return { kind: 'refused', detail };
  }
  const failed =
    probe.readFailed || status || limited || isTransportFailure(probe);
  return failed ? { kind: 'failed', detail } : null;
}
