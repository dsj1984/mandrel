/**
 * tests/scripts/single-story-init-seed-provision.test.js — Story #5685
 *
 * `single-story-init.js` left the coverage exclusion list, so its exported
 * guards and git-mutating seams are driven here directly: the Story
 * deliverability guard, the missing-dependency refusal, the idempotent
 * `story-<id>` seed, and provisioning in both single-tree and worktree mode —
 * against a throwaway real repository.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { WorktreeManager } from '../../.agents/scripts/lib/worktree-manager.js';
import {
  assertDeliverableStory,
  provisionWorktree,
  runSingleStoryInit,
  seedStoryBranch,
} from '../../.agents/scripts/single-story-init.js';
import { makeGitRepo } from '../fixtures/git-fixture.js';

const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: CLEAN_ENV,
  }).trim();
}

function recorder() {
  const calls = [];
  const fn = (phase, msg) => calls.push([phase, msg]);
  fn.calls = calls;
  return fn;
}

describe('assertDeliverableStory', () => {
  const story = (over = {}) => ({
    labels: ['type::story'],
    state: 'open',
    body: '## Goal\nship it',
    ...over,
  });

  it('accepts an open type::story with no Epic footer', () => {
    assert.doesNotThrow(() => assertDeliverableStory(story(), 1));
  });

  it('accepts a Story with a non-string body', () => {
    assert.doesNotThrow(() => assertDeliverableStory(story({ body: null }), 1));
  });

  it('refuses a ticket that is not a Story', () => {
    assert.throws(
      () => assertDeliverableStory(story({ labels: ['type::epic'] }), 9),
      /Issue #9 is not a Story \(labels: type::epic\)/,
    );
  });

  it('refuses a closed Story', () => {
    assert.throws(
      () => assertDeliverableStory(story({ state: 'closed' }), 9),
      /Story #9 is already closed/,
    );
  });

  it('refuses a Story still declaring an Epic/Parent footer', () => {
    assert.throws(
      () => assertDeliverableStory(story({ body: 'Parent: #12' }), 9),
      /still declares an Epic\/Parent footer/,
    );
  });
});

describe('runSingleStoryInit — dependency guard', () => {
  it('refuses with an install hint when node_modules is missing', async () => {
    const empty = makeTempDir('ssi-no-deps-');
    try {
      await assert.rejects(
        runSingleStoryInit({ storyId: 5685, cwd: empty }),
        /Project dependencies are not installed.*Run `npm install`/,
      );
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('seedStoryBranch / provisionWorktree — real repository', () => {
  let repo;

  beforeEach(() => {
    repo = makeGitRepo({ prefix: 'ssi-seed-' });
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('creates story-<id> from the base branch, then reuses it on re-run', () => {
    const progress = recorder();

    seedStoryBranch({
      cwd: repo,
      storyBranch: 'story-7',
      baseBranch: 'main',
      progress,
    });
    seedStoryBranch({
      cwd: repo,
      storyBranch: 'story-7',
      baseBranch: 'main',
      progress,
    });

    assert.equal(
      git(repo, 'rev-parse', 'story-7'),
      git(repo, 'rev-parse', 'main'),
    );
    assert.deepEqual(
      progress.calls.map(([, msg]) => msg),
      [
        'Creating story branch ref: story-7 from main',
        'Reusing existing local story branch: story-7',
      ],
    );
  });

  it('fails loudly when the base ref does not exist', () => {
    assert.throws(
      () =>
        seedStoryBranch({
          cwd: repo,
          storyBranch: 'story-8',
          baseBranch: 'no-such-base',
          progress: () => {},
        }),
      /Failed to create story branch story-8/,
    );
  });

  it('seeds from the remote base over a local base ahead of it', () => {
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const remoteTip = git(repo, 'rev-parse', 'HEAD');
    git(
      repo,
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=T',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'local only',
    );
    const progress = recorder();

    seedStoryBranch({
      cwd: repo,
      storyBranch: 'story-10',
      baseBranch: 'main',
      progress,
    });

    assert.equal(git(repo, 'rev-parse', 'story-10'), remoteTip);
    assert.deepEqual(
      progress.calls.map(([, msg]) => msg),
      ['Creating story branch ref: story-10 from origin/main'],
    );
    assert.throws(() => git(repo, 'rev-parse', '--abbrev-ref', 'story-10@{u}'));
  });

  it('checks the branch out in place when worktree isolation is off', async () => {
    git(repo, 'branch', 'story-9');

    const res = await provisionWorktree({
      runtime: { worktreeEnabled: false },
      cwd: repo,
      storyId: 9,
      storyBranch: 'story-9',
      config: {},
      progress: () => {},
    });

    assert.deepEqual(res, {
      workCwd: repo,
      worktreeCreated: false,
      installStatus: { status: 'skipped', reason: 'single-tree-mode' },
    });
    assert.equal(git(repo, 'branch', '--show-current'), 'story-9');
  });

  describe('worktree isolation on', () => {
    const installStatus = { status: 'installed', strategy: 'clone' };

    afterEach(() => mock.restoreAll());

    async function provisionWith(created) {
      const wtPath = path.join(repo, '.worktrees', 'story-11');
      const ensure = mock.method(WorktreeManager.prototype, 'ensure', () => ({
        path: wtPath,
        created,
        installStatus,
      }));
      const progress = recorder();
      const res = await provisionWorktree({
        runtime: { worktreeEnabled: true },
        cwd: repo,
        storyId: 11,
        storyBranch: 'story-11',
        config: {},
        progress,
      });
      return { wtPath, ensure, progress, res };
    }

    it('works in the created worktree, not the checkout', async () => {
      const { wtPath, ensure, progress, res } = await provisionWith(true);

      assert.deepEqual(ensure.mock.calls[0].arguments, [11, 'story-11']);
      assert.deepEqual(res, {
        workCwd: wtPath,
        worktreeCreated: true,
        installStatus,
      });
      assert.deepEqual(progress.calls, [
        ['WORKTREE', `✨ Created worktree: ${wtPath}`],
      ]);
      assert.equal(git(repo, 'branch', '--show-current'), 'main');
    });

    it('works in a reused worktree and reports the reuse', async () => {
      const { wtPath, progress, res } = await provisionWith(false);

      assert.deepEqual(res, {
        workCwd: wtPath,
        worktreeCreated: false,
        installStatus,
      });
      assert.deepEqual(progress.calls, [
        ['WORKTREE', `♻️  Reusing worktree: ${wtPath}`],
      ]);
    });
  });
});
