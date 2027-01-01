/**
 * `NEXT_COMMANDS.resumeLand` is what a `pending` terminal tells the caller to
 * run. It used to be a bare `--story <id>` confirm: a SINGLE probe that
 * answered `pending` and exited. So the cumulative `maxBudgetSeconds` give-up
 * — the only thing that posts the friction and flips a wedged Story to
 * `agent::blocked` — was reachable only inside the original close invocation.
 * A PR that wedged after the close returned could be resumed forever, always
 * answering `pending`, never escalating to anyone.
 *
 * `--wait` resumes the real bounded wait (the same phase the in-close path
 * runs, budget anchored at the PR's createdAt). The default stays a fast
 * one-shot flip, because the same CLI is also the idempotent
 * `confirmMerge` remedy and must not stall an operator-merge flow.
 */

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { forEachLine } from '../.agents/scripts/lib/observability/signals-writer.js';
import { blockOnUnlanded } from '../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-block.js';
import { resolveMergeWaitConfig } from '../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-decision.js';
import {
  exitCodeForTerminal,
  NEXT_COMMANDS,
  terminalFromWaitOutcome,
} from '../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import { runConfirmMerge } from '../.agents/scripts/single-story-confirm-merge.js';
import {
  HOUR_MS,
  makeClock as makeLimitClock,
  makeLimitedSpawn,
  makeProcess,
  NOW_MS,
} from './helpers/limited-gh.js';
import './helpers/local-session-env.js';

function fakeConfig() {
  return {
    project: { baseBranch: 'main', paths: { tempRoot: 'temp' } },
    github: { owner: 'o', repo: 'r' },
  };
}

function makeProvider(story) {
  return {
    getTicket: async () => ({ ...story }),
    updateTicket: async () => {},
  };
}

function makeGh() {
  return {
    pr: {
      list: async () => [{ number: 77, url: 'https://example/pull/77' }],
      view: async () => ({ state: 'OPEN', mergedAt: null }),
    },
  };
}

const OPEN_STORY = {
  id: 555,
  state: 'open',
  title: 'Waiting on merge',
  labels: ['agent::closing'],
};

describe('resumeLand command', () => {
  it('passes --wait, without which the resume cannot escalate', () => {
    assert.match(NEXT_COMMANDS.resumeLand(555), /--wait\b/);
    assert.match(NEXT_COMMANDS.resumeLand(555), /--story 555/);
  });
});

describe('single-story-confirm-merge --wait', () => {
  it('delegates to the bounded merge wait instead of probing once', async () => {
    const calls = [];
    await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: fakeConfig(),
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async (args) => {
        calls.push(args);
        return {
          confirmed: false,
          terminal: 'pending',
          waitBudget: {
            maxWaitSeconds: 300,
            waitedSeconds: 300,
            cumulativeSeconds: 300,
            maxBudgetSeconds: 3600,
          },
          prProbe: { state: 'OPEN', checksStatus: 'still-running' },
        };
      },
    });

    assert.equal(calls.length, 1, 'the wait phase must run');
    assert.equal(calls[0].storyId, 555);
    assert.equal(calls[0].prNumber, 77);
    assert.equal(
      calls[0].autoMergeEnabled,
      true,
      'the close already armed it; the resume is picking that wait back up',
    );
  });

  it('surfaces the wait phase blocking a wedged PR — the escalation that was unreachable', async () => {
    const { terminal, success } = await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: fakeConfig(),
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async () => ({
        confirmed: false,
        terminal: 'blocked',
        blockClass: 'checks-pending-timeout',
        reason: 'watch budget exhausted after 3600 seconds',
        frictionCommentId: '1',
        elapsedSeconds: 3600,
        prProbe: { state: 'OPEN', checksStatus: 'still-running' },
      }),
    });

    assert.equal(terminal.status, 'blocked');
    assert.equal(terminal.blocked.blockClass, 'checks-pending-timeout');
    assert.equal(success, true, 'blocked is a reported terminal, not a crash');
    assert.deepEqual(terminal.sessionTitle, {
      title: '◕ #555: Waiting on merge',
      apply: true,
    });
  });

  it('reports landed with the tail when the resumed wait sees the merge', async () => {
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: fakeConfig(),
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async () => ({
        confirmed: true,
        terminal: 'landed',
        tail: {
          worktreeReap: true,
          refCleanup: true,
          baseFastForward: true,
          tempPurge: true,
          leaseRelease: true,
          epicRollup: true,
          details: {},
        },
        prProbe: { state: 'MERGED', checksStatus: 'success' },
      }),
    });

    assert.equal(terminal.status, 'landed');
    assert.deepEqual(terminal.sessionTitle, {
      title: '● #555: Waiting on merge',
      apply: true,
    });
  });

  it('carries a null sessionTitle when delivery.routing.sessionTitles is false', async () => {
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: {
        ...fakeConfig(),
        delivery: { routing: { sessionTitles: false } },
      },
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async () => ({
        confirmed: true,
        terminal: 'landed',
        tail: {
          worktreeReap: true,
          refCleanup: true,
          baseFastForward: true,
          tempPurge: true,
          leaseRelease: true,
          epicRollup: true,
          details: {},
        },
        prProbe: { state: 'MERGED', checksStatus: 'success' },
      }),
    });

    assert.equal(terminal.status, 'landed');
    assert.equal(terminal.sessionTitle, null);
  });

  it('without --wait stays a one-shot flip and never enters the wait phase', async () => {
    // The confirmMerge remedy path: the merge already happened, the operator
    // wants the label fixed now, not a five-minute poll.
    let entered = false;
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      // The land tail takes a real lock under `cwd`/.git.
      cwd: makeTempDir('story-555-'),
      pr: 77,
      wait: false,
      injectedProvider: makeProvider({
        ...OPEN_STORY,
        labels: ['agent::done'],
        state: 'closed',
      }),
      injectedConfig: fakeConfig(),
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      injectedReadPrMergeState: async () => ({
        state: 'MERGED',
        mergedAt: '2026-07-16T00:00:00Z',
      }),
      runConfirmMergePhaseFn: async () => {
        entered = true;
        return {};
      },
    });

    assert.equal(entered, false, 'the default path must not wait');
    assert.equal(terminal.status, 'landed');
  });
});

