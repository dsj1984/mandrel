/**
 * Degrade paths of the merge wait's sibling modules: the advisory gate's
 * enrich and rerun fallbacks, the best-effort blocking terminals, and the
 * friction text for partial red records.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveAdvisoryUnlanded } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-advisory.js';
import {
  blockNeverArmed,
  blockOnUnlanded,
  pendOnFlipFailed,
  recordRed,
} from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-block.js';
import {
  failureOfRun,
  formatFlipFailedFriction,
  formatUnlandedFriction,
} from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-render.js';

const progressLog = () => {
  const lines = [];
  return { lines, progress: (_tag, line) => lines.push(line) };
};

function advisoryCtx({ api, allowance = 0, progress } = {}) {
  return {
    storyId: 7,
    prNumber: 9,
    cwd: '/repo',
    config: {},
    blockOnAdvisoryFailure: true,
    advisoryAllowlist: [],
    rerunState: { allowance, remaining: allowance, issued: new Set() },
    ghTimeoutMs: 1000,
    progress,
    injectedGh: { api },
    disarmAutoMergeFn: async () => ({ disarmed: true }),
    recordRequiredRedFn: async () => ({ digestPaths: null }),
  };
}

const unstable = (runs, headSha = 'abc') => ({
  mergeStateStatus: 'UNSTABLE',
  redHeadRuns: runs,
  headSha,
});

describe('merge-wait-advisory', () => {
  it('keeps polling when the advisory gate is off', async () => {
    const ctx = { ...advisoryCtx(), blockOnAdvisoryFailure: false };
    assert.equal(
      await resolveAdvisoryUnlanded(ctx, unstable([{ name: 'a' }]), 1),
      null,
    );
  });

  it('blocks from the rollup alone when the check-run read throws', async () => {
    const { lines, progress } = progressLog();
    const ctx = advisoryCtx({
      progress,
      api: async () => {
        throw new Error('api down');
      },
    });
    const out = await resolveAdvisoryUnlanded(
      ctx,
      unstable([{ conclusion: 'FAILURE' }]),
      3,
    );
    assert.match(out.blockClassOverride, /^advisory-gate-/);
    assert.ok(lines.some((l) => l.includes('Could not read the advisory')));
  });

  it('blocks without enriching when the probe has no head sha', async () => {
    let called = false;
    const ctx = advisoryCtx({
      api: async () => {
        called = true;
      },
    });
    const out = await resolveAdvisoryUnlanded(
      ctx,
      unstable([{ name: 'a', conclusion: 'FAILURE' }], null),
      1,
    );
    assert.equal(called, false);
    assert.equal(out.redRecord.failures[0].name, 'a');
  });

  it('tolerates an empty check-run payload', async () => {
    const ctx = advisoryCtx({ api: async () => ({}) });
    const out = await resolveAdvisoryUnlanded(
      ctx,
      unstable([{ name: 'a', conclusion: 'FAILURE' }]),
      1,
    );
    assert.equal(out.redRecord.failures.length, 1);
  });

  it('blocks when an allowance exists but no run id is readable', async () => {
    const { lines, progress } = progressLog();
    const ctx = advisoryCtx({
      allowance: 1,
      progress,
      api: async () => ({
        stdout: JSON.stringify({ check_runs: [{ name: '' }, { name: 'a' }] }),
      }),
    });
    const out = await resolveAdvisoryUnlanded(
      ctx,
      unstable([{ name: 'a', conclusion: 'FAILURE' }]),
      1,
    );
    assert.ok(out);
    assert.equal(ctx.rerunState.remaining, 1);
    assert.ok(lines.some((l) => l.includes('no workflow run id')));
  });

  it('blocks when the rerun POST fails', async () => {
    const ctx = advisoryCtx({
      allowance: 1,
      api: async ({ method }) => {
        if (method === 'POST') throw new Error('forbidden');
        return { stdout: '{}' };
      },
    });
    const out = await resolveAdvisoryUnlanded(
      ctx,
      unstable([{ name: 'a', conclusion: 'FAILURE', runId: 5 }]),
      1,
    );
    assert.ok(out);
    assert.equal(ctx.rerunState.remaining, 1);
  });

  it('spends one rerun, then ignores the stale snapshot it re-ran', async () => {
    const ctx = advisoryCtx({
      allowance: 1,
      api: async () => ({ stdout: '{}' }),
    });
    const probe = unstable([
      {
        name: 'a',
        conclusion: 'FAILURE',
        detailsUrl: 'https://github.com/o/r/actions/runs/12/job/3',
      },
    ]);
    assert.equal(await resolveAdvisoryUnlanded(ctx, probe, 1), null);
    assert.equal(ctx.rerunState.remaining, 0);
    assert.equal(await resolveAdvisoryUnlanded(ctx, probe, 2), null);
  });
});

function failingProvider({ comment = true, update = true } = {}) {
  return {
    getTicket: async () => ({ id: 7, labels: ['agent::closing'] }),
    updateTicket: async () => {
      if (update) throw new Error('label write refused');
    },
    postComment: async () => {
      if (comment) throw new Error('comment refused');
      return { commentId: 55 };
    },
  };
}

describe('merge-wait-block', () => {
  it('flip-failed survives a failing emit and comment, and writes no label', async () => {
    const { lines, progress } = progressLog();
    const out = await pendOnFlipFailed({
      storyId: 7,
      prNumber: 9,
      reason: 'flip failed',
      elapsedSeconds: 4,
      provider: failingProvider(),
      progress,
      emitMergeFlipFailedFn: () => {
        throw new Error('emit refused');
      },
    });
    assert.equal(out.terminal, 'pending');
    assert.equal(out.mergedFlipFailed, true);
    assert.equal(out.frictionCommentId, null);
    assert.equal(out.prProbe.state, 'MERGED');
    for (const needle of [
      'emit failed',
      'friction comment',
      'labels unchanged',
    ]) {
      assert.ok(
        lines.some((l) => l.includes(needle)),
        needle,
      );
    }
    assert.ok(!lines.some((l) => l.includes('agent::blocked')));
  });

  it('records a thrown red handling as an undisarmed, digestless record', async () => {
    const record = await recordRed(
      {
        storyId: 7,
        prNumber: 9,
        cwd: '/repo',
        recordRequiredRedFn: async () => {
          throw new Error('digest refused');
        },
      },
      null,
      [],
    );
    assert.equal(record.headSha, null);
    assert.equal(record.disarm.disarmed, false);
    assert.equal(record.digestError, 'digest refused');
  });

  it('unlanded without a PR number skips the emit and survives a failing flip', async () => {
    const { lines, progress } = progressLog();
    const out = await blockOnUnlanded({
      storyId: 7,
      prNumber: null,
      provider: failingProvider({ comment: false }),
      progress,
      classifyMergeBlockFn: () => ({ blockClass: 'arm-failure', reason: 'r' }),
      emitMergeUnlandedFn: () => assert.fail('must not emit'),
    });
    assert.equal(out.elapsedSeconds, 0);
    assert.equal(out.frictionCommentId, '55');
    assert.ok(lines.some((l) => l.includes('No parseable PR number')));
    assert.ok(lines.some((l) => l.includes('Failed to flip')));
  });

  it('unlanded survives a failing emit and defaults the reason to the class', async () => {
    const { lines, progress } = progressLog();
    const out = await blockOnUnlanded({
      storyId: 7,
      prNumber: 9,
      budget: { elapsedSeconds: 2 },
      provider: failingProvider({ comment: false, update: false }),
      progress,
      blockClassOverride: 'checks-failed',
      emitMergeUnlandedFn: () => {
        throw new Error('emit refused');
      },
    });
    assert.equal(out.reason, 'checks-failed');
    assert.ok(lines.some((l) => l.includes('merge.unlanded emit failed')));
  });

  it('never-armed names an unknown reason', async () => {
    const { lines, progress } = progressLog();
    await blockNeverArmed({
      storyId: 7,
      prNumber: 9,
      provider: failingProvider({ comment: false, update: false }),
      progress,
      classifyMergeBlockFn: () => ({ blockClass: 'arm-failure', reason: 'r' }),
      emitMergeUnlandedFn: () => {},
    });
    assert.ok(lines[0].includes('(unknown)'));
  });
});

describe('merge-wait-render', () => {
  it('names an already-unarmed PR and a missing digest', () => {
    const body = formatUnlandedFriction({
      storyId: 7,
      prNumber: 9,
      blockClass: 'checks-failed',
      reason: 'red',
      elapsedSeconds: 1,
      redRecord: { disarm: { disarmed: true, alreadyUnarmed: true } },
    });
    assert.match(body, /already un-armed/);
    assert.match(body, /No CI digest was written \(no Story scope\)/);
  });

  it('warns when the red handling never ran', () => {
    const body = formatUnlandedFriction({
      storyId: 7,
      prUrl: 'https://example.test/pr/9',
      blockClass: 'checks-failed',
      reason: 'red',
      elapsedSeconds: 1,
    });
    assert.match(body, /the red handling did not run/);
    assert.match(body, /https:\/\/example\.test\/pr\/9/);
  });

  it('labels a queue run by id when it has no url', () => {
    const body = formatUnlandedFriction({
      storyId: 7,
      prNumber: 9,
      blockClass: 'queue-ejected',
      reason: 'ejected',
      elapsedSeconds: 1,
    });
    assert.match(body, /queue run #undefined/);
  });

  it('falls back to "the PR" with neither number nor url', () => {
    const body = formatFlipFailedFriction({
      storyId: 7,
      reason: 'r',
      elapsedSeconds: 1,
    });
    assert.match(body, /Story #7: the PR \*\*merged successfully\*\*/);
  });

  it('defaults an anonymous red run', () => {
    assert.deepEqual(failureOfRun({}), { name: 'unknown', outcome: 'failure' });
  });
});
