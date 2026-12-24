/**
 * Unit tests for the cancelled-run discount: a red check of a
 * concurrency-cancelled run is re-read from the newest later run of the same
 * workflow on the same head SHA, and every read fails closed. The `gh api`
 * port is injected — no test touches the network.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createCancelledRunDiscount } from '../../../.agents/scripts/lib/orchestration/cancelled-run-discount.js';
import { classifyRollupEntry } from '../../../.agents/scripts/lib/orchestration/check-state.js';

const SHA = 'abc123';
const RUN_LINK = 'https://github.com/o/r/actions/runs/100/job/9';

function redCheck(detailsUrl = RUN_LINK) {
  return {
    name: 'ci-required',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl,
  };
}

function fakeApi(routes) {
  const calls = [];
  const fn = async ({ endpoint }) => {
    calls.push(endpoint);
    const route = routes[endpoint];
    if (route instanceof Error) throw route;
    if (typeof route === 'function') return { stdout: route() };
    if (route === undefined) throw new Error(`unexpected ${endpoint}`);
    return { stdout: JSON.stringify(route) };
  };
  return { fn, calls };
}

const RUN_URL = 'repos/{owner}/{repo}/actions/runs/100';
const SIBLINGS_URL = `repos/{owner}/{repo}/actions/workflows/7/runs?head_sha=${SHA}`;
const cancelledRun = { conclusion: 'cancelled', head_sha: SHA, workflow_id: 7 };

function siblings(...live) {
  return {
    workflow_runs: [
      { id: 100, status: 'completed', conclusion: 'cancelled' },
      ...live,
    ],
  };
}

function discountWith(routes, log) {
  const api = fakeApi(routes);
  const discount = createCancelledRunDiscount({ api: api.fn, log });
  const read = async (rollup, counts = () => true) =>
    (await discount(rollup, counts)).map(classifyRollupEntry);
  return { api, discount, read };
}

/** Discount one red check whose run 100 was cancelled, against `body`. */
async function discountAgainst(body) {
  const { read } = discountWith({
    [RUN_URL]: cancelledRun,
    [SIBLINGS_URL]: body,
  });
  return (await read([redCheck()]))[0];
}

describe('the later run', () => {
  it('is the highest id, not the latest start', async () => {
    const outcome = await discountAgainst(
      siblings(
        { id: 102, status: 'queued', run_started_at: '2026-01-01T00:00:00Z' },
        {
          id: 101,
          status: 'completed',
          conclusion: 'success',
          run_started_at: '2026-02-01T00:00:00Z',
        },
      ),
    );
    assert.equal(outcome, 'pending');
  });

  it('is never one the cancelled run replaced', async () => {
    const older = { id: 99, status: 'completed', conclusion: 'success' };
    assert.equal(await discountAgainst(siblings(older)), 'failure');
  });

  it('leaves the red when there is none, or the run list is malformed', async () => {
    assert.equal(await discountAgainst(siblings()), 'failure');
    assert.equal(await discountAgainst({ workflow_runs: 'x' }), 'failure');
    assert.equal(
      await discountAgainst({ workflow_runs: [{ id: 'x', status: 'queued' }] }),
      'failure',
    );
  });

  it('maps in-flight → pending, success → success, anything else → failure', async () => {
    for (const [status, conclusion, want] of [
      ['in_progress', null, 'pending'],
      ['queued', null, 'pending'],
      ['completed', 'success', 'success'],
      ['completed', 'failure', 'failure'],
      ['completed', 'cancelled', 'failure'],
      ['completed', 'skipped', 'failure'],
    ]) {
      assert.equal(
        await discountAgainst(siblings({ id: 101, status, conclusion })),
        want,
      );
    }
  });
});

describe('createCancelledRunDiscount', () => {
  const running = { id: 101, status: 'in_progress', conclusion: null };

  it('logs the run it read instead, and links the check to it', async () => {
    const lines = [];
    const html_url = 'https://github.com/o/r/actions/runs/101';
    const { discount } = discountWith(
      {
        [RUN_URL]: cancelledRun,
        [SIBLINGS_URL]: siblings({ ...running, html_url }),
      },
      (line) => lines.push(line),
    );
    const [check] = await discount([redCheck()], () => true);
    assert.equal(check.detailsUrl, html_url);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /"ci-required".*cancelled run 100.*run 101/);
  });

  it('reads a cancelled check, which can be how the run left it, the same way', async () => {
    const { read } = discountWith({
      [RUN_URL]: cancelledRun,
      [SIBLINGS_URL]: siblings(running),
    });
    const cancelled = { ...redCheck(), conclusion: 'CANCELLED' };
    assert.deepEqual(await read([cancelled]), ['pending']);
  });

  it('leaves a red from a run that was not cancelled exactly as it is', async () => {
    const { discount, api } = discountWith({
      [RUN_URL]: { conclusion: 'failure', head_sha: SHA, workflow_id: 7 },
    });
    const rollup = [redCheck()];
    assert.deepEqual(await discount(rollup, () => true), rollup);
    assert.deepEqual(api.calls, [RUN_URL], 'no later-run read for a live red');
  });

  it('fails closed when either gh api read throws or is unparseable', async () => {
    for (const routes of [
      { [RUN_URL]: new Error('HTTP 502') },
      { [RUN_URL]: () => 'not an object' },
      { [RUN_URL]: { conclusion: 'cancelled', head_sha: '', workflow_id: 7 } },
      { [RUN_URL]: { conclusion: 'cancelled', head_sha: SHA } },
      { [RUN_URL]: cancelledRun, [SIBLINGS_URL]: new Error('HTTP 502') },
      { [RUN_URL]: cancelledRun, [SIBLINGS_URL]: () => '' },
    ]) {
      const { read } = discountWith(routes);
      assert.deepEqual(await read([redCheck()]), ['failure']);
    }
  });

  it('leaves a used-up rate limit to the caller, who can wait it out', async () => {
    const { read } = discountWith({
      [RUN_URL]: new Error('API rate limit exceeded for user ID 1.'),
    });
    await assert.rejects(read([redCheck()]), /rate limit exceeded/);
  });

  it('asks nothing for a green, a check out of scope, or one with no Actions run', async () => {
    const { read, api } = discountWith({});
    const green = { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' };
    const outside = redCheck('https://ci.example.com/build/5');
    assert.deepEqual(await read([green, outside]), ['success', 'failure']);
    assert.deepEqual(await read([redCheck()], () => false), ['failure']);
    assert.equal(api.calls.length, 0);
  });

  it('caches the cancelled-run read per run id but re-reads the later runs', async () => {
    const { read, api } = discountWith({
      [RUN_URL]: cancelledRun,
      [SIBLINGS_URL]: siblings(running),
    });
    await read([redCheck()]);
    await read([redCheck()]);
    assert.equal(api.calls.filter((c) => c === RUN_URL).length, 1);
    assert.equal(api.calls.filter((c) => c === SIBLINGS_URL).length, 2);
  });
});