describe('single-story-confirm-merge --wait — its own agent::blocked', () => {
  const FRICTION = '<!-- ap:structured-comment type="friction" -->';

  /** One Story on GitHub: labels, the events they leave, and comments. */
  function storyOnGitHub(label = 'agent::closing') {
    const story = { label, events: [], comments: [], nextId: 1 };
    story.set = (next) => {
      if (next === story.label) return;
      story.label = next;
      story.events.push({
        id: story.nextId++,
        event: 'labeled',
        label: { name: next },
      });
    };
    story.comment = (body) => {
      const id = story.nextId++;
      story.comments.push({ id, body });
      return { commentId: id };
    };
    story.provider = {
      getTicket: async () => ({
        ...OPEN_STORY,
        labels: ['type::story', story.label],
      }),
      getTicketEvents: async () => [...story.events],
      getTicketComments: async () => [...story.comments],
      postComment: async (_id, { body }) => story.comment(body),
      updateTicket: async (_id, { labels }) => story.set(labels.add[0]),
    };
    return story;
  }

  const blockOn = (story) =>
    blockOnUnlanded({
      storyId: 555,
      prNumber: 77,
      prProbe: { state: 'OPEN', checksStatus: 'success' },
      budget: { elapsedSeconds: 1 },
      provider: story.provider,
      blockClassOverride: 'branch-protection-human-required',
      reasonOverride: 'needs an approval',
    });

  const envelopeOf = (waitOutcome) =>
    terminalFromWaitOutcome({
      waitOutcome,
      prNumber: 77,
      prUrl: null,
      autoMergeEnabled: true,
      storyId: 555,
      elapsedSeconds: 1,
    });

  /** Resume over `envelope`; returns the label the wait started under. */
  async function resume(story, envelope, { titles = true, outcome } = {}) {
    let during;
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: story.provider,
      injectedConfig: {
        ...fakeConfig(),
        delivery: { routing: { sessionTitles: titles } },
      },
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      readCloseEnvelopeFn: () => ({ envelope }),
      runConfirmMergePhaseFn: async () => {
        during = story.label;
        return outcome
          ? outcome()
          : {
              confirmed: false,
              terminal: 'pending',
              prProbe: { state: 'OPEN', checksStatus: 'still-running' },
            };
      },
    });
    return { during, terminal };
  }

  it('is taken off before the wait starts, titles on or off', async () => {
    for (const titles of [true, false]) {
      const story = storyOnGitHub();
      const envelope = envelopeOf(await blockOn(story));
      assert.equal(story.label, 'agent::blocked');
      const { during, terminal } = await resume(story, envelope, { titles });
      assert.equal(during, 'agent::closing');
      assert.equal(
        terminal.sessionTitle?.title,
        titles ? '◕ #555: Waiting on merge' : undefined,
      );
    }
  });

  it('comes back when the condition still holds, and the next resume clears it again', async () => {
    const story = storyOnGitHub();
    const envelope = envelopeOf(await blockOn(story));
    const { terminal } = await resume(story, envelope, {
      outcome: () => blockOn(story),
    });
    assert.equal(story.label, 'agent::blocked');
    assert.equal(terminal.sessionTitle.title, '⊗ #555: Waiting on merge');
    assert.equal((await resume(story, terminal)).during, 'agent::closing');
  });

  for (const [name, prepare] of [
    [
      'a person set after clearing ours',
      (story) => {
        story.set('agent::closing');
        story.set('agent::blocked');
      },
    ],
    [
      'another phase added to ours',
      (story) => story.comment(`${FRICTION}\n\nbase-sync refused`),
    ],
  ]) {
    it(`a block ${name} stays`, async () => {
      const story = storyOnGitHub();
      const envelope = envelopeOf(await blockOn(story));
      prepare(story);
      assert.equal((await resume(story, envelope)).during, 'agent::blocked');
    });
  }

  it('a block that was there before the merge wait blocked is never claimed', async () => {
    const story = storyOnGitHub();
    story.set('agent::blocked');
    const envelope = envelopeOf(await blockOn(story));
    assert.equal(envelope.blocked.blockEventId, null);
    assert.equal((await resume(story, envelope)).during, 'agent::blocked');
  });

  it('a refused read leaves the block and still runs the wait', async () => {
    const story = storyOnGitHub();
    const envelope = envelopeOf(await blockOn(story));
    story.provider.getTicketEvents = async () => {
      throw new Error('HTTP 502');
    };
    const { during, terminal } = await resume(story, envelope);
    assert.equal(during, 'agent::blocked');
    assert.equal(terminal.status, 'pending');
  });
});

