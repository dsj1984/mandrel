/**
 * The merge wait is the one command after a red check: it waits for CI, judges
 * the green against the recorded red, re-arms or merges, and lands. Each case
 * drives the wait against a fake GitHub with a real CI digest on disk, on both
 * transports unless its title names one.
 */

import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { recordRequiredRed } from '../../../../.agents/scripts/lib/orchestration/ci-red-handling.js';
import {
  readCiDigest,
  recordRerunAllowance,
  writeCiDigest,
} from '../../../../.agents/scripts/lib/orchestration/ci-rerun-guard.js';
import { runConfirmMergePhase } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js';
import { runPostLandTail } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/post-land.js';
import {
  NEXT_COMMANDS,
  terminalFromWaitOutcome,
} from '../../../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import {
  check,
  makeMergeWaitGitHub,
  runLink,
} from '../../../helpers/merge-wait-github.js';

const STORY = 6469;
const RED = 'red0000';
const FIXED = 'fixed00';

let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-no-rerun-');
});
afterEach(() => rmSync(tempRoot, { recursive: true, force: true }));

const scope = () => ({ storyId: STORY, tempRoot, cwd: tempRoot });
const digestFile = () => path.join(tempRoot, `story-${STORY}-ci-digest.json`);
const hasDigest = () => existsSync(digestFile());

const OFFLINE_DIGEST = {
  checkRunFn: () => ({
    runId: '9',
    url: 'https://github.com/o/r/actions/runs/9',
  }),
  logTailFn: () => 'Error: boom',
};

function recordRed(overrides = {}) {
  writeCiDigest({
    ...scope(),
    prNumber: 77,
    prRef: '77',
    headSha: RED,
    failures: [{ name: 'ci', outcome: 'failure' }],
    ...OFFLINE_DIGEST,
    ...overrides,
  });
}

function makeProvider() {
  const log = { comments: [], added: [] };
  return {
    log,
    getTicket: async (id) => ({
      id,
      state: 'open',
      labels: ['agent::closing'],
    }),
    getTicketComments: async () => [],
    updateTicket: async (_id, { labels }) => log.added.push(...labels.add),
    postComment: async (_id, { body }) => {
      log.comments.push(body);
      return { id: 1 };
    },
  };
}

/** One wait of at most a minute of the fake clock. */
async function wait(world, overrides = {}) {
  const github = makeMergeWaitGitHub(world);
  const provider = makeProvider();
  let nowMs = 0;
  const args = {
    cwd: tempRoot,
    storyId: STORY,
    storyBranch: `story-${STORY}`,
    baseBranch: 'main',
    prNumber: 77,
    prUrl: 'https://github.com/o/r/pull/77',
    autoMergeEnabled: true,
    autoMergeReason: null,
    closeArmed: true,
    provider,
    config: { project: { paths: { tempRoot } } },
    progress: () => {},
    injectedGh: github.gh,
    maxWaitSeconds: 60,
    nowMsFn: () => nowMs,
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
    runPostLandTailFn: async () => ({ details: {} }),
    recordRequiredRedFn: (red) =>
      recordRequiredRed({
        ...red,
        writeDigestFn: (w) =>
          (red.writeDigestFn ?? writeCiDigest)({ ...w, ...OFFLINE_DIGEST }),
      }),
    ...overrides,
  };
  const outcome = await runConfirmMergePhase(args);
  return {
    outcome,
    github: github.log,
    polled: github.polled(),
    ...provider.log,
  };
}

const green = (head, checks = []) => ({
  head,
  checks: [check('ci', 'SUCCESS'), ...checks],
});
const running = (head) => ({
  head,
  checks: [check('ci', null)],
  mergeState: 'BLOCKED',
});

/** What each transport does to land: its own merge, or GitHub's re-armed one. */
function assertLanded(run, transport, message) {
  assert.equal(run.outcome.terminal, 'landed', message);
  assert.deepEqual(run.comments, [], message);
  if (transport === 'rest') assert.equal(run.github.merges.length, 1, message);
  else assert.equal(run.github.arms, 1, message);
}

