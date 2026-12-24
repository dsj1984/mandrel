/**
 * What a merge queue changes about the wait: over GraphQL each green poll
 * reads the PR's place in it; over REST that place is unreadable and no poll
 * can land the PR, so green polls slow down instead.
 */

import { prTransportOf } from '../../../gh-exec.js';
import { BRANCH_RULES } from '../../../gh-pr-rest.js';
import { findPrimaryLimit } from '../../../gh-rate-limit.js';
import { landingStatusOf, pollIntervalMs } from '../../merge-poll.js';

/**
 * `inMergeQueue` and `mergeQueueEnqueuedAt` for an open PR whose gate is
 * green, the only state GitHub enqueues from; both `undefined` otherwise, so the common poll
 * pays no extra call, and over REST, which cannot answer. An enqueued PR has
 * no auto-merge request and can read BLOCKED — neither is a disarm. The
 * enqueue time is `null` when unreadable.
 */
export async function readMergeQueueMembership({
  view,
  gateStatus,
  gh,
  ghTimeoutMs,
  readMergeQueueStateFn,
}) {
  const prNodeId = view?.id;
  if (view?.state !== 'OPEN' || gateStatus !== 'success' || !prNodeId) {
    return {};
  }
  if ((await prTransportOf(gh)) === 'rest') return {};
  const queue = await readMergeQueueStateFn({
    prNodeId,
    gh,
    timeoutMs: ghTimeoutMs,
  });
  if (queue?.limit) throw queue.limit;
  return typeof queue?.inQueue === 'boolean'
    ? {
        inMergeQueue: queue.inQueue,
        mergeQueueEnqueuedAt: queue.enqueuedAt || null,
      }
    : {};
}

const QUEUED_MAX_INTERVAL_MS = 120_000;

/** Sessions share one request count, so their polls must not fall in step. */
const QUEUED_SPREAD = 0.1;

/**
 * The interval of a green PR that a merge queue lands, over REST: no poll can
 * merge it, and its place in the queue is unreadable. Doubles from the
 * ordinary interval, and never sleeps past `leftMs`, where the wait ends.
 *
 * @param {{ slowPolls: number, intervalSeconds: number, leftMs: number,
 *   random: number }} args `slowPolls`: such polls in a row before this one;
 *   `random`: 0 to 1.
 */
function queuedPollIntervalMs({ slowPolls, intervalSeconds, leftMs, random }) {
  const ordinaryMs = intervalSeconds * 1000;
  const grownMs = Math.min(ordinaryMs * 2 ** slowPolls, QUEUED_MAX_INTERVAL_MS);
  const spreadMs = Math.round(grownMs * (1 + QUEUED_SPREAD * random));
  return Math.max(ordinaryMs, Math.min(spreadMs, leftMs));
}

/**
 * The wait's next interval; `slowPolls` counts the slow ones in a row.
 *
 * @param {{ state: { slowPolls: number }, probe: object,
 *   waitedMs: number, cumulativeMs: number, limits: object,
 *   slowSpread: number|null }} args
 * @returns {{ intervalMs: number, slowPolls: number }}
 */
export function nextCadence({
  state,
  probe,
  waitedMs,
  cumulativeMs,
  limits,
  slowSpread,
}) {
  const { intervalSeconds } = limits;
  if (slowSpread === null) {
    const intervalMs = pollIntervalMs(landingStatusOf(probe), intervalSeconds);
    return { intervalMs, slowPolls: 0 };
  }
  const { slowPolls } = state;
  const leftMs = Math.min(
    limits.maxWaitSeconds * 1000 - waitedMs,
    limits.maxBudgetSeconds * 1000 - cumulativeMs,
  );
  return {
    intervalMs: queuedPollIntervalMs({
      slowPolls,
      intervalSeconds,
      leftMs,
      random: slowSpread,
    }),
    slowPolls: slowPolls + 1,
  };
}

/**
 * `gh` for one merge wait: each base's rules are read once, failed or not,
 * and every later reader gets that answer. A read that a used-up rate limit
 * refused is no answer, so it is made again.
 *
 * @template {{ api?: Function }} T
 * @param {T} gh
 * @returns {T}
 */
export function readingRulesOnce(gh) {
  if (typeof gh?.api !== 'function') return gh;
  const answers = new Map();
  const api = (request = {}) => {
    const { endpoint } = request;
    if (!String(endpoint).startsWith(BRANCH_RULES)) return gh.api(request);
    if (!answers.has(endpoint)) {
      const answer = gh.api(request);
      answers.set(endpoint, answer);
      answer.catch((err) => {
        if (findPrimaryLimit(err)) answers.delete(endpoint);
      });
    }
    return answers.get(endpoint);
  };
  return { ...gh, api };
}
