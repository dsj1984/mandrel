/**
 * The post-land tail serializes its local-checkout git
 * mutations (`stepRefCleanup` + `stepBaseFastForward`) behind a best-effort
 * cross-process lock keyed on the main checkout.
 *
 * Under concurrent delivery (multiple story-workers closing against one
 * shared checkout with per-Story worktrees), an unserialized tail races on
 * the `main` ref and the worktree registry. These tests pin three properties:
 *
 *   1. The lock wraps ONLY the two git mutations; the GitHub-touching steps
 *      run outside it.
 *   2. The lock is never load-bearing: a failed acquire still runs the
 *      mutations (proceeding is the same best-effort contract every tail
 *      step has).
 *   3. Two concurrent tails against one real lockfile never interleave their
 *      critical sections.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { emitRuntimeFriction } from '../../../.agents/scripts/lib/observability/runtime-friction.js';
import { runPostLandTail } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/post-land.js';
import { reapWorktreePhase } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/worktree-reap.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

function fakeGitSpawn(trace) {
  return (_cwd, ...args) => {
    if (args[0] === 'show-ref') return { status: 0 };
    if (args[0] === 'branch' && args[1] === '-D') {
      trace?.push('refCleanup');
      return { status: 0 };
    }
    return { status: 0 };
  };
}

/** Base seams that let both git mutations run to a clean success. */
function baseSeams(trace) {
  return {
    gitSpawnFn: fakeGitSpawn(trace),
    planFastForwardFn: () => ({ runnable: true, reason: null }),
    executeFastForwardFn: () => {
      trace?.push('baseFastForward');
      return { applied: true, behind: 1 };
    },
    // Stubbed deliberately, for isolation: the real purge resolves its tempRoot from `config`,
    // which these tests do not pass, so an unstubbed call would scan a temp
    // tree this suite does not own. The engine has its own suite.
    purgeStoryTempArtifactsFn: async () => {
      trace?.push('tempPurge');
      return { skipped: null, purged: [], errors: [], bytesReclaimed: 0 };
    },
    // Stubbed for the same isolation reason: the real release
    // resolves an operator handle from `config` and PATCHes a live ticket's
    // assignees, so an unstubbed call would reach GitHub for a real Story id.
    releaseStoryLeaseFn: async () => {
      trace?.push('leaseRelease');
      return { released: true, owner: 'tester', reason: 'released' };
    },
    // Stubbed for the same isolation reason: the real rollup
    // lists open Epics and PATCHes a container, so an unstubbed call would
    // reach GitHub. Its own engine suite is `epic-rollup.test.js`.
    rollUpEpicForStoryFn: async () => {
      trace?.push('epicRollup');
      return { epics: [], closed: [], pending: [], reason: null };
    },
    // Stubbed so no test reaches a real `git worktree remove`.
    reapWorktreePhaseFn: async () => {
      trace?.push('worktreeReap');
      return { removed: true, skipped: false, reason: null };
    },
  };
}