function assertUntouched(run, message) {
  assert.deepEqual(run.github, { merges: [], arms: 0, disarms: 0 }, message);
}

for (const transport of ['rest', 'graphql']) {
  describe(`the no-rerun rule over ${transport}`, () => {
    it('blocks a head whose recorded red turned green with no new commit', async () => {
      recordRed();
      const run = await wait({
        transport,
        polls: [running(RED), green(RED)],
      });
      assert.equal(run.polled, 2, 'it waits while checks still run');
      assertUntouched(run);
      assert.equal(run.outcome.terminal, 'blocked');
      assert.equal(run.outcome.blockClass, 'ci-rerun-refused');
      assert.deepEqual(run.added, ['agent::blocked']);
      assert.equal(run.comments.length, 1);
      const [comment] = run.comments;
      assert.match(comment, /Forbidden CI re-run detected/);
      assert.match(comment, /actions\/runs\/9/);
      assert.match(comment, /Error: boom/);
      const resume = NEXT_COMMANDS.resumeLand(STORY);
      assert.ok(comment.includes(resume));
      assert.ok(hasDigest(), 'the red stays on record');
      const terminal = terminalFromWaitOutcome({
        waitOutcome: run.outcome,
        storyId: STORY,
        prNumber: 77,
        autoMergeEnabled: true,
        elapsedSeconds: 1,
      });
      assert.equal(terminal.nextCommand, resume);
      assert.equal(terminal.blocked.recovery, 'operator');
    });

    it('refuses a red recorded without its commit the same way', async () => {
      recordRed({ headSha: null });
      const run = await wait({ transport, polls: [green(FIXED)] });
      assertUntouched(run);
      assert.equal(run.outcome.blockClass, 'ci-rerun-refused');
    });

    it('takes a head someone armed by hand off auto-merge before it blocks', async () => {
      recordRed();
      const run = await wait({ transport, polls: [green(RED)], armed: true });
      assert.deepEqual(run.github, { merges: [], arms: 0, disarms: 1 });
      assert.equal(run.outcome.blockClass, 'ci-rerun-refused');
    });

    it('never judges, merges or re-arms a pull request close did not arm', async () => {
      recordRed();
      const run = await wait(
        { transport, polls: [green(RED)] },
        { closeArmed: false },
      );
      assertUntouched(run);
      assert.equal(run.outcome.terminal, 'pending');
      assert.deepEqual(run.comments, []);
    });

    it('lands a fix, keeping the digest until the new head is green', async () => {
      recordRed();
      const heldWhileRunning = [];
      const run = await wait(
        // Close re-armed it: the wait's own re-arm would land the fake at once.
        { transport, polls: [running(FIXED), green(FIXED)] },
        {
          autoMergeReason: transport === 'rest' ? 'rest-merge-on-green' : null,
          recoverySeams: {
            rearmAutoMergeFn: async ({ gh }) => {
              heldWhileRunning.push(hasDigest());
              return heldWhileRunning.length > 1
                ? gh.pr.merge('77', ['--auto'])
                : { enabled: false, reason: 'not yet' };
            },
          },
        },
      );
      assert.equal(run.outcome.terminal, 'landed');
      assert.equal(heldWhileRunning[0], true);
      assert.equal(hasDigest(), false);
    });

    it('admits one same-head green per recorded allowance', async () => {
      for (const verdict of [
        'capacity',
        'unreproducible-tier',
        'governance-label',
      ]) {
        recordRed();
        assert.ok(recordRerunAllowance({ ...scope(), verdict }));
        const run = await wait({ transport, polls: [green(RED)] });
        assertLanded(run, transport, verdict);
        assert.equal(hasDigest(), false, `${verdict} is spent`);
        recordRed();
        assert.equal(readCiDigest(scope()).rerunAllowance, undefined);
      }
    });

    it('a digest of an older version that names only advisory reds blocks nothing', async () => {
      const failures = [{ name: 'size', outcome: 'failure', required: false }];
      writeFileSync(
        digestFile(),
        JSON.stringify({ headSha: RED, allFailures: failures }),
      );
      const run = await wait({ transport, polls: [green(RED)] });
      assertLanded(run, transport);
    });
  });

  describe(`a red from a cancelled run over ${transport}`, () => {
    const cancelled = {
      id: 100,
      status: 'completed',
      conclusion: 'cancelled',
      head_sha: RED,
      workflow_id: 7,
    };
    const later = (status, conclusion) => ({
      id: 101,
      status,
      conclusion,
      html_url: 'https://github.com/o/r/actions/runs/101',
    });
    const redPoll = {
      head: RED,
      checks: [check('ci', 'FAILURE', { detailsUrl: runLink(100) })],
      mergeState: 'BLOCKED',
    };

    it('waits for the run that replaced it', async () => {
      const run = await wait({
        transport,
        polls: [redPoll, redPoll, green(RED)],
        armed: true,
        runs: [cancelled, later('in_progress', null)],
      });
      assertUntouched(run);
      assert.equal(run.outcome.terminal, 'pending');
      assert.equal(hasDigest(), false);
    });

    it('fails fast once that run is red, naming it in the digest', async () => {
      const seen = [];
      const run = await wait(
        {
          transport,
          polls: [redPoll],
          armed: true,
          runs: [cancelled, later('completed', 'failure')],
        },
        {
          recordRequiredRedFn: async (red) => {
            seen.push(...red.failures);
            return { disarm: await red.disarmFn(), digestPaths: null };
          },
        },
      );
      assert.equal(run.outcome.blockClass, 'checks-failed');
      assert.equal(run.github.disarms, 1);
      assert.deepEqual(seen, [{ name: 'ci', outcome: 'failure', runId: 101 }]);
    });

    it('stands with no later run, or when the runs cannot be read', async () => {
      const older = { ...later('completed', 'success'), id: 99 };
      for (const runs of [[cancelled], [older, cancelled], []]) {
        const run = await wait({ transport, polls: [redPoll], runs });
        assert.equal(run.outcome.blockClass, 'checks-failed');
        assert.ok(run.comments[0].includes(NEXT_COMMANDS.resumeLand(STORY)));
        assert.ok(hasDigest());
      }
    });
  });

  describe(`advisory checks over ${transport}`, () => {
    const unstable = (head, conclusion) => ({
      ...green(head, [check('size', conclusion)]),
      mergeState: 'UNSTABLE',
    });

    it('a red or running one never delays the merge, or the re-arm after a fix', async () => {
      for (const conclusion of ['FAILURE', null]) {
        recordRed();
        const run = await wait({
          transport,
          polls: [unstable(FIXED, conclusion)],
        });
        assertLanded(run, transport, String(conclusion));
        assert.equal(run.github.disarms, 0);
        assert.equal(hasDigest(), false);
      }
    });

    it('a green required check behind one is still judged', async () => {
      recordRed();
      const run = await wait({ transport, polls: [unstable(RED, 'FAILURE')] });
      assertUntouched(run);
      assert.equal(run.outcome.blockClass, 'ci-rerun-refused');
    });
  });
}

