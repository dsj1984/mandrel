/**
 * Degrade paths of the merge wait's sibling modules: the best-effort blocking terminals, and the
 * friction text for partial red records.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
  it('flip-failed survives a failing comment, and writes no label', async () => {
    const { lines, progress } = progressLog();
    const out = await pendOnFlipFailed({
      storyId: 7,
      prNumber: 9,
      reason: 'flip failed',
      elapsedSeconds: 4,
      provider: failingProvider(),
      progress,
    });
    assert.equal(out.terminal, 'pending');
    assert.equal(out.mergedFlipFailed, true);
    assert.equal(out.frictionCommentId, null);
    assert.equal(out.prProbe.state, 'MERGED');
    for (const needle of ['friction comment', 'labels unchanged']) {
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

  it('unlanded without a PR number still posts its friction and survives a failing flip', async () => {
    const { lines, progress } = progressLog();
    const out = await blockOnUnlanded({
      storyId: 7,
      prNumber: null,
      provider: failingProvider({ comment: false }),
      progress,
      classifyMergeBlockFn: () => ({ blockClass: 'arm-failure', reason: 'r' }),
    });
    assert.equal(out.elapsedSeconds, 0);
    assert.equal(out.frictionCommentId, '55');
    assert.ok(lines.some((l) => l.includes('Failed to flip')));
  });

  it('unlanded defaults the reason to the class and names the kind of block', async () => {
    const bodies = [];
    const out = await blockOnUnlanded({
      storyId: 7,
      prNumber: 9,
      budget: { elapsedSeconds: 2 },
      provider: {
        ...failingProvider({ update: false }),
        postComment: async (_id, { body }) => {
          bodies.push(body);
          return { commentId: 55 };
        },
      },
      blockClassOverride: 'checks-failed',
    });
    assert.equal(out.reason, 'checks-failed');
    assert.match(bodies[0], /`checks-failed`/);
    assert.match(bodies[0], /recovery/i);
  });

  it('never-armed names an unknown reason', async () => {
    const { lines, progress } = progressLog();
    await blockNeverArmed({
      storyId: 7,
      prNumber: 9,
      provider: failingProvider({ comment: false, update: false }),
      progress,
      classifyMergeBlockFn: () => ({ blockClass: 'arm-failure', reason: 'r' }),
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