describe('single-story-confirm-merge — the one read behind its title', () => {
  const PENDING = {
    confirmed: false,
    terminal: 'pending',
    waitBudget: {
      maxWaitSeconds: 300,
      waitedSeconds: 300,
      cumulativeSeconds: 300,
      maxBudgetSeconds: 3600,
    },
    prProbe: { state: 'OPEN', checksStatus: 'still-running' },
  };

  /** A resumed wait whose only ticket read is the title's. */
  async function confirmWith(getTicket, { titles = true } = {}) {
    const reads = [];
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: {
        ...makeProvider(OPEN_STORY),
        getTicket: (id) => {
          reads.push(id);
          return getTicket(id);
        },
      },
      injectedConfig: {
        ...fakeConfig(),
        delivery: { routing: { sessionTitles: titles } },
      },
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async () => PENDING,
    });
    return { terminal, reads };
  }

  it('reads the Story once when a title is due, and never when titles are off', async () => {
    const on = await confirmWith(async () => OPEN_STORY);
    assert.deepEqual(on.reads, [555]);
    assert.equal(on.terminal.sessionTitle.title, '◕ #555: Waiting on merge');
    const off = await confirmWith(async () => OPEN_STORY, { titles: false });
    assert.deepEqual(off.reads, []);
    assert.equal(off.terminal.sessionTitle, null);
  });

  for (const [name, getTicket] of [
    ['fails', async () => Promise.reject(new Error('HTTP 502'))],
    [
      'hits a used-up rate limit',
      async () => {
        throw Object.assign(new Error('API rate limit exceeded'), {
          kind: 'primary',
        });
      },
    ],
    [
      'throws before it returns a promise',
      () => {
        throw new Error('no credentials');
      },
    ],
  ]) {
    it(`carries the id alone and the same ending when the read ${name}`, async () => {
      const { terminal } = await confirmWith(getTicket);
      const { terminal: untitled } = await confirmWith(getTicket, {
        titles: false,
      });
      assert.deepEqual(terminal.sessionTitle, { title: '◕ #555', apply: true });
      assert.equal(terminal.status, untitled.status);
      assert.equal(
        exitCodeForTerminal(terminal),
        exitCodeForTerminal(untitled),
      );
      assert.equal(terminal.nextCommand, untitled.nextCommand);
    });
  }

  it('gives up on a read that hangs after 3 seconds and carries the id alone', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let asked = false;
    const running = confirmWith(() => {
      asked = true;
      return new Promise(() => {});
    });
    while (!asked) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(3000);
    const { terminal } = await running;
    assert.deepEqual(terminal.sessionTitle, { title: '◕ #555', apply: true });
    assert.equal(terminal.status, 'pending');
  });
});

