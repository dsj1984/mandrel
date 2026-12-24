/**
 * One pull request on a fake GitHub, for a merge wait on either transport.
 * `polls` is what each poll of the wait sees, the last one repeating; a merge
 * sticks. The required set is served the way each transport reads it.
 */

import { GhNotFoundError } from '../../.agents/scripts/lib/gh-exec.js';

let created = 0;

export const check = (name, conclusion, extra = {}) => ({
  name,
  status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
  conclusion: conclusion ?? '',
  ...extra,
});

export const runLink = (runId) =>
  `https://github.com/o/r/actions/runs/${runId}/job/1`;

/**
 * @param {{ transport: 'rest'|'graphql',
 *   polls: Array<{ head: string, checks: object[], mergeState?: string }>,
 *   required?: string[]|null, armed?: boolean, runs?: object[],
 *   refusedMerges?: number }} world `required: null` cannot be read; `runs`
 *   are the workflow runs on the head.
 */
export function makeMergeWaitGitHub({
  transport,
  polls,
  required = ['ci'],
  armed = false,
  runs = [],
  refusedMerges = 0,
}) {
  created += 1;
  const id = `PR_wait_${created}`;
  const log = { merges: [], arms: 0, disarms: 0 };
  const pr = { merged: false, armed, polled: 0, refusedMerges };
  const now = () => polls[Math.min(pr.polled, polls.length) - 1] ?? polls[0];
  const json = (value) => ({ stdout: JSON.stringify(value) });

  function viewPr(fields) {
    if (!fields.includes('statusCheckRollup')) {
      return { id, baseRefName: 'main', headRefOid: now().head };
    }
    pr.polled += 1;
    const { head, checks, mergeState = 'CLEAN' } = now();
    return {
      id,
      state: pr.merged ? 'MERGED' : 'OPEN',
      mergedAt: pr.merged ? '2026-12-24T00:00:00Z' : null,
      mergeStateStatus: mergeState,
      headRefOid: head,
      statusCheckRollup: checks,
      autoMergeRequest: pr.armed ? {} : null,
    };
  }

  function answerGraphql({ query }) {
    if (query.includes('isMergeQueueEnabled')) {
      return { isMergeQueueEnabled: false, isInMergeQueue: false };
    }
    if (required === null) throw new Error('HTTP 502');
    const nodes = now().checks.map(({ name }) => ({
      name,
      isRequired: required.includes(name),
    }));
    const commit = { statusCheckRollup: { contexts: { nodes } } };
    return { commits: { nodes: [{ commit }] } };
  }

  function answerRest(endpoint) {
    if (endpoint.includes('/rules/branches/')) {
      if (required === null) throw new Error('HTTP 502');
      const checks = required.map((context) => ({ context }));
      const parameters = { required_status_checks: checks };
      return [{ type: 'required_status_checks', parameters }];
    }
    if (endpoint.includes('/protection/')) throw new GhNotFoundError('404', {});
    if (endpoint.includes('/workflows/')) return { workflow_runs: runs };
    const runId = Number(/\/actions\/runs\/(\d+)$/.exec(endpoint)?.[1]);
    if (!runId) return {};
    const run = runs.find((r) => r.id === runId);
    if (!run) throw new Error('HTTP 502');
    return run;
  }

  async function merge(_id, flags) {
    if (flags.includes('--disable-auto')) {
      log.disarms += 1;
      pr.armed = false;
      return {};
    }
    if (flags.includes('--auto')) {
      log.arms += 1;
      if (transport === 'rest') return { mergeOnGreen: true, detail: '404' };
      // Only an admitted head is armed here, and each such head is green.
      pr.merged = true;
      return {};
    }
    if (pr.refusedMerges > 0) {
      pr.refusedMerges -= 1;
      throw new Error('HTTP 405');
    }
    log.merges.push(flags.at(-1));
    pr.merged = true;
    return { merged: true };
  }

  const gh = {
    prTransport: async () => transport,
    pr: { view: async (_id, fields) => viewPr(fields), merge },
    api: async ({ endpoint, body }) =>
      json(
        endpoint === 'graphql'
          ? { data: { node: answerGraphql(body) } }
          : answerRest(endpoint),
      ),
  };
  return { gh, log, polled: () => pr.polled };
}
