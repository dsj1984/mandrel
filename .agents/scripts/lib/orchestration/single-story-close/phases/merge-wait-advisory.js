/**
 * The merge wait's advisory gate: a non-required red that would let native
 * auto-merge land over it is re-run within its allowance, else blocked.
 */

import { isRerunPermitted } from '../../check-state.js';
import {
  decideAdvisoryGateBlock,
  parseWorkflowRunId,
  readRunSummary,
  resolveAdvisoryGateVerdict,
} from '../../merge-poll.js';
import { recordRed } from './merge-wait-block.js';
import { defaultGh, withGhTimeout } from './merge-wait-gh.js';
import { describeFailures, failureOfRun } from './merge-wait-render.js';

/**
 * One observation of a red run; a rerun changes `completedAt`, which tells a
 * fresh verdict from the stale pre-rerun snapshot.
 *
 * @param {{name?: string|null, runId?: number, completedAt?: string}} run
 * @returns {string}
 */
function advisoryRunSignature(run) {
  return `${run?.name ?? '(unnamed)'}@${run?.runId ?? 'no-run'}#${run?.completedAt ?? 'no-stamp'}`;
}

/**
 * Attach each red run's check-run output (the rollup carries none), in one
 * call per head. Block path only; fails open to the unenriched runs, which
 * classify as `advisory-gate-red`.
 *
 * @returns {Promise<Array<object>>} the runs, enriched where output was found
 */
async function enrichRedRunsWithOutput({
  runs,
  headSha,
  gh,
  ghTimeoutMs,
  progress,
}) {
  if (!Array.isArray(runs) || runs.length === 0 || !headSha) return runs ?? [];
  try {
    const raw = await withGhTimeout(
      (gh ?? defaultGh).api({
        endpoint: `/repos/{owner}/{repo}/commits/${headSha}/check-runs?per_page=100`,
      }),
      ghTimeoutMs,
      `gh api check-runs ${headSha}`,
    );
    const payload = JSON.parse(raw?.stdout ?? '{}');
    const byName = new Map();
    for (const checkRun of payload?.check_runs ?? []) {
      if (typeof checkRun?.name === 'string' && checkRun.name) {
        byName.set(checkRun.name, checkRun);
      }
    }
    return runs.map((run) => {
      const summary = readRunSummary(run.name ? byName.get(run.name) : null);
      return summary ? { ...run, summary } : run;
    });
  } catch (err) {
    progress?.(
      'CONFIRM',
      `⚠️ Could not read the advisory check output (${err?.message ?? err}) — ` +
        'classifying from the rollup alone.',
    );
    return runs;
  }
}

/**
 * `rerun-failed-jobs` once per distinct workflow run (not per job).
 *
 * @returns {Promise<boolean>} `false` (incl. no run id) keeps the caller on
 *   the block path — an unspendable allowance must not suppress the gate.
 */
async function rerunAdvisoryRuns({ blockingRuns, gh, ghTimeoutMs, progress }) {
  const runIds = [
    ...new Set(
      blockingRuns
        .map((run) => run?.runId ?? parseWorkflowRunId(run?.detailsUrl))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];
  if (runIds.length === 0) {
    progress?.(
      'CONFIRM',
      '⚠️ Advisory rerun requested but no workflow run id is readable on the ' +
        'red run(s) — blocking instead.',
    );
    return false;
  }
  for (const runId of runIds) {
    try {
      await withGhTimeout(
        (gh ?? defaultGh).api({
          method: 'POST',
          endpoint: `/repos/{owner}/{repo}/actions/runs/${runId}/rerun-failed-jobs`,
        }),
        ghTimeoutMs,
        `gh api rerun-failed-jobs ${runId}`,
      );
    } catch (err) {
      progress?.(
        'CONFIRM',
        `⚠️ Advisory rerun of workflow run ${runId} failed (${err?.message ?? err}) — blocking instead.`,
      );
      return false;
    }
  }
  progress?.(
    'CONFIRM',
    `🔁 Re-ran ${runIds.length} failed advisory workflow run(s) [${runIds.join(', ')}] — ` +
      'the merge wait keeps polling inside its existing budget.',
  );
  return true;
}

/**
 * Advisory runs are non-required by construction; a red required check
 * fails fast as `checks-failed` and never reaches the rerun path.
 *
 * @param {{ remaining: number }} rerunState
 * @returns {number}
 */
function advisoryRerunsLeft(rerunState) {
  return isRerunPermitted({ required: false }) ? rerunState.remaining : 0;
}

/**
 * Spend one rerun unit, recording each re-run's signature so the stale
 * snapshot doesn't re-block. Does NOT disarm: a green re-run should land on
 * its own; the armed window is what opting in to `--rerun-advisory` accepts.
 *
 * @returns {Promise<boolean>} `true` when the caller should keep polling.
 */
async function maybeRerunAdvisory({
  rerunState,
  blockingRuns,
  gh,
  ghTimeoutMs,
  progress,
}) {
  if (advisoryRerunsLeft(rerunState) <= 0) return false;
  const rerun = await rerunAdvisoryRuns({
    blockingRuns,
    gh,
    ghTimeoutMs,
    progress,
  });
  if (!rerun) return false;
  rerunState.remaining -= 1;
  for (const run of blockingRuns) {
    rerunState.issued.add(advisoryRunSignature(run));
  }
  return true;
}

/**
 * Advisory-gate terminal for one poll, or `null` to keep polling. Skips runs
 * already re-ran, enriches the rest, spends any rerun allowance, and disarms
 * BEFORE returning a block so the PR cannot merge out from under it.
 */
export async function resolveAdvisoryUnlanded(ctx, probe, elapsedSeconds) {
  const {
    blockOnAdvisoryFailure,
    advisoryAllowlist,
    rerunState,
    prNumber,
    ghTimeoutMs,
    progress,
  } = ctx;
  const gh = ctx.injectedGh;
  const advisory = decideAdvisoryGateBlock({
    probe,
    blockOnAdvisoryFailure,
    advisoryAllowlist,
  });
  if (!advisory) return null;
  const pending = advisory.blockingRuns.filter(
    (run) => !rerunState.issued.has(advisoryRunSignature(run)),
  );
  if (pending.length === 0) return null;
  const blockingRuns = await enrichRedRunsWithOutput({
    runs: pending,
    headSha: probe?.headSha,
    gh,
    ghTimeoutMs,
    progress,
  });
  if (
    await maybeRerunAdvisory({
      rerunState,
      blockingRuns,
      gh,
      ghTimeoutMs,
      progress,
    })
  ) {
    return null;
  }
  const verdict = resolveAdvisoryGateVerdict({
    blockingRuns,
    rerunAllowance: rerunState.allowance,
  });
  progress?.('CONFIRM', `🛑 PR #${prNumber}: ${verdict.reason}`);
  // Advisory digest: a same-head re-arm waits for these checks to go green.
  const failures = blockingRuns.map((run) => ({
    ...failureOfRun(run),
    required: false,
  }));
  const redRecord = await recordRed(ctx, probe, failures);
  return {
    prProbe: probe,
    budget: { exhausted: false, elapsedSeconds },
    blockClassOverride: verdict.blockClass,
    reasonOverride: `${verdict.reason} Disarming check(s): ${describeFailures(failures)}.`,
    redRecord: { ...redRecord, failures },
  };
}
