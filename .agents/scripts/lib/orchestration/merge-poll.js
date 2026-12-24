/**
 * merge-poll.js — merge-wait constants and check-rollup derivation for the
 * close path. `deriveChecksStatus` feeds `classifyMergeBlock`'s
 * `prProbe.checksStatus`.
 */

import { checkVerdict, classifyRollupEntry } from './check-state.js';

export const DEFAULT_INTERVAL_SECONDS = 30;

/** Checks green, PR unmerged: the merge is imminent, so observe it sooner. */
const GREEN_INTERVAL_SECONDS = 10;

export function pollIntervalMs(checksStatus, intervalSeconds) {
  const seconds =
    checksStatus === 'success'
      ? Math.min(GREEN_INTERVAL_SECONDS, intervalSeconds)
      : intervalSeconds;
  return seconds * 1000;
}
export const DEFAULT_MAX_BUDGET_SECONDS = 3600;

/** CI never reddens in the first minute, so only green or red polls on. */
export function probeSettlesAsyncWait(checksStatus) {
  return checksStatus !== 'success' && checksStatus !== 'failure';
}

const STATUS_OF_CHECKS = Object.freeze({
  success: 'success',
  failure: 'failure',
});

/**
 * What gates the merge: the required checks, or every check when the wait
 * could not read a required set or did not need to.
 *
 * @param {{ requiredStatus?: string, checksStatus?: string }|null|undefined} probe
 * @returns {'success'|'pending'|'failure'}
 */
export function gateStatusOf(probe) {
  return (
    probe?.requiredStatus ?? STATUS_OF_CHECKS[probe?.checksStatus] ?? 'pending'
  );
}

/** `checksStatus`, but green as soon as nothing that gates the merge is not. */
export function landingStatusOf(probe) {
  return gateStatusOf(probe) === 'success' ? 'success' : probe?.checksStatus;
}

/** Every `checksStatus` a merge-wait probe carries: the rollup's four, plus `pending` on a probe error. */
export const CHECKS_STATUSES = Object.freeze([
  'success',
  'failure',
  'still-running',
  'pending',
  'unknown',
]);

/** Bounds every `gh` spawn so a hang degrades to the probe-error path. */
export const MERGE_WAIT_GH_TIMEOUT_MS = 60_000;

/**
 * Aggregate over EVERY check (the view rollup has no `isRequired`): `failure`
 * means "something is red", not "blocked" — see {@link failingChecksBlockMerge}.
 */
export function deriveChecksStatus(statusCheckRollup) {
  if (!Array.isArray(statusCheckRollup) || statusCheckRollup.length === 0) {
    return 'unknown';
  }
  let anyPending = false;
  for (const check of statusCheckRollup) {
    const verdict = checkVerdict(classifyRollupEntry(check));
    if (verdict === 'fail') return 'failure';
    if (verdict === 'pending') anyPending = true;
  }
  return anyPending ? 'still-running' : 'success';
}

/**
 * `mergedAt` counts even when `state` lags. A closed issue proves nothing.
 *
 * @param {{ state?: string|null, mergedAt?: string|null }|null|undefined} pr
 */
export function isPrMerged(pr) {
  return pr?.state === 'MERGED' || Boolean(pr?.mergedAt);
}

/**
 * Red is `FAILURE` / `ERROR` only; `CANCELLED` / `TIMED_OUT` / `SKIPPED` are
 * superseded or sibling-invalidated runs. The fail-fast reads a settled
 * infrastructure conclusion separately, behind a two-probe confirmation.
 *
 * @param {{ conclusion?: string, state?: string }} [check]
 */
export function redConclusionOf(check) {
  const conclusion = String(check?.conclusion ?? '').toUpperCase();
  if (conclusion === 'FAILURE' || conclusion === 'ERROR') return conclusion;
  const state = String(check?.state ?? '').toUpperCase();
  if (state === 'FAILURE' || state === 'ERROR') return state;
  return null;
}

