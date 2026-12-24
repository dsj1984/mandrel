/**
 * The merge wait's pure decisions: posture and budgets from config, the
 * budget anchor, and the per-poll verdict.
 */

import { getCiDelivery } from '../../../config/ci.js';
import {
  CHECKS_STATUSES,
  DEFAULT_INTERVAL_SECONDS,
  DEFAULT_MAX_BUDGET_SECONDS,
  decideMergeWaitFailFast,
  isPrMerged,
  probeSettlesAsyncWait,
} from '../../merge-poll.js';
import { nextCadence } from './merge-wait-queue.js';

/** Per-invocation bound; fits the host's ~10-min tool ceiling after the gates. */
export const DEFAULT_MAX_WAIT_SECONDS = 300;

/** Async cap; only a green or red first probe polls on inside it. */
export const ASYNC_PROBE_WINDOW_SECONDS = 60;

export const DEFAULT_UPDATE_ATTEMPTS = 3;

/**
 * Minimum polls before the cumulative budget may block: the clock is anchored
 * at the latest arm, so a long-armed PR is over budget on its first probe and
 * would otherwise block without ever having waited.
 */
export const MIN_POLLS_BEFORE_BUDGET_BLOCK = 2;

/**
 * Resolve posture and budgets from `delivery.mergeWatch.*`. Both overrides
 * (`--max-wait-seconds`, `--merge-watch-mode`) win over config; the mode flag
 * exists because only the orchestrator knows whether a foreground wait is
 * cheap (solo) or serialized dead time (a wave). An explicit max-wait
 * override also beats the async cap.
 *
 * @param {'sync'|'async'} [modeOverride]
 * @returns {{ mode: 'sync'|'async', singleProbe: boolean, intervalSeconds: number, maxWaitSeconds: number, maxBudgetSeconds: number, updateAttempts: number }}
 */
export function resolveMergeWaitConfig(
  config,
  maxWaitSecondsOverride,
  modeOverride,
) {
  const mergeWatch = config?.delivery?.mergeWatch ?? {};
  const int = (value, fallback) =>
    Number.isInteger(value) && value >= 1 ? value : fallback;
  const requestedMode = modeOverride ?? mergeWatch.mode;
  const mode = requestedMode === 'async' ? 'async' : 'sync';
  const configuredMaxWait = int(
    maxWaitSecondsOverride,
    int(mergeWatch.maxWaitSeconds, DEFAULT_MAX_WAIT_SECONDS),
  );
  const singleProbe = mode === 'async' && maxWaitSecondsOverride == null;
  const maxWaitSeconds = singleProbe
    ? Math.min(configuredMaxWait, ASYNC_PROBE_WINDOW_SECONDS)
    : configuredMaxWait;
  // An interval longer than the bound would expire every invocation on poll
  // 1, so MIN_POLLS_BEFORE_BUDGET_BLOCK and the budget could never be reached.
  const intervalSeconds = Math.min(DEFAULT_INTERVAL_SECONDS, maxWaitSeconds);
  return {
    mode,
    singleProbe,
    intervalSeconds,
    maxWaitSeconds,
    maxBudgetSeconds: int(
      mergeWatch.maxBudgetSeconds,
      DEFAULT_MAX_BUDGET_SECONDS,
    ),
    updateAttempts: DEFAULT_UPDATE_ATTEMPTS,
  };
}

function parseTimestampMs(value) {
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Budget anchor: the latest of `createdAt`, the auto-merge arm time
 * (`enabledAt`), the merge-queue entry's `enqueuedAt` and the head commit's
 * committed time, so a re-arm, a queue entry or a new head (which restarts
 * CI) starts a fresh budget; a resume on an unchanged head does not. With
 * none readable it falls back to this invocation's start (worst case a fresh
 * budget, never a premature block).
 *
 * @param {{ createdAt?: string|null, enabledAt?: string|null,
 *   enqueuedAt?: string|null, headCommittedAt?: string|null,
 *   fallbackMs: number }} args
 * @returns {number} epoch ms
 */
export function resolveBudgetAnchorMs({ fallbackMs, ...times }) {
  const anchors = Object.values(times)
    .map(parseTimestampMs)
    .filter((ms) => ms !== null);
  return anchors.length > 0 ? Math.max(...anchors) : fallbackMs;
}

/**
 * `--rerun-advisory` beats `delivery.ci.rerunAdvisory`; both default 0
 * because a rerun spends CI minutes. An invalid override falls back to config.
 *
 * @returns {number} allowance ≥ 0
 */
export function resolveAdvisoryRerunAllowance(config, override) {
  if (Number.isInteger(override) && override >= 0) return override;
  return getCiDelivery(config).rerunAdvisory;
}

/**
 * @param {{ startedAtMs: number, intervalSeconds: number,
 *   pauses?: Array<{ fromMs: number, toMs: number }> }} args
 * @returns {{ startedAtMs: number, polls: number, intervalMs: number,
 *   slowPolls: number, updatesUsed: number,
 *   consecutiveRequiredFailSnapshots: number,
 *   pauses: Array<{ fromMs: number, toMs: number }> }} `pauses`: the sleeps
 *   through a used-up rate limit.
 */
