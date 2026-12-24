/**
 * `settleDirtyPr` leaves its own clean merge of the base to the required
 * checks, as close does. `maybeRearmPr` re-arms a close-armed, un-armed pull request once per head
 * and verdict, unless a check that gates the merge is red or a red is recorded
 * against that head; never under `autoMerge: 'strict'`.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { gitSpawn } from '../../../.agents/scripts/lib/git-utils.js';
import {
  checkedIdentity,
  handoffStatePath,
  readCloseDeferral,
  writeHandoffRecord,
} from '../../../.agents/scripts/lib/orchestration/handoff-state.js';
import {
  maybeRearmPr,
  mergeWaitRecoverySeams,
  settleDirtyPr,
} from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-recovery.js';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  makeGitRepo,
  runGit,
  seedGitIdentity,
} from '../../fixtures/git-fixture.js';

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

describe('settleDirtyPr — a clean merge of the base goes to the required checks', () => {
  const STORY = 6476;

  /** A DIRTY pull request whose sync merged cleanly over a `ready` handoff. */
  async function settle({ sync = {}, contexts = ['ci'], ready = true }) {
    const worktreePath = makeGitRepo({ prefix: 'dirty-sync-' });
    seedGitIdentity(worktreePath);
    const tempRoot = makeTempDir('dirty-sync-state-');
    const config = { project: { paths: { tempRoot } } };
    const preSyncHead = runGit(worktreePath, 'rev-parse', 'HEAD');
    const identity = {
      cwd: worktreePath,
      ref: 'HEAD',
      baseBranch: 'main',
      config,
      git: gitSpawn,
    };
    if (ready) {
      const logDir = path.join(tempRoot, 'orchestration');
      writeHandoffRecord(handoffStatePath(logDir, STORY), {
        checked: checkedIdentity(identity),
        state: { results: {} },
        envelope: { status: 'ready', gates: {} },
      });
    }
    fs.writeFileSync(path.join(worktreePath, 'from-base.txt'), 'merged');
    runGit(worktreePath, 'add', '-A');
    runGit(worktreePath, 'commit', '-q', '-m', 'the merge');
    const pushes = [];
    const required_status_checks = contexts.map((context) => ({ context }));
    const parameters = { required_status_checks };
    const rules = [{ type: 'required_status_checks', parameters }];
    const ctx = {
      storyId: STORY,
      storyBranch: 'story-6476',
      baseBranch: 'main',
      prNumber: 42,
      cwd: '/repo',
      worktreePath,
      config,
      limits: { updateAttempts: 3 },
      waitGh: {
        api: async ({ endpoint }) => ({
          stdout: endpoint.includes('/rules/') ? JSON.stringify(rules) : '{}',
        }),
        pr: {
          view: async () => ({ body: 'Closes #6476' }),
          edit: async () => {},
        },
      },
      ...mergeWaitRecoverySeams({
        currentBranchFn: () => 'story-6476',
        integrateRemoteFn: () => ({ ok: true }),
        syncBranchFromBaseFn: async () => ({
          synced: true,
          kind: 'merge-commit',
          preSyncHead,
          ...sync,
        }),
        pushStoryBranchFn: (args) => pushes.push(args),
      }),
    };
    const probe = { state: 'OPEN', mergeStateStatus: 'DIRTY' };
    const { outcome } = await settleDirtyPr(ctx, { updatesUsed: 0 }, probe);
    assert.equal(outcome, null);
    return {
      treeSettled: pushes[0].treeSettled,
      remembered: readCloseDeferral(STORY, config, checkedIdentity(identity)),
    };
  }

  it('is pushed marked, and a close run again there starts no gate', async () => {
    const { treeSettled, remembered } = await settle({});
    assert.equal(treeSettled, true);
    assert.deepEqual(remembered.ciChecks, ['ci']);
  });

  it('is not remembered over a head no handoff or deferral covers', async () => {
    const { treeSettled, remembered } = await settle({ ready: false });
    assert.equal(treeSettled, true);
    assert.equal(remembered, null);
  });

  for (const [label, args] of [
    [
      'the wait chose baseline rows after a conflict',
      { sync: { resolvedBaselineFiles: ['baselines/crap.json'] } },
    ],
    ['the base requires no check', { contexts: [] }],
    ['nothing was merged', { sync: { kind: 'noop-already-current' } }],
  ]) {
    it(`keeps the whole hook when ${label}`, async () => {
      const { treeSettled, remembered } = await settle(args);
      assert.equal(treeSettled, false);
      assert.equal(remembered, null);
    });
  }
});