/**
 * @param {{ name?: string, context?: string }} [check]
 */
export function readRunName(check) {
  for (const value of [check?.name, check?.context]) {
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

/**
 * @param {{ status?: string, state?: string }} [check]
 */
export function isRunInFlight(check) {
  const status = String(check?.status ?? '').toUpperCase();
  // `status` is empty on a StatusContext, so it falls to the `state` branch.
  if (status) return status !== 'COMPLETED';
  const state = String(check?.state ?? '').toUpperCase();
  return state === 'PENDING' || state === 'EXPECTED';
}

/**
 * Head-anchored evidence; `null` on an empty rollup (the caller falls back
 * to consecutive probes). Reads EVERY run — the unscoped rule used when
 * GitHub's required attribution is unavailable (see `required-checks.js`).
 *
 * @param {Array<{status?: string, conclusion?: string, state?: string}>} statusCheckRollup
 * @returns {{ requiredRunFailed: boolean, requiredRunInFlight: boolean } | null}
 */
export function deriveRequiredRunEvidence(statusCheckRollup) {
  if (!Array.isArray(statusCheckRollup) || statusCheckRollup.length === 0) {
    return null;
  }
  return {
    requiredRunFailed: statusCheckRollup.some(
      (c) => redConclusionOf(c) !== null,
    ),
    requiredRunInFlight: statusCheckRollup.some(isRunInFlight),
  };
}

const MERGE_GATED_STATE = 'BLOCKED';

/**
 * Does the red status gate the merge? Only `BLOCKED` (GitHub's verdict
 * against live protection rules) says so; `UNKNOWN` keeps waiting, since a
 * wrong fail-fast strands a merged PR while waiting only costs poll time.
 *
 * @param {{ checksStatus?: string, mergeStateStatus?: string }} [prProbe]
 */
export function failingChecksBlockMerge(prProbe) {
  if (prProbe?.checksStatus !== 'failure') return false;
  return (
    String(prProbe?.mergeStateStatus ?? '').toUpperCase() === MERGE_GATED_STATE
  );
}

/**
 * A missing review competes as the explanation for `BLOCKED`.
 *
 * @param {{ reviewDecision?: string }} [prProbe]
 */
function reviewOwnsBlockedState(prProbe) {
  return prProbe?.reviewDecision === 'REVIEW_REQUIRED';
}

export const CHECKS_FAILED_CLASS = 'checks-failed';

/** A green reached by re-running a failed job, with no allowance recorded. */
export const CI_RERUN_REFUSED_CLASS = 'ci-rerun-refused';

/**
 * @param {{ mergeStateStatus?: string }} [prProbe]
 */
export function formatChecksFailedReason(prProbe, evidencePath) {
  return `a required check failed (mergeStateStatus=${prProbe?.mergeStateStatus ?? 'n/a'}${evidencePath ? `, evidence=${evidencePath}` : ''})`;
}

/**
 * A genuinely red REQUIRED check: gated, no review owns `BLOCKED`, a run is
 * red and none in flight — with GitHub attribution, a required run is red and
 * no re-run of it is in flight. No evidence → false (consecutive-probe path).
 *
 * @param {{ checksStatus?: string, mergeStateStatus?: string,
 *   reviewDecision?: string,
 *   requiredRunEvidence?: { requiredRunFailed?: boolean, requiredRunInFlight?: boolean } }} [prProbe]
 */
export function requiredCheckFailedBlocksMerge(prProbe) {
  if (!failingChecksBlockMerge(prProbe) || reviewOwnsBlockedState(prProbe)) {
    return false;
  }
  const evidence = prProbe?.requiredRunEvidence;
  if (!evidence || typeof evidence.requiredRunFailed !== 'boolean') {
    return false;
  }
  return (
    evidence.requiredRunFailed === true && evidence.requiredRunInFlight !== true
  );
}

export function parseWorkflowRunId(detailsUrl) {
  if (typeof detailsUrl !== 'string') return null;
  const match = /\/actions\/runs\/(\d+)/.exec(detailsUrl);
  if (!match) return null;
  const id = Number.parseInt(match[1], 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Red head runs; `runId` is omitted when the link names no Actions run.
 *
 * @param {Array<{name?: string, context?: string, status?: string, conclusion?: string, state?: string, detailsUrl?: string}>} statusCheckRollup
 * @returns {Array<{ name: string|null, conclusion: string, runId?: number }>}
 */
export function deriveRedHeadRuns(statusCheckRollup) {
  if (!Array.isArray(statusCheckRollup)) return [];
  const red = [];
  for (const check of statusCheckRollup) {
    const conclusion = redConclusionOf(check);
    if (!conclusion) continue;
    const runId = parseWorkflowRunId(check?.detailsUrl);
    red.push({
      name: readRunName(check),
      conclusion,
      ...(runId ? { runId } : {}),
    });
  }
  return red;
}

/**
 * Fail-fast: decide on per-run evidence, else require two consecutive
 * failing probes — as does a required check settled on an infrastructure
 * conclusion, so a re-queue between probes is never raced. `ACTION_REQUIRED`
 * stays a human gate. The verdict is carried to the terminal, never re-derived.
 *
 * @param {object} args
 * @param {object} args.probe The current poll's {@code readPrWaitProbe} result.
 * @param {number} args.consecutiveRequiredFailSnapshots Evidence-free failing
 *   probes observed so far.
 * @returns {{ failFast: boolean, consecutiveRequiredFailSnapshots: number,
 *   blockClass?: string, reason?: string, prProbe?: object,
 *   evidencePath?: 'per-run'|'consecutive-probe' }}
 */
export function decideMergeWaitFailFast({
  probe,
  consecutiveRequiredFailSnapshots,
}) {
  if (!failingChecksBlockMerge(probe)) {
    return keepPolling(0);
  }
  if (probe?.requiredRunEvidence) {
    if (requiredCheckFailedBlocksMerge(probe)) {
      return checksFailedVerdict(probe, 'per-run', 0);
    }
    return decideInfraFailFast(probe, consecutiveRequiredFailSnapshots);
  }
  const next = consecutiveRequiredFailSnapshots + 1;
  if (next >= 2 && !reviewOwnsBlockedState(probe)) {
    return checksFailedVerdict(probe, 'consecutive-probe', next);
  }
  return keepPolling(next);
}

/**
 * A required check settled on an infrastructure conclusion fails fast on its
 * confirming probe; anything else with per-run evidence (in flight, only
 * non-required red, review owns `BLOCKED`) keeps polling.
 */
function decideInfraFailFast(probe, consecutiveRequiredFailSnapshots) {
  const conclusion = probe.requiredRunEvidence.requiredRunInfraConclusion;
  if (!conclusion || reviewOwnsBlockedState(probe)) return keepPolling(0);
  const next = consecutiveRequiredFailSnapshots + 1;
  if (next < 2) return keepPolling(next);
  return {
    ...checksFailedVerdict(probe, 'consecutive-probe', next),
    reason: `a required check concluded ${conclusion}, an infrastructure red to rerun per ci-remediation.md (mergeStateStatus=${probe.mergeStateStatus}, evidence=consecutive-probe)`,
  };
}

function keepPolling(consecutiveRequiredFailSnapshots) {
  return { failFast: false, consecutiveRequiredFailSnapshots };
}

function checksFailedVerdict(
  probe,
  evidencePath,
  consecutiveRequiredFailSnapshots,
) {
  return {
    failFast: true,
    consecutiveRequiredFailSnapshots,
    evidencePath,
    blockClass: CHECKS_FAILED_CLASS,
    reason: formatChecksFailedReason(probe, evidencePath),
    prProbe: { ...probe, evidencePath },
  };
}