let tmpDir;
beforeEach(() => {
  // A `.git` dir must exist for the lockfile's parent to be writable.
  tmpDir = makeTempDir('post-land-lock-');
  fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runPostLandTail — lock scope (Story #4622)', () => {
  it('acquires before the git mutations and releases after, with GitHub steps outside', async () => {
    const events = [];
    let released = false;
    const acquireLockWithWaitFn = async () => {
      events.push('acquire');
      return {
        acquired: true,
        release: () => {
          released = true;
          events.push('release');
        },
        ownerId: 'test',
      };
    };

    const tail = await runPostLandTail({
      storyId: 4622,
      storyBranch: 'story-4622',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams(events),
      acquireLockWithWaitFn,
    });

    assert.deepEqual(tail, {
      reviewRecord: true,
      worktreeReap: true,
      refCleanup: true,
      baseFastForward: true,
      reviewDispositions: true,
      tempPurge: true,
      leaseRelease: true,
      epicRollup: true,
      details: {
        reviewRecord: 'no-pr',
        worktreeReap: null,
        refCleanup: null,
        baseFastForward: null,
        reviewDispositions: null,
        tempPurge: null,
        leaseRelease: null,
        epicRollup: null,
      },
    });
    assert.ok(released, 'the lock is released');
    // The GitHub steps and the locked mutations then run
    // concurrently (this order is their start order); both mutations stay
    // inside the lock. The temp purge is outside the lock: it touches only the
    // temp tree, so it contends with nothing, and running it after every
    // other step means no step can still be reading what it deletes. The
    // lease release is last and also outside — it is a pure
    // GitHub write, and running it after every step means the claim outlives
    // everything that could still fail.
    assert.deepEqual(events, [
      'epicRollup',
      'acquire',
      'worktreeReap',
      'refCleanup',
      'baseFastForward',
      'release',
      'tempPurge',
      'leaseRelease',
    ]);
  });

  it('keys the lockfile on the main checkout .git dir', async () => {
    let seenLockPath = null;
    await runPostLandTail({
      storyId: 4622,
      storyBranch: 'story-4622',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams(),
      acquireLockWithWaitFn: async ({ lockPath }) => {
        seenLockPath = lockPath;
        return { acquired: true, release: () => {}, ownerId: 't' };
      },
    });
    assert.equal(
      seenLockPath,
      path.join(tmpDir, '.git', 'mandrel-post-land-tail.lock'),
    );
  });

  it('still runs both mutations when the lock is never acquired (not load-bearing)', async () => {
    const trace = [];
    const tail = await runPostLandTail({
      storyId: 4622,
      storyBranch: 'story-4622',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams(trace),
      acquireLockWithWaitFn: async () => ({
        acquired: false,
        reason: 'contended-after-wait',
      }),
    });
    assert.equal(tail.refCleanup, true, 'ref cleanup still ran');
    assert.equal(tail.baseFastForward, true, 'fast-forward still ran');
    assert.ok(
      trace.includes('refCleanup') && trace.includes('baseFastForward'),
    );
  });

  it('releases the lock even when a git mutation throws', async () => {
    let released = false;
    const seams = baseSeams();
    seams.gitSpawnFn = () => {
      throw new Error('git exploded');
    };
    const tail = await runPostLandTail({
      storyId: 4622,
      storyBranch: 'story-4622',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...seams,
      acquireLockWithWaitFn: async () => ({
        acquired: true,
        release: () => {
          released = true;
        },
        ownerId: 't',
      }),
    });
    // The step wrapper converts the throw to a degraded boolean (never
    // throws), and the `finally` still releases the lock.
    assert.equal(tail.refCleanup, false);
    assert.ok(released, 'the lock is released despite the throw');
  });
});

describe('runPostLandTail — real cross-process serialization (Story #4622)', () => {
  it('two concurrent tails never interleave their critical sections', async () => {
    // Real lock (default acquireLockWithWaitFn). The critical section spans
    // an `await step()` boundary between the ref-delete (enter) and the
    // fast-forward (leave), so without the lock two concurrent tails DO
    // interleave — verified separately to reach maxConcurrent 2. The lock
    // must pin it at 1.
    let inside = 0;
    let maxConcurrent = 0;
    const yieldTick = () => new Promise((r) => setImmediate(r));

    const seams = () => ({
      gitSpawnFn: (_cwd, ...args) => {
        if (args[0] === 'show-ref') return { status: 0 };
        if (args[0] === 'branch' && args[1] === '-D') {
          inside += 1;
          maxConcurrent = Math.max(maxConcurrent, inside);
          return { status: 0 };
        }
        return { status: 0 };
      },
      planFastForwardFn: () => ({ runnable: true, reason: null }),
      executeFastForwardFn: () => {
        inside -= 1;
        return { applied: true, behind: 1 };
      },
      // Same isolation contract: the real release would PATCH a
      // live ticket's assignees for these fixture ids.
      releaseStoryLeaseFn: async () => ({
        released: true,
        owner: 'tester',
        reason: 'released',
      }),
    });

    const run = (storyId) =>
      runPostLandTail({
        storyId,
        storyBranch: `story-${storyId}`,
        baseBranch: 'main',
        cwd: tmpDir,
        provider: {},
        ...seams(),
      });

    await Promise.all([
      run(1),
      yieldTick().then(() => run(2)),
      run(3),
      yieldTick().then(() => run(4)),
    ]);

    assert.equal(
      maxConcurrent,
      1,
      'the lock kept every critical section mutually exclusive',
    );
  });

  it('the Epic rollup and the local steps run concurrently; purge and lease release wait for both', async () => {
    const events = [];
    let inFlight = 0;
    let peak = 0;
    const slow = (name, value) => async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      events.push(name);
      return value;
    };
    await runPostLandTail({
      storyId: 5417,
      storyBranch: 'story-5417',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams(events),
      rollUpEpicForStoryFn: slow('epicRollup', { epics: [], closed: [] }),
      reapWorktreePhaseFn: slow('worktreeReap', { skipped: true }),
    });
    assert.equal(peak, 2, 'the rollup and the local steps overlapped');
    assert.equal(events.at(-1), 'leaseRelease', 'lease release runs last');
    assert.equal(events.at(-2), 'tempPurge', 'purge follows every reader');
  });

  it('Story #5417: a throwing concurrent step degrades only its own boolean', async () => {
    const tail = await runPostLandTail({
      storyId: 5417,
      storyBranch: 'story-5417',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams([]),
      rollUpEpicForStoryFn: async () => {
        throw new Error('boom');
      },
    });
    assert.equal(tail.epicRollup, false);
    assert.equal(tail.details.epicRollup, 'boom');
    for (const key of [
      'refCleanup',
      'baseFastForward',
      'tempPurge',
      'leaseRelease',
    ]) {
      assert.equal(tail[key], true, key);
    }
  });
});

