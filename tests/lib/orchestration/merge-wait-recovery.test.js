/**
 * `maybeRearmPr` re-arms a close-armed, un-armed pull request once per head
 * and verdict, unless a check that gates the merge is red or a red is recorded
 * against that head; never under `autoMerge: 'strict'`.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  maybeRearmPr,
  mergeWaitRecoverySeams,
} from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-recovery.js';

const HEAD = 'abc1234def';

function harness({ digest = null, config = {} } = {}) {
  const rearms = [];
  const lines = [];
  const state = { digest };
  const ctx = {
    storyId: 5876,
    prNumber: 42,
    cwd: '/repo',
    config,
    closeArmed: true,
    progress: (_tag, msg) => lines.push(msg),
    ...mergeWaitRecoverySeams({
      readCiDigestFn: () => state.digest,
      rearmAutoMergeFn: async (args) => {
        rearms.push(args);
        return { enabled: true };
      },
    }),
  };
  return { ctx, rearms, lines, state };
}

const unarmed = (overrides = {}) => ({
  state: 'OPEN',
  mergedAt: null,
  autoMergeArmed: false,
  checksStatus: 'success',
  headSha: HEAD,
  ...overrides,
});

describe('maybeRearmPr', () => {
  it('judges by the required checks where they were read, else by every check', async () => {
    for (const [checks, rearmed] of [
      [{ checksStatus: 'failure', requiredStatus: 'success' }, 1],
      [{ checksStatus: 'failure', requiredStatus: 'pending' }, 1],
      [{ checksStatus: 'failure', requiredStatus: 'failure' }, 0],
      [{ checksStatus: 'failure' }, 0],
      [{ checksStatus: 'still-running' }, 1],
    ]) {
      const h = harness();
      await maybeRearmPr(h.ctx, unarmed(checks));
      assert.equal(h.rearms.length, rearmed, JSON.stringify(checks));
    }
  });

  it('attempts it once per head and verdict, and reports a refusal once', async () => {
    const h = harness({ digest: { headSha: HEAD } });
    await maybeRearmPr(h.ctx, unarmed());
    await maybeRearmPr(h.ctx, unarmed());
    assert.equal(h.rearms.length, 0);
    assert.equal(
      h.lines.filter((l) => /not re-armed \(rerun/.test(l)).length,
      1,
    );
    h.state.digest = null;
    await maybeRearmPr(h.ctx, unarmed());
    await maybeRearmPr(h.ctx, unarmed());
    assert.equal(h.rearms.length, 1);
    assert.equal(h.rearms[0].prNumber, 42);
  });

  it('never re-arms under autoMerge strict, nor a PR close did not arm', async () => {
    const strict = harness({
      config: { delivery: { ci: { autoMerge: 'strict' } } },
    });
    await maybeRearmPr(strict.ctx, unarmed());
    assert.equal(strict.rearms.length, 0);
    const notOurs = harness();
    notOurs.ctx.closeArmed = false;
    await maybeRearmPr(notOurs.ctx, unarmed());
    assert.equal(notOurs.rearms.length, 0);
  });
});