/**
 * Asserted through the real CLI entry point rather than the emitter's own
 * signature: what regressed is the CALLER forgetting to name itself, which a
 * unit test on the emitter cannot see.
 */
describe('confirm-merge friction attribution', () => {
  /** Absolute per-test tempRoot — never the shared main-checkout temp. */
  let tempRoot;
  let config;

  beforeEach(async () => {
    tempRoot = await makeTempDir('confirm-merge-friction-');
    config = {
      ...fakeConfig(),
      project: { baseBranch: 'main', paths: { tempRoot } },
    };
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('records its OWN tool name, not the close CLI that never ran', async () => {
    // A resumed wait that spends the whole cumulative budget with the PR
    // still in flight — the one terminal this CLI emits friction for.
    await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: config,
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async () => ({
        confirmed: false,
        terminal: 'pending',
        waitBudget: {
          maxWaitSeconds: 300,
          waitedSeconds: 300,
          cumulativeSeconds: 3600,
          maxBudgetSeconds: 3600,
        },
        prProbe: { state: 'OPEN', checksStatus: 'still-running' },
      }),
    });

    const rows = [];
    await forEachLine(null, 555, (parsed) => rows.push(parsed), config);
    assert.equal(rows.length, 1, 'the exhausted budget must be recorded');
    assert.equal(rows[0].category, 'merge-wait-exhausted');
    assert.equal(rows[0].emitter.tool, 'single-story-confirm-merge');
  });
});

/**
 * The `--wait` resume enters the same wait close does, so it
 * gets the same recovery: the Story worktree (recreated when missing) for a
 * DIRTY sync, and the re-arm of a PR a new head disarmed.
 */