describe('runPostLandTail — grouping labels (Story #6460)', () => {
  it('makes no request about the labels of a Story that still carries an old one', async () => {
    const requests = [];
    const ticket = {
      id: 6460,
      labels: ['type::story', 'agent::done', 'plan-run::0ldc0h0r'],
    };
    const provider = new Proxy(
      {},
      {
        get:
          (_target, method) =>
          async (...args) => {
            requests.push([String(method), ...args]);
            return method === 'getTicket' ? ticket : [];
          },
      },
    );
    await runPostLandTail({
      storyId: 6460,
      storyBranch: 'story-6460',
      baseBranch: 'main',
      cwd: tmpDir,
      provider,
      ...baseSeams([]),
      rollUpEpicForStoryFn: async () => ({ epics: [], closed: [] }),
    });
    assert.deepEqual(requests, []);
  });
});

describe('runPostLandTail — the board (Story #6465)', () => {
  it('neither writes nor reads the Story column: the done flip was the last write', async () => {
    const provider = {
      projectNumber: 1,
      owner: 'o',
      repo: 'r',
      getTicket: async () => ({ labels: ['agent::done'], assignees: [] }),
      graphql: async () => assert.fail('the land tail touched the board'),
    };
    const tail = await runPostLandTail({
      storyId: 6465,
      storyBranch: 'story-6465',
      baseBranch: 'main',
      cwd: tmpDir,
      provider,
      ...baseSeams([]),
    });
    assert.equal('statusResync' in tail, false);
    assert.equal('statusResync' in tail.details, false);
  });
});