describe('the REST merge', () => {
  const transport = 'rest';
  const NO_REARM = {
    recoverySeams: { rearmAutoMergeFn: async () => ({ enabled: false }) },
  };

  it('waits for every check without a readable, non-empty required set', async () => {
    for (const required of [null, []]) {
      for (const conclusion of ['FAILURE', null]) {
        const polls = [
          {
            ...green(FIXED, [check('size', conclusion)]),
            mergeState: 'UNSTABLE',
          },
        ];
        const held = await wait({ transport, polls, required }, NO_REARM);
        assert.deepEqual(held.github.merges, []);
        assert.equal(held.outcome.terminal, 'pending');
      }
      const run = await wait({ transport, polls: [green(FIXED)], required });
      assert.deepEqual(run.github.merges, [FIXED]);
    }
  });

  it('never takes a required check that has not reported for green', async () => {
    const required = ['ci', 'late'];
    const run = await wait(
      { transport, polls: [green(FIXED)], required },
      NO_REARM,
    );
    assert.deepEqual(run.github.merges, []);
    const reported = green(FIXED, [check('late', 'SUCCESS')]);
    const landed = await wait({
      transport,
      polls: [green(FIXED), reported],
      required,
    });
    assert.deepEqual(landed.github.merges, [FIXED]);
  });

  it('judges the newest run of a name, so a labelled re-run can land', async () => {
    recordRed();
    recordRerunAllowance({ ...scope(), verdict: 'governance-label' });
    const at = (minute) => ({ startedAt: `2026-12-24T00:0${minute}:00Z` });
    const run = await wait({
      transport,
      polls: [
        {
          head: RED,
          checks: [
            check('ci', 'SUCCESS', at(5)),
            check('ci', 'FAILURE', at(1)),
          ],
        },
      ],
    });
    assert.deepEqual(run.github.merges, [RED]);
  });

  it('spends an allowance on the green, not on the merge', async () => {
    recordRed();
    recordRerunAllowance({ ...scope(), verdict: 'capacity' });
    const run = await wait(
      { transport, polls: [green(RED)], refusedMerges: 1 },
      NO_REARM,
    );
    assert.equal(run.outcome.terminal, 'landed');
    assert.equal(hasDigest(), false);
  });
});

