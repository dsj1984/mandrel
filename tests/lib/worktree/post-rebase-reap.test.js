/**
 * **Post-rebase, branch ref still ancestor.** A Story branch is rebased
 * onto an Epic branch and merged with `--no-ff`. The branch ref still
 * points at a commit reachable from the Epic, but the *content* of that
 * commit differs from the original tip. Asserts `safe: true` with reason
 * `head-reachable-from-epic`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { WorktreeManager } from '../../../.agents/scripts/lib/worktree-manager.js';
import { seedGitIdentity } from '../../fixtures/git-fixture.js';

const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

// Strip GIT_* env vars so the tmp-repo cwd wins over a parent git invocation.
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

function mkTmpRepo() {
  const tmp = fs.realpathSync(makeTempDir('wt-rebase-'));
  const run = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: CLEAN_ENV,
    });
  run(tmp, 'init', '-b', 'main');
  seedGitIdentity(tmp);
  fs.writeFileSync(path.join(tmp, 'README.md'), '# test\n');
  run(tmp, 'add', '.');
  run(tmp, 'commit', '-m', 'init');
  return { tmp, run };
}

test('post-rebase scenario: HEAD reachable from epic after rebase + merge → safe', {
  timeout: 10_000,
}, async () => {
  const { tmp, run } = mkTmpRepo();
  const storyId = 1072;
  try {
    run(tmp, 'branch', `epic/${storyId}`, 'main');
    run(tmp, 'checkout', `epic/${storyId}`);
    fs.writeFileSync(path.join(tmp, 'epic-base.txt'), 'epic base\n');
    run(tmp, 'add', '.');
    run(tmp, 'commit', '-m', 'epic: add base');

    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      platform: process.platform,
    });
    const ensured = await wm.ensure(storyId, `story-${storyId}`);
    assert.equal(ensured.created, true);

    fs.writeFileSync(path.join(ensured.path, 'story.txt'), 'story v1\n');
    run(ensured.path, 'add', '.');
    run(ensured.path, 'commit', '-m', 'story: add feature');

    // Epic moves forward independently — sets up a non-trivial rebase.
    run(tmp, 'checkout', `epic/${storyId}`);
    fs.writeFileSync(path.join(tmp, 'epic-after.txt'), 'epic after\n');
    run(tmp, 'add', '.');
    run(tmp, 'commit', '-m', 'epic: advance');

    // Rebase the story branch onto the new epic tip — story HEAD now
    // points at a brand-new SHA whose tree includes both the epic
    // advance and the story content.
    run(ensured.path, 'rebase', `epic/${storyId}`);

    run(
      tmp,
      'merge',
      '--no-ff',
      `story-${storyId}`,
      '-m',
      `feat: post-rebase merge (resolves #${storyId})`,
    );

    const safety = await wm.isSafeToRemove(ensured.path, {
      epicRef: `epic/${storyId}`,
    });
    assert.equal(
      safety.safe,
      true,
      `expected safe; got reason=${safety.reason}`,
    );
    assert.equal(safety.reason, 'head-reachable-from-epic');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