/** A landing leaves the friction records alone, whatever the config says. */
describe('runPostLandTail — friction is left as it is', () => {
  const FRICTION = ['story-blocked', 'close-failed', 'merge-wait-exhausted'];

  it('writes no roll-up, posts no comment, and adds no record to the stream', async () => {
    const tempRoot = path.join(tmpDir, 'temp');
    const config = {
      project: { paths: { tempRoot } },
      delivery: { feedbackLoop: { retroProposals: true } },
    };
    // Each incident twice, on two Stories: enough to have been filed once.
    for (const storyId of [6457, 6458]) {
      for (const category of FRICTION) {
        await emitRuntimeFriction({ storyId, category, tool: 't', config });
      }
    }
    const files = () =>
      Object.fromEntries(
        fs
          .readdirSync(tempRoot, { recursive: true })
          .map((rel) => path.join(tempRoot, rel))
          .filter((file) => fs.statSync(file).isFile())
          .map((file) => [file, fs.readFileSync(file, 'utf8')]),
      );
    const before = files();
    assert.equal(Object.keys(before).length, 2);

    const posted = [];
    const tail = await runPostLandTail({
      storyId: 6457,
      storyBranch: 'story-6457',
      baseBranch: 'main',
      cwd: tmpDir,
      config,
      provider: { postComment: async (...args) => posted.push(args) },
      ...baseSeams(),
      recordStoryDispositionsFn: async () => ({ ok: true }),
    });

    assert.equal(Object.hasOwn(tail, 'followUps'), false);
    assert.deepEqual(files(), before);
    assert.deepEqual(posted, []);
  });
});

/**
 * Worktree lifetime is Story lifetime. The close pipeline no
 * longer reaps; the tail does, under the lock and BEFORE the local ref reap,
 * because `git branch -D` refuses a branch a live worktree still holds.
 */
describe('runPostLandTail — the worktree reap (Story #5533)', () => {
  /** A repo where the story branch is held while its worktree exists. */
  function heldBranchRepo({ dirty = false } = {}) {
    const wtPath = path.join(tmpDir, '.worktrees', 'story-5533');
    fs.mkdirSync(wtPath, { recursive: true });
    const removed = [];
    class FakeWorktreeManager {
      reap() {
        if (dirty) {
          return {
            removed: false,
            reason: 'uncommitted-changes',
            path: wtPath,
          };
        }
        fs.rmSync(wtPath, { recursive: true, force: true });
        removed.push(wtPath);
        return { removed: true, path: wtPath };
      }
    }
    const gitSpawnFn = (_cwd, ...args) => {
      if (args[0] === 'show-ref') return { status: 0 };
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          status: 0,
          stdout: fs.existsSync(wtPath)
            ? `worktree ${wtPath}\nHEAD abc\nbranch refs/heads/story-5533\n`
            : '',
        };
      }
      if (args[0] === 'branch' && args[1] === '-D') {
        return fs.existsSync(wtPath)
          ? {
              status: 1,
              stderr: `error: cannot delete branch 'story-5533' used by worktree at '${wtPath}'`,
            }
          : { status: 0 };
      }
      return { status: 0 };
    };
    return {
      wtPath,
      removed,
      seams: {
        gitSpawnFn,
        reapWorktreePhaseFn: (args) =>
          reapWorktreePhase({ ...args, WorktreeManager: FakeWorktreeManager }),
      },
    };
  }

  function runTail(seams) {
    return runPostLandTail({
      storyId: 5533,
      storyBranch: 'story-5533',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      config: { delivery: { worktreeIsolation: { root: '.worktrees' } } },
      ...baseSeams([]),
      ...seams,
    });
  }

  it('AC-2: a landed Story with a live worktree ends with both the worktree and the local branch gone', async () => {
    const repo = heldBranchRepo();
    const tail = await runTail(repo.seams);
    assert.equal(fs.existsSync(repo.wtPath), false, 'the worktree is gone');
    assert.deepEqual(repo.removed, [repo.wtPath]);
    assert.equal(tail.worktreeReap, true);
    assert.equal(tail.details.worktreeReap, null);
    assert.equal(
      tail.refCleanup,
      true,
      'the ref reap ran AFTER the worktree let go of the branch',
    );
    assert.equal(tail.details.refCleanup, null);
  });

  it('AC-1: reports a refused reap as its own degraded step — the land stands', async () => {
    const repo = heldBranchRepo({ dirty: true });
    const tail = await runTail(repo.seams);
    assert.equal(fs.existsSync(repo.wtPath), true, 'a dirty tree is kept');
    assert.equal(tail.worktreeReap, false);
    assert.equal(tail.details.worktreeReap, 'uncommitted-changes');
    assert.equal(tail.leaseRelease, true, 'later steps still ran');
  });

  it('a Story with no worktree left reports the reap ok, naming why', async () => {
    const tail = await runTail({
      gitSpawnFn: fakeGitSpawn(),
      reapWorktreePhaseFn: reapWorktreePhase,
    });
    assert.equal(tail.worktreeReap, true);
    assert.equal(tail.details.worktreeReap, 'no-worktree');
    assert.equal(tail.refCleanup, true);
  });

  it('honours reapOnSuccess:false — the operator keeps the tree, the step is ok', async () => {
    const repo = heldBranchRepo();
    const tail = await runPostLandTail({
      storyId: 5533,
      storyBranch: 'story-5533',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      config: {
        delivery: {
          worktreeIsolation: { root: '.worktrees', reapOnSuccess: false },
        },
      },
      ...baseSeams([]),
      ...repo.seams,
    });
    assert.equal(fs.existsSync(repo.wtPath), true);
    assert.equal(tail.worktreeReap, true);
    assert.equal(tail.details.worktreeReap, 'reap-disabled');
  });
});

