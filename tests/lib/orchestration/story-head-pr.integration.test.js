// Close's PR phase against real git: a bare origin, a squash merge, and a
// `story-<id>` branch reused for a second delivery.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ensurePullRequestWith } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/pull-request.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { seedGitIdentity } from '../../fixtures/git-fixture.js';

const BRANCH = 'story-1';
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

describe('ensurePullRequestWith on a reused Story branch (real git)', () => {
  let root;
  let repo;
  let mergedHead;

  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: 'pipe',
      env: CLEAN_ENV,
    }).trim();

  function commit(file) {
    fs.writeFileSync(path.join(repo, file), `${file}\n`);
    git('add', '.');
    git('commit', '-m', `add ${file}`);
  }

  beforeEach(() => {
    root = fs.realpathSync.native(makeTempDir('story-head-pr-'));
    repo = path.join(root, 'work');
    fs.mkdirSync(repo);
    git('init', '-b', 'main');
    seedGitIdentity(repo);
    git('init', '--bare', path.join(root, 'origin.git'));
    git('remote', 'add', 'origin', path.join(root, 'origin.git'));
    commit('base.txt');
    git('push', 'origin', 'main');
    // First delivery, squash-merged below.
    git('checkout', '-b', BRANCH);
    commit('first.txt');
    mergedHead = git('rev-parse', 'HEAD');
    git('push', 'origin', BRANCH, `HEAD:refs/pull/7/head`);
    git('checkout', 'main');
    git('merge', '--squash', BRANCH);
    git('commit', '-m', 'first delivery');
    git('push', 'origin', 'main');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function ensure() {
    const created = [];
    const gh = {
      pr: {
        list: async () => [
          {
            url: 'https://github.com/o/r/pull/7',
            state: 'MERGED',
            mergedAt: 'x',
            headRefOid: mergedHead,
          },
        ],
        create: async (args) => {
          created.push(args);
          return { stdout: 'https://github.com/o/r/pull/8\n' };
        },
      },
    };
    return ensurePullRequestWith({
      cwd: repo,
      storyId: 1,
      storyTitle: 'feat: second delivery',
      storyBranch: BRANCH,
      baseBranch: 'main',
      gh,
    }).then((outcome) => ({ ...outcome, creates: created.length }));
  }

  it('opens a new PR when the branch was re-seeded with new commits', async () => {
    git('checkout', '-B', BRANCH, 'main');
    commit('second.txt');
    git('push', '--force', 'origin', BRANCH);
    assert.deepEqual(await ensure(), {
      url: 'https://github.com/o/r/pull/8',
      alreadyMerged: false,
      created: true,
      creates: 1,
    });
  });

  it('reports the merge when the tip is the merged head', async () => {
    const outcome = await ensure();
    assert.equal(outcome.alreadyMerged, true);
    assert.equal(outcome.creates, 0);
  });

  it('reports the merge when GitHub moved the PR head past the local tip', async () => {
    // `gh pr update-branch`: a head only origin has.
    const local = git('rev-parse', BRANCH);
    git('checkout', '--detach', BRANCH);
    git('commit', '--allow-empty', '-m', 'update branch');
    mergedHead = git('rev-parse', 'HEAD');
    git('push', '--force', 'origin', 'HEAD:refs/pull/7/head');
    git('push', 'origin', '--delete', BRANCH);
    git('checkout', 'main');
    assert.equal(git('rev-parse', BRANCH), local);
    const outcome = await ensure();
    assert.equal(outcome.alreadyMerged, true);
    assert.equal(outcome.creates, 0);
  });

  it('refuses a tip that adds only a base sync, naming --pr', async () => {
    git('checkout', BRANCH);
    git('merge', '--no-edit', '--no-ff', 'main');
    git('push', 'origin', BRANCH);
    await assert.rejects(ensure(), (err) => {
      assert.match(err.message, /would change nothing/);
      assert.match(err.message, /confirm-merge\.js --story 1 --pr 7/);
      return true;
    });
  });

  it('fails without opening or landing anything when origin is unreachable', async () => {
    git('remote', 'set-url', 'origin', path.join(root, 'gone.git'));
    await assert.rejects(ensure(), /could not read the tip of origin/);
  });
});