export function createMergeWaitState({
  startedAtMs,
  intervalSeconds,
  pauses = [],
}) {
  return {
    startedAtMs,
    polls: 0,
    intervalMs: intervalSeconds * 1000,
    slowPolls: 0,
    updatesUsed: 0,
    consecutiveRequiredFailSnapshots: 0,
    pauses,
  };
}

/** Time slept for a used-up rate limit since `sinceMs`. */
function pausedMsSince({ pauses = [] }, sinceMs) {
  return pauses.reduce(
    (total, { fromMs, toMs }) =>
      total + Math.max(0, toMs - Math.max(fromMs, sinceMs)),
    0,
  );
}

/**
 * `waitedMs` is this invocation's own clock: wall time under a bound, which a
 * pause must not stretch, and unpaused time without one. `cumulativeMs`
 * never counts a pause.
 */
function waitTiming({ state, anchorMs, nowMs, cumulativeNowMs, limits }) {
  const wallMs = nowMs - state.startedAtMs;
  const activeMs = wallMs - pausedMsSince(state, state.startedAtMs);
  const sinceAnchorMs =
    cumulativeNowMs - anchorMs - pausedMsSince(state, anchorMs);
  return {
    waitedMs: limits.boundIsBudget ? activeMs : wallMs,
    cumulativeMs: Math.max(sinceAnchorMs, activeMs),
  };
}

/** Budget first — it is the real give-up; the single probe yields to it. */
function provisionalVerdict(
  { polls, intervalMs, waitedMs, cumulativeMs },
  limits,
  checksStatus,
) {
  const overBudget = cumulativeMs + intervalMs > limits.maxBudgetSeconds * 1000;
  if (polls >= MIN_POLLS_BEFORE_BUDGET_BLOCK && overBudget) {
    return 'budget-exhausted';
  }
  if (waitedMs + intervalMs > limits.maxWaitSeconds * 1000) return 'wait-bound';
  return singleProbeOrContinue(limits, overBudget, checksStatus);
}

function singleProbeOrContinue(limits, overBudget, checksStatus) {
  const settles =
    limits.singleProbe && !overBudget && probeSettlesAsyncWait(checksStatus);
  return settles ? 'single-probe' : 'continue';
}

/** A verdict no budget changes: merged, closed, or a status outside the closed vocabulary. */
function settledVerdictOf(probe) {
  if (isPrMerged(probe)) return 'merged';
  if (probe.state === 'CLOSED') return 'closed';
  const status = probe.checksStatus;
  if (status != null && !CHECKS_STATUSES.includes(status)) {
    return 'checks-status-unrecognised';
  }
  return null;
}

/**
 * Pure: state + probe + clock → next state and verdict. `merged`, `closed`,
 * `checks-status-unrecognised` and `checks-failed` are definitive; `budget-exhausted`, `wait-bound`,
 * `single-probe` and `continue` hold only if the loop's advisory check does not block first.
 * The two clock reads (wait bound, then budget) keep a stepping test clock's
 * call sequence.
 *
 * @param {{ state: object, probe: object, nowMs: number,
 *   cumulativeNowMs?: number, limits: object, slowSpread?: number|null }} args
 *   `slowSpread`: set (0 to 1, spreading the interval) for a green PR whose
 *   merge no poll can bring closer.
 * @returns {{ state: object, verdict: string, waitedMs: number,
 *   cumulativeMs: number, elapsedSeconds: number, waitBudget: object,
 *   failFast?: object }}
 */
export function decideMergeWaitPoll({
  state,
  probe,
  nowMs,
  cumulativeNowMs = nowMs,
  limits,
  slowSpread = null,
}) {
  const anchorMs = resolveBudgetAnchorMs({
    createdAt: probe.createdAt,
    enabledAt: probe.autoMergeEnabledAt,
    enqueuedAt: probe.mergeQueueEnqueuedAt,
    headCommittedAt: probe.headCommittedAt,
    fallbackMs: state.startedAtMs,
  });
  const clock = waitTiming({
    state,
    anchorMs,
    nowMs,
    cumulativeNowMs,
    limits,
  });
  const polled = {
    ...state,
    polls: state.polls + 1,
    ...nextCadence({ ...clock, state, probe, limits, slowSpread }),
  };
  const elapsedSeconds = Math.round(clock.waitedMs / 1000);
  const timing = {
    ...clock,
    elapsedSeconds,
    waitBudget: {
      maxWaitSeconds: limits.maxWaitSeconds,
      waitedSeconds: elapsedSeconds,
      cumulativeSeconds: Math.round(clock.cumulativeMs / 1000),
      maxBudgetSeconds: limits.maxBudgetSeconds,
    },
  };
  const settled = settledVerdictOf(probe);
  if (settled) return { state: polled, verdict: settled, ...timing };
  // No remaining budget turns a red required check green; fail fast.
  const failFast = decideMergeWaitFailFast({
    probe,
    consecutiveRequiredFailSnapshots: state.consecutiveRequiredFailSnapshots,
  });
  const next = {
    ...polled,
    consecutiveRequiredFailSnapshots: failFast.consecutiveRequiredFailSnapshots,
  };
  if (failFast.failFast) {
    return { state: next, verdict: 'checks-failed', failFast, ...timing };
  }
  return {
    state: next,
    verdict: provisionalVerdict(
      { ...next, ...clock },
      limits,
      probe.checksStatus,
    ),
    ...timing,
  };
}
