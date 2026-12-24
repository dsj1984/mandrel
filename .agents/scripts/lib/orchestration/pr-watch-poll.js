/**
 * pr-watch-poll.js — the pure outcome helpers and the bounded poll loop
 * behind `watchPrToTerminal` (pr-watch.js).
 */

import { rateLimitKind } from '../gh-rate-limit.js';
import { isTransportFailure } from '../gh-transport.js';
import { checkVerdict, classifyRequiredCheck } from './check-state.js';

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

export function parseGhPrChecks(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (trimmed.length === 0) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e) => e && typeof e === 'object' && typeof e.name === 'string',
    );
  } catch {
    return [];
  }
}

/** `{ checkName: outcome }`; a repeated name (matrix, retry) — last wins. */
export function reduceOutcomes(entries) {
  const out = {};
  for (const e of entries) {
    out[e.name] = classifyRequiredCheck(e);
  }
  return out;
}

/** Only `'pending'` is non-terminal (the classifier collapses running states). */
export function allTerminal(outcomes) {
  for (const v of Object.values(outcomes)) {
    if (v === 'pending') return false;
  }
  return true;
}

/** Slow CI, not red: "re-arm the watch", never "the change is broken". */
const STILL_RUNNING = 'still-running';

/** Leftover `'pending'` → `'still-running'` (the schema forbids pending). */
export function promotePendingToStillRunning(outcomes) {
  const out = {};
  for (const [k, v] of Object.entries(outcomes)) {
    out[k] = v === 'pending' ? STILL_RUNNING : v;
  }
  return out;
}

/** A genuinely red check: the hard stop that consumes no resume budget. */
export function hasFailingCheck(outcomes) {
  return Object.values(outcomes).some((v) => checkVerdict(v) === 'fail');
}

async function identityDiscount(_entries, outcomes) {
  return outcomes;
}

/**
 * A transient `gh` failure is skipped; `maxPolls` bounds a broken `gh`.
 *
 * @param {{ warn?: Function }} opts.logger
 * @returns {Promise<{ outcomes: object, polls: number }>}
 */
export async function pollUntilTerminal({
  prUrl,
  cwd,
  repo = null,
  outcomes,
  polls,
  maxPolls,
  ghPrChecksFn,
  pollIntervalMs,
  sleepFn,
  discountFn = identityDiscount,
  logger,
}) {
  let currentOutcomes = outcomes;
  let currentPolls = polls;
  while (!allTerminal(currentOutcomes) && currentPolls < maxPolls) {
    await sleepFn(pollIntervalMs);
    currentPolls += 1;
    const probe = await ghPrChecksFn({ prUrl, cwd, repo });
    const entries = parseGhPrChecks(probe.stdout);
    if (entries.length === 0 && probe.status !== 0 && probe.status !== 8) {
      logger.warn?.(
        `[Watcher] gh pr checks transient failure (status=${probe.status}): ${probe.stderr}`,
      );
      continue;
    }
    currentOutcomes = await discountFn(entries, reduceOutcomes(entries));
  }
  return { outcomes: currentOutcomes, polls: currentPolls };
}