/**
 * The ref reap also drops `origin/story-<id>`. GitHub's branch
 * auto-delete never touches a clone's tracking ref, so without this every
 * delivered Story left one behind until a `fetch --prune`.
 */
describe('runPostLandTail — the tracking-ref reap (Story #5620)', () => {
  /** gitSpawn recording each call; `localRef` and `updateRefStatus` steer it. */
  function recordingGitSpawn(calls, { localRef = true, updateRefStatus = 0 }) {
    return (_cwd, ...args) => {
      calls.push(args.join(' '));
      if (args[0] === 'show-ref') return { status: localRef ? 0 : 1 };
      if (args[0] === 'update-ref')
        return { status: updateRefStatus, stderr: 'ref locked' };
      return { status: 0 };
    };
  }

  const runTail = (gitSpawnFn) =>
    runPostLandTail({
      storyId: 5620,
      storyBranch: 'story-5620',
      baseBranch: 'main',
      cwd: tmpDir,
      provider: {},
      ...baseSeams(),
      gitSpawnFn,
    });

  it('deletes the tracking ref after the local branch', async () => {
    const calls = [];
    const tail = await runTail(recordingGitSpawn(calls, {}));
    assert.equal(tail.refCleanup, true);
    const del = calls.indexOf('branch -D story-5620');
    const track = calls.indexOf('update-ref -d refs/remotes/origin/story-5620');
    assert.ok(del >= 0 && track > del, calls.join(' | '));
  });

  it('still deletes the tracking ref when the local branch is already gone', async () => {
    const calls = [];
    const tail = await runTail(recordingGitSpawn(calls, { localRef: false }));
    assert.equal(tail.refCleanup, true);
    assert.ok(!calls.includes('branch -D story-5620'));
    assert.ok(calls.includes('update-ref -d refs/remotes/origin/story-5620'));
  });

  it('a failed tracking-ref delete degrades refCleanup, never the land', async () => {
    const tail = await runTail(recordingGitSpawn([], { updateRefStatus: 1 }));
    assert.equal(tail.refCleanup, false);
    assert.match(
      tail.details.refCleanup,
      /refs\/remotes\/origin\/story-5620 failed: ref locked/,
    );
    assert.equal(tail.baseFastForward, true);
  });
});