describe('a merge-queue ejection', () => {
  const queueRun = {
    id: 501,
    name: 'CI',
    url: 'https://github.com/o/r/actions/runs/501',
    conclusion: 'failure',
  };

  it('is reported as queue-ejected again on a resume of the same head', async () => {
    recordRed({ failures: [{ name: 'test', outcome: 'failure' }] });
    const run = await wait(
      { transport: 'graphql', polls: [green(RED)] },
      {
        readQueueEjectionFn: async () => ({
          verdict: 'own',
          labels: [],
          run: queueRun,
          failedJobs: ['test'],
        }),
      },
    );
    assert.equal(run.outcome.blockClass, 'queue-ejected');
    assert.deepEqual(readCiDigest(scope()).queueRun, queueRun);
    assert.ok(run.comments[0].includes(NEXT_COMMANDS.resumeLand(STORY)));
  });

  it('stays queue-ejected, from its digest, where the queue cannot be read', async () => {
    recordRed({ queueRun });
    const run = await wait({ transport: 'rest', polls: [green(RED)] });
    assertUntouched(run);
    assert.equal(run.outcome.blockClass, 'queue-ejected');
    assert.match(run.comments[0], /runs\/501/);
    assert.doesNotMatch(run.comments[0], /Forbidden CI re-run/);
  });

  it('is GitHub’s to decide once the pull request is queued again', async () => {
    recordRed({ queueRun });
    const run = await wait(
      { transport: 'graphql', polls: [green(RED)] },
      {
        readPrWaitProbeFn: async () => ({
          state: 'OPEN',
          checksStatus: 'success',
          mergeStateStatus: 'BLOCKED',
          headSha: RED,
          inMergeQueue: true,
          autoMergeArmed: false,
        }),
      },
    );
    assertUntouched(run);
    assert.equal(run.outcome.terminal, 'pending');
  });
});

describe('a landed Story', () => {
  it('leaves no CI digest behind, whoever merged it', async () => {
    recordRed();
    const ok = async () => ({});
    const tail = await runPostLandTail({
      storyId: STORY,
      storyBranch: `story-${STORY}`,
      baseBranch: 'main',
      cwd: tempRoot,
      provider: {},
      config: { project: { paths: { tempRoot } } },
      gitSpawnFn: () => ({ status: 1, stdout: '', stderr: '' }),
      planFastForwardFn: () => ({
        runnable: false,
        reason: 'already-up-to-date',
      }),
      acquireLockWithWaitFn: async () => ({ acquired: false, reason: 'test' }),
      purgeStoryTempArtifactsFn: ok,
      releaseStoryLeaseFn: ok,
      reapPlanRunLabelsForStoryFn: ok,
      rollUpEpicForStoryFn: ok,
      reapWorktreePhaseFn: async () => ({ skipped: true }),
      recordStoryDispositionsFn: async () => ({ ok: true }),
      recordLandReviewFn: async () => ({ ok: true }),
    });
    assert.equal(tail.tempPurge, true);
    assert.equal(hasDigest(), false);
  });
});