describe('single-story-confirm-merge --wait — the shared wait recovery (Story #5533)', () => {
  let tempRoot;
  beforeEach(async () => {
    tempRoot = await makeTempDir('confirm-merge-rearm-');
  });
  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('AC-3: resolves the Story worktree the way close does and hands it to the wait', async () => {
    const resolved = [];
    const calls = [];
    await runConfirmMerge({
      storyId: 555,
      cwd: tempRoot,
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: {
        ...fakeConfig(),
        project: { baseBranch: 'main', paths: { tempRoot } },
      },
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      resolveWorktreeFn: async (args) => {
        resolved.push(args);
        return '/repo/.worktrees/story-555';
      },
      runConfirmMergePhaseFn: async (args) => {
        calls.push(args);
        return {
          confirmed: false,
          terminal: 'pending',
          waitBudget: {
            maxWaitSeconds: 300,
            waitedSeconds: 300,
            cumulativeSeconds: 300,
            maxBudgetSeconds: 3600,
          },
          prProbe: { state: 'OPEN', checksStatus: 'still-running' },
        };
      },
    });
    assert.equal(
      resolved.length,
      0,
      'nothing resolves before a DIRTY sync needs it',
    );
    assert.equal(
      await calls[0].resolveWorktree(),
      '/repo/.worktrees/story-555',
    );
    assert.equal(resolved[0].storyId, 555);
    assert.equal(resolved[0].storyBranch, 'story-555');
  });

  it('confirms an already-merged PR whose worktree, local ref and remote branch are all gone', async () => {
    // The normal state after `--delete-branch` plus a sweep: the default
    // resolver would throw, so it must never run before the PR is read.
    const { runConfirmMergePhase } = await import(
      '../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js'
    );
    const tail = {
      worktreeReap: true,
      refCleanup: true,
      baseFastForward: true,
      tempPurge: true,
      leaseRelease: true,
      epicRollup: true,
      details: {},
    };
    let lazy = null;
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: tempRoot,
      pr: 77,
      wait: true,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: {
        ...fakeConfig(),
        project: { baseBranch: 'main', paths: { tempRoot } },
        delivery: { worktreeIsolation: { enabled: true } },
      },
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: (args) => {
        lazy = args.resolveWorktree;
        return runConfirmMergePhase({
          ...args,
          readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'x' }),
          confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
          runPostLandTailFn: async () => tail,
        });
      },
    });
    assert.equal(terminal.status, 'landed');
    assert.equal(terminal.tail.leaseRelease, true);
    await assert.rejects(
      () => lazy(),
      /cannot recreate the story-555 worktree/,
      'the resolver would have thrown had it run first',
    );
  });

  /** The last close's persisted envelope, as the resume reads it. */
  const envelopeFor = (pr) => () => ({
    envelope: { storyId: 555, status: 'pending', pr },
  });

  function unarmedGh(merges) {
    return {
      pr: {
        list: async () => [{ number: 77, url: 'https://example/pull/77' }],
        view: async () => ({
          state: 'OPEN',
          mergedAt: null,
          createdAt: new Date().toISOString(),
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: [],
          headRefOid: 'feedface',
          autoMergeRequest: null,
        }),
        merge: async (id, flags) => {
          merges.push([id, ...flags]);
          return { stdout: '', stderr: '' };
        },
      },
    };
  }

  it('never re-arms a PR the operator left un-armed, or one with no arm record', async () => {
    for (const pr of [
      {
        number: 77,
        autoMergeEnabled: false,
        autoMergeReason: 'disabled-by-flag',
      },
      {
        number: 77,
        autoMergeEnabled: false,
        autoMergeReason: 'disabled-by-policy-strict',
      },
      null,
    ]) {
      const merges = [];
      const { terminal } = await runConfirmMerge({
        storyId: 555,
        cwd: tempRoot,
        pr: 77,
        wait: true,
        maxWaitSeconds: 1,
        injectedProvider: makeProvider(OPEN_STORY),
        injectedConfig: {
          ...fakeConfig(),
          project: { baseBranch: 'main', paths: { tempRoot } },
        },
        injectedGh: unarmedGh(merges),
        injectedNotify: async () => {},
        readCloseEnvelopeFn: envelopeFor(pr),
      });
      assert.deepEqual(merges, [], JSON.stringify(pr));
      assert.equal(
        terminal.pr.autoMergeEnabled,
        false,
        'no evidence is carried forward',
      );
    }
  });

  it('AC-5: a resumed wait on an open, un-armed, not-red PR re-arms auto-merge', async () => {
    const merges = [];
    const gh = {
      pr: {
        list: async () => [{ number: 77, url: 'https://example/pull/77' }],
        view: async () => ({
          state: 'OPEN',
          mergedAt: null,
          createdAt: new Date().toISOString(),
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: [],
          headRefOid: 'feedface',
          autoMergeRequest: null,
        }),
        merge: async (id, flags) => {
          merges.push([id, ...flags]);
          return { stdout: '', stderr: '' };
        },
      },
    };
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: tempRoot,
      pr: 77,
      wait: true,
      maxWaitSeconds: 1,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: {
        ...fakeConfig(),
        project: { baseBranch: 'main', paths: { tempRoot } },
      },
      injectedGh: gh,
      injectedNotify: async () => {},
      readCloseEnvelopeFn: envelopeFor({
        number: 77,
        autoMergeEnabled: true,
        autoMergeReason: null,
      }),
    });
    assert.equal(terminal.status, 'pending', 'a re-arm is not a terminal');
    assert.equal(
      terminal.pr.autoMergeEnabled,
      true,
      'the evidence carries forward',
    );
    assert.deepEqual(
      merges,
      [['77', '--auto', '--squash', '--delete-branch']],
      'armed once for the one head it saw',
    );
  });

  /** A PR an advisory red disarmed on head `feedface`; the gh fake lands it once re-armed. */
  function advisoryGh({ merges, policyImpact }) {
    let armed = false;
    return {
      pr: {
        list: async () => [{ number: 77, url: 'https://example/pull/77' }],
        view: async () => ({
          state: armed ? 'MERGED' : 'OPEN',
          mergedAt: armed ? new Date().toISOString() : null,
          createdAt: new Date().toISOString(),
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: [
            { name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { name: 'policy-impact', ...policyImpact },
          ],
          headRefOid: 'feedface',
          autoMergeRequest: null,
        }),
        merge: async (id, flags) => {
          merges.push([id, ...flags]);
          armed = true;
          return { stdout: '', stderr: '' };
        },
      },
    };
  }

  async function resumeAdvisoryBlocked(policyImpact, { nowMsFn } = {}) {
    const { runConfirmMergePhase } = await import(
      '../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js'
    );
    // As an older version left it: its writer marked an advisory red.
    writeFileSync(
      path.join(tempRoot, 'story-555-ci-digest.json'),
      JSON.stringify({
        headSha: 'feedface',
        failingCheck: 'policy-impact',
        allFailures: [
          { name: 'policy-impact', outcome: 'failure', required: false },
        ],
      }),
    );
    const merges = [];
    const { terminal } = await runConfirmMerge({
      storyId: 555,
      cwd: tempRoot,
      pr: 77,
      wait: true,
      maxWaitSeconds: 60,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: {
        ...fakeConfig(),
        project: { baseBranch: 'main', paths: { tempRoot } },
      },
      injectedGh: advisoryGh({ merges, policyImpact }),
      injectedNotify: async () => {},
      readCloseEnvelopeFn: envelopeFor({
        number: 77,
        autoMergeEnabled: true,
        autoMergeReason: null,
      }),
      runConfirmMergePhaseFn: (args) =>
        runConfirmMergePhase({
          ...args,
          maxWaitSeconds: 1,
          sleepFn: async () => {},
          ...(nowMsFn && { nowMsFn }),
          confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
          runPostLandTailFn: async () => ({
            worktreeReap: true,
            refCleanup: true,
            baseFastForward: true,
            tempPurge: true,
            leaseRelease: true,
            epicRollup: true,
            details: {},
          }),
        }),
    });
    return { terminal, merges };
  }

  it('Story #5876: resuming a Story an older version blocked on an advisory red re-arms and lands once the check is green', async () => {
    // A frozen clock keeps the 1s bound from expiring before the second poll
    // reads the merge; on the wall clock a slow runner hits it after poll 1.
    const { terminal, merges } = await resumeAdvisoryBlocked(
      { status: 'COMPLETED', conclusion: 'SUCCESS' },
      { nowMsFn: () => 0 },
    );
    assert.deepEqual(merges, [['77', '--auto', '--squash', '--delete-branch']]);
    assert.equal(terminal.status, 'landed');
  });

  it('Story #6469: the resume re-arms while the advisory check still runs', async () => {
    const { terminal, merges } = await resumeAdvisoryBlocked(
      { status: 'IN_PROGRESS' },
      { nowMsFn: () => 0 },
    );
    assert.deepEqual(merges, [['77', '--auto', '--squash', '--delete-branch']]);
    assert.equal(terminal.status, 'landed');
  });
});

