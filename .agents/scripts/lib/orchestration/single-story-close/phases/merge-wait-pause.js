/**
 * The merge wait's sleep through a used-up GitHub rate limit. Only the merge
 * wait sleeps to a reset; every other command fails once.
 */

import { findPrimaryLimit } from '../../../gh-rate-limit.js';
import { defaultSleep } from '../../../util/sleep.js';

/** A backgrounded wait is judged alive by its output, which must grow every five minutes. */
const HEARTBEAT_MS = 4 * 60_000;

/** Sessions share one count, so they must not all return in the reset's second. */
const RETURN_SPREAD_MS = 60_000;

/** A refusal that did not come through the limiter carries no retry time. */
const UNKNOWN_RESET_MS = 60_000;

/** When to ask again: the limit's own time, then a spread within the deadline. */
function wakeAtMsOf({ clearsAtMs, deadlineMs, randomFn }) {
  const spreadMs = Math.floor(randomFn() * RETURN_SPREAD_MS);
  return Math.min(clearsAtMs + spreadMs, deadlineMs);
}

/** @returns {Promise<number>} the time it woke. */
async function sleepUntil({ wakeAtMs, limit, progress, nowMsFn, sleepFn }) {
  for (;;) {
    const nowMs = nowMsFn();
    const leftMs = wakeAtMs - nowMs;
    if (leftMs <= 0) return nowMs;
    const minutes = Math.ceil(leftMs / 60_000);
    progress?.('CONFIRM', `⏸  Paused, ${minutes} min left — ${limit.message}`);
    await sleepFn(Math.min(leftMs, HEARTBEAT_MS));
  }
}

/**
 * @typedef {{
 *   progress?: (tag: string, msg: string) => void,
 *   nowMsFn?: () => number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   randomFn?: () => number,
 * }} WaitClock
 */

/**
 * Sleep until `limit` clears.
 *
 * @returns {Promise<{ fromMs: number, toMs: number }|null>} The pause, or
 *   `null` without sleeping when the deadline comes first.
 */
async function sleepThroughLimit({
  limit,
  deadlineMs,
  progress,
  nowMsFn = Date.now,
  sleepFn = defaultSleep,
  randomFn = Math.random,
}) {
  const fromMs = nowMsFn();
  const clearsAtMs = limit.retryAtMs ?? fromMs + UNKNOWN_RESET_MS;
  if (clearsAtMs > deadlineMs) return null;
  const wakeAtMs = wakeAtMsOf({ clearsAtMs, deadlineMs, randomFn });
  const clock = { nowMsFn, sleepFn, progress };
  return { fromMs, toMs: await sleepUntil({ wakeAtMs, limit, ...clock }) };
}

/**
 * Run `attempt`, sleeping through each used-up rate limit it throws and
 * running it again. A limit that clears only after `deadlineMs` is rethrown.
 *
 * @template T
 * @param {() => Promise<T>} attempt
 * @param {WaitClock & {
 *   deadlineMs?: number,
 *   onPause?: (pause: { fromMs: number, toMs: number }) => void,
 * }} wait
 * @returns {Promise<T>}
 */
export async function runThroughLimits(
  attempt,
  { deadlineMs = Number.POSITIVE_INFINITY, onPause, ...clock },
) {
  for (;;) {
    try {
      return await attempt();
    } catch (err) {
      const limit = findPrimaryLimit(err);
      if (!limit) throw err;
      const pause = await sleepThroughLimit({ ...clock, limit, deadlineMs });
      if (!pause) throw limit;
      onPause?.(pause);
    }
  }
}

/**
 * The invocation's bound ends before the rate limit resets: resumable
 * `pending`, no mutation.
 */
export function pendAtRateLimit(ctx, { startedAtMs }, limit) {
  const waitedSeconds = Math.round((ctx.nowMsFn() - startedAtMs) / 1000);
  const { maxWaitSeconds, maxBudgetSeconds } = ctx.limits;
  ctx.progress?.(
    'CONFIRM',
    `⏸  ${limit.message} — after this invocation's ${maxWaitSeconds}s bound. Labels unchanged — resumable.`,
  );
  return {
    confirmed: false,
    terminal: 'pending',
    reason: limit.message,
    prProbe: ctx.lastProbe ?? null,
    waitBudget: { maxWaitSeconds, waitedSeconds, maxBudgetSeconds },
    elapsedSeconds: waitedSeconds,
  };
}
