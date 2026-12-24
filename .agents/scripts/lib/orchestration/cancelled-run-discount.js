/**
 * cancelled-run-discount.js — a red check from a run that concluded
 * `cancelled` takes the verdict of the newest later run of its workflow on
 * the same head SHA. Every read fails closed: the red stands.
 */

import { parseApiJson } from '../gh-pr-rest.js';
import { rethrowPrimaryLimit } from '../gh-rate-limit.js';
import { checkVerdict, classifyRollupEntry } from './check-state.js';
import { parseWorkflowRunId, readRunName } from './merge-poll.js';

const ACTIONS = 'repos/{owner}/{repo}/actions';

/** `null` on any failure but a used-up rate limit, which the wait outlasts. */
async function readJson(get, endpoint) {
  try {
    const body = parseApiJson(await get(endpoint));
    return body && typeof body === 'object' ? body : null;
  } catch (err) {
    rethrowPrimaryLimit(err);
    return null;
  }
}

function parseCancelledRun(body) {
  if (body?.conclusion !== 'cancelled') return null;
  const headSha = body.head_sha;
  const workflowId = body.workflow_id;
  if (typeof headSha !== 'string' || headSha.length === 0) return null;
  if (!Number.isInteger(workflowId) || workflowId < 1) return null;
  return { headSha, workflowId };
}

/** Newest by run id, never start time (the cancelled job can start later). */
function pickLaterRun(body, cancelledRunId) {
  const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
  let newest = null;
  for (const run of runs) {
    if (!Number.isInteger(run?.id) || run.id <= cancelledRunId) continue;
    if (newest === null || run.id > newest.id) newest = run;
  }
  return newest;
}

/** The rollup fields of a check that has the later run's verdict. */
function verdictOfRun(run) {
  if (run.status !== 'completed') {
    return { status: 'IN_PROGRESS', conclusion: '' };
  }
  const conclusion = run.conclusion === 'success' ? 'SUCCESS' : 'FAILURE';
  return { status: 'COMPLETED', conclusion };
}

function isRed(check) {
  return checkVerdict(classifyRollupEntry(check)) === 'fail';
}

/**
 * One per wait: a `cancelled` read is final, so it is cached per run id; the
 * later runs are read again on every call.
 *
 * @param {{ api: Function, timeoutMs?: number, log?: (line: string) => void }} deps
 *   `api` is a `createGh().api`.
 * @returns {(rollup: object[], counts: (name: string|null) => boolean) => Promise<object[]>}
 *   The rollup, each red check that `counts` read again if its run was cancelled.
 */
export function createCancelledRunDiscount({ api, timeoutMs, log = () => {} }) {
  const get = (endpoint) =>
    api({ method: 'GET', endpoint, execOpts: { timeoutMs } });
  const cancelledRuns = new Map();

  async function readCancelledRun(runId) {
    if (cancelledRuns.has(runId)) return cancelledRuns.get(runId);
    const run = parseCancelledRun(
      await readJson(get, `${ACTIONS}/runs/${runId}`),
    );
    if (run) cancelledRuns.set(runId, run);
    return run;
  }

  async function discountOne(check) {
    const runId = parseWorkflowRunId(check.detailsUrl);
    const run = runId === null ? null : await readCancelledRun(runId);
    if (!run) return check;
    const later = pickLaterRun(
      await readJson(
        get,
        `${ACTIONS}/workflows/${run.workflowId}/runs?head_sha=${run.headSha}`,
      ),
      runId,
    );
    if (!later) return check;
    const verdict = verdictOfRun(later);
    log(
      `check "${readRunName(check)}" is red in cancelled run ${runId}; ` +
        `reading run ${later.id} instead (${verdict.conclusion || verdict.status}).`,
    );
    return { ...check, ...verdict, detailsUrl: later.html_url };
  }

  return async function discount(rollup, counts) {
    const read = [];
    for (const check of rollup) {
      const again = isRed(check) && counts(readRunName(check));
      read.push(again ? await discountOne(check) : check);
    }
    return read;
  };
}
