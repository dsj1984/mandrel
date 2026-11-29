/** The credited run's full-suite lock events, forwarded as progress lines. */

import { summarizeLockEvents } from '../../close-lock-events.js';
import { describeBlocking } from '../../suite-admission.js';

const LOCK_PHASE_TEXT = Object.freeze({
  waiting: 'waiting for the full-suite lock',
  'still-waiting': 'still waiting for the full-suite lock',
  admitted: 'admitted — suite running',
  // Older children report `acquired`, the same state as `admitted`.
  acquired: 'acquired the full-suite lock',
  completed: 'suite completed',
  expired: 'gave up waiting for the full-suite lock',
});

/** @param {import('../full-suite-queue.js').LockProgress} event */
function describeLockProgress(event) {
  const head = LOCK_PHASE_TEXT[event.phase] ?? `lock ${event.phase}`;
  if (event.phase === 'completed') return `${head} (${durations(event)})`;
  const parts = [
    `waited ${event.waitedSeconds}s of a ${event.waitBudgetSeconds}s budget`,
  ];
  if (event.blocking)
    parts.push(`blocked: ${describeBlocking(event.blocking)}`);
  const { holder, queueAhead } = event;
  if (holder) {
    parts.push(
      `holder ${holder.ownerId ?? 'unknown'}, pid ${holder.pid ?? 'unknown'}, lock age ${holder.ageSeconds ?? 'unknown'}s`,
    );
  }
  if (Number.isInteger(queueAhead)) parts.push(`${queueAhead} ahead in queue`);
  return `${head} (${parts.join('; ')})`;
}

function durations({ waitMs, executionMs }) {
  const seconds = (ms) => `${Math.round((ms ?? 0) / 1000)}s`;
  return `waited ${seconds(waitMs)}, ran ${seconds(executionMs)}`;
}

/**
 * Tail a fresh lock-event channel while `run(env)` runs, forwarding each
 * `lock-progress` event once; never the child's output, which can be forged.
 * `timings` summarizes every event drained (the lock wait and suite spawns).
 *
 * @returns {Promise<{ result: any, timings: ReturnType<typeof summarizeLockEvents> }>}
 */
export async function withLockProgress(ctx, run) {
  const channel = ctx.createLockChannel();
  const events = [];
  const forward = () => {
    for (const event of channel.drain()) {
      events.push(event);
      if (event.kind === 'lock-progress') {
        ctx.progress('LOCK', describeLockProgress(event));
      }
    }
  };
  let running = true;
  // Not awaited: the final drain below forwards anything it would have.
  (async () => {
    while (running) {
      await ctx.sleep(ctx.lockPollMs);
      if (running) forward();
    }
  })().catch(() => {});
  let result;
  try {
    result = await run({ ...ctx.env, ...channel.env });
  } finally {
    running = false;
    forward();
    channel.dispose();
  }
  return { result, timings: summarizeLockEvents(events) };
}