describe('single-story-confirm-merge --wait — the resume bound', () => {
  async function boundOf({ mode, maxWaitSeconds }) {
    const config = {
      ...fakeConfig(),
      delivery: { mergeWatch: { mode, maxBudgetSeconds: 2400 } },
    };
    let seen;
    await runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      pr: 77,
      wait: true,
      maxWaitSeconds,
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: config,
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      runConfirmMergePhaseFn: async (args) => {
        seen = args.maxWaitSeconds;
        return {
          confirmed: false,
          terminal: 'pending',
          prProbe: { state: 'OPEN', checksStatus: 'still-running' },
        };
      },
    });
    return { seen, limits: resolveMergeWaitConfig(config, seen) };
  }

  for (const mode of ['sync', 'async']) {
    it(`AC-4: with no bound it waits for the remaining budget under mode=${mode}`, async () => {
      const { seen, limits } = await boundOf({ mode });
      assert.equal(seen, 2400);
      assert.equal(limits.singleProbe, false, 'no async single-probe cap');
      assert.equal(limits.maxWaitSeconds, limits.maxBudgetSeconds);
    });

    it(`AC-4: an explicit --max-wait-seconds wins under mode=${mode}`, async () => {
      const { seen, limits } = await boundOf({ mode, maxWaitSeconds: 90 });
      assert.equal(seen, 90);
      assert.equal(limits.maxWaitSeconds, 90);
    });
  }
});

describe('single-story-confirm-merge — a used-up rate limit before the PR is known', () => {
  const RESET_MS = NOW_MS + HOUR_MS / 2;

  function setUp(overrides) {
    const clock = makeLimitClock();
    const github = makeLimitedSpawn({
      now: clock.now,
      usedUp: { graphql: RESET_MS },
      answer: () =>
        JSON.stringify([{ number: 77, url: 'https://github.com/o/r/pull/77' }]),
    });
    const { gh } = makeProcess({ github, clock });
    const phases = [];
    const run = runConfirmMerge({
      storyId: 555,
      cwd: '/repo',
      injectedProvider: makeProvider(OPEN_STORY),
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedNotify: async () => {},
      waitClock: {
        nowMsFn: clock.now,
        sleepFn: clock.sleep,
        randomFn: () => 0,
      },
      readCloseEnvelopeFn: () => ({
        envelope: {
          storyId: 555,
          pr: { number: 77, autoMergeEnabled: true, autoMergeReason: null },
        },
      }),
      runConfirmMergePhaseFn: async (args) => {
        phases.push(args);
        return { terminal: 'pending', reason: 'bound', prProbe: null };
      },
      ...overrides,
    });
    return { run, clock, github, phases };
  }

  it('--wait sleeps through it, then waits on the PR it finds', async () => {
    const { run, clock, phases } = setUp({ wait: true });
    await run;
    assert.equal(clock.nowMs, RESET_MS);
    assert.equal(phases[0].prNumber, 77);
    assert.equal(phases[0].boundIsBudget, true);
  });

  it('the sleep before the wait is not charged to the merge-wait budget', async () => {
    const { runConfirmMergePhase } = await import(
      '../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js'
    );
    let polls = 0;
    const { run, clock } = setUp({
      wait: true,
      injectedConfig: {
        ...fakeConfig(),
        // Shorter than the sleep: charging it would block on poll 2.
        delivery: { mergeWatch: { maxBudgetSeconds: 1200 } },
      },
      runConfirmMergePhaseFn: (args) =>
        runConfirmMergePhase({
          ...args,
          readPrWaitProbeFn: async () => {
            polls += 1;
            return {
              state: 'OPEN',
              createdAt: new Date(NOW_MS - 60_000).toISOString(),
              checksStatus: 'still-running',
              ...(polls === 5 && { state: 'MERGED' }),
            };
          },
          confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
          runPostLandTailFn: async () => null,
        }),
    });
    const { terminal } = await run;
    assert.equal(terminal.status, 'landed');
    assert.equal(polls, 5);
    assert.ok(clock.nowMs > RESET_MS);
  });

  it('an explicit bound past the reset is spent by the sleep', async () => {
    const { run, phases } = setUp({ wait: true, maxWaitSeconds: 2000 });
    await run;
    assert.equal(phases[0].maxWaitSeconds, 200);
    assert.equal(phases[0].boundIsBudget, false);
  });

  for (const [mode, overrides, next] of [
    ['a bound before the reset', { wait: true, maxWaitSeconds: 60 }, /--wait$/],
    ['a single probe', {}, /--story 555$/],
  ]) {
    it(`${mode} ends pending, naming the reset and keeping the arm evidence`, async () => {
      const { run, clock, phases } = setUp(overrides);
      const { terminal } = await run;
      assert.equal(terminal.status, 'pending');
      assert.match(terminal.pendingReason, /it resets at/);
      assert.match(terminal.nextCommand, next);
      assert.equal(terminal.pr.autoMergeEnabled, true);
      assert.deepEqual(clock.sleeps, []);
      assert.deepEqual(phases, []);
    });
  }

  it('a merged PR whose done flip met the limit names the reset on its pending envelope', async () => {
    const { terminal, result } = await runConfirmMerge({
      storyId: 555,
      // The land tail takes a real lock under `cwd`/.git.
      cwd: makeTempDir('story-555-'),
      pr: 77,
      injectedProvider: {
        ...makeProvider(OPEN_STORY),
        updateTicket: async () => {
          throw Object.assign(
            new Error('GitHub API rate limit exceeded (core): it resets at X'),
            { kind: 'primary' },
          );
        },
      },
      injectedConfig: fakeConfig(),
      injectedGh: makeGh(),
      injectedNotify: async () => {},
      injectedReadPrMergeState: async () => ({
        state: 'MERGED',
        mergedAt: '2026-12-24T00:00:00Z',
      }),
    });
    assert.equal(terminal.status, 'pending');
    assert.match(terminal.pendingReason, /it resets at X/);
    assert.equal('limit' in result, false);
  });
});
