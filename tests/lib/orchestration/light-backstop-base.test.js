// The light diff backstop measures against origin/<project.baseBranch>, the
// base the handoff merges into the Story branch, so commits that landed on the
// base since init are never counted as the Story's own lines.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';

import { resolveBackstopOutcome } from '../../../.agents/scripts/lib/orchestration/light-backstop.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const GIT_FLAGS = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.invalid',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.hooksPath=/dev/null',
];

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function commitLines(cwd, file, count) {
  const body = Array.from({ length: count }, (_, i) => `line ${i}`).join('\n');
  writeFileSync(path.join(cwd, file), `${body}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `add ${file}`);
}

/**
 * A clone whose `story-1` adds 5 lines and has merged an `origin/<base>` that
 * moved by 200 lines after the branch was cut, while the clone's local base
 * branch still trails at the cut point.
 *
 * @returns {string} the clone's path
 */
function storyBranchAfterBaseMoved(base) {
  const root = makeTempDir('light-backstop-base-');
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const peer = path.join(root, 'peer');
  git(root, 'init', '-q', '--bare', '-b', base, origin);
  git(root, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', base);
  commitLines(work, 'seed.txt', 1);
  git(work, 'push', '-q', 'origin', base);

  git(work, 'checkout', '-q', '-b', 'story-1');
  commitLines(work, 'story.js', 5);

  git(root, 'clone', '-q', '-b', base, origin, peer);
  commitLines(peer, 'landed.js', 200);
  git(peer, 'push', '-q', 'origin', base);

  git(work, 'fetch', '-q', 'origin');
  git(work, 'merge', '-q', '--no-edit', `origin/${base}`);
  return work;
}

async function measure(cwd, seams) {
  const { result } = await resolveBackstopOutcome({
    storyId: 1,
    cwd,
    injectedRules: { sensitivePaths: {} },
    emitFn: async () => true,
    preserveFn: () => null,
    ...seams,
  });
  return result;
}

describe('the backstop measures against the remote base', () => {
  test('a Story branch that merged a moved origin/main counts only its own lines', async () => {
    const cwd = storyBranchAfterBaseMoved('main');
    const result = await measure(cwd, { baseBranch: 'main' });
    assert.equal(result.blocked, false, result.reasons.join(' '));
    assert.equal(result.fileCount, 1);
    assert.equal(result.magnitude.implAdded, 5);

    // The stale local base would have charged the landed lines to the Story.
    const stale = await measure(cwd, { baseRef: 'main' });
    assert.equal(stale.magnitude.implAdded, 205);
  });

  test('a repository whose base branch is not main is measured against that branch', async () => {
    const cwd = storyBranchAfterBaseMoved('trunk');
    const result = await measure(cwd, { baseBranch: 'trunk' });
    assert.equal(result.blocked, false, result.reasons.join(' '));
    assert.equal(result.magnitude.implAdded, 5);
  });

  test('falls back to the local base branch when the remote-tracking ref is absent', async () => {
    const cwd = makeTempDir('light-backstop-local-');
    git(cwd, 'init', '-q', '-b', 'trunk');
    commitLines(cwd, 'seed.txt', 1);
    git(cwd, 'checkout', '-q', '-b', 'story-1');
    commitLines(cwd, 'story.js', 7);
    const result = await measure(cwd, { baseBranch: 'trunk' });
    assert.equal(result.blocked, false, result.reasons.join(' '));
    assert.equal(result.magnitude.implAdded, 7);
  });
});

describe('a refused scope is preserved in the real repository', () => {
  test('the refused branch reaches origin, and a failed push keeps the refusal', async () => {
    const cwd = storyBranchAfterBaseMoved('main');
    commitLines(cwd, 'big.js', 1200);
    const head = git(cwd, 'rev-parse', 'HEAD').trim();
    const refuse = () =>
      resolveBackstopOutcome({
        storyId: 1,
        cwd,
        injectedRules: { sensitivePaths: {} },
        emitFn: async () => true,
      });
    const refused = await refuse();
    assert.equal(refused.nextCommand, '/mandrel-plan 1');
    assert.equal(refused.preservation.preserved, true);
    const remote = git(cwd, 'ls-remote', 'origin', 'refs/heads/story-1');
    assert.equal(remote.split('\t')[0], head);

    git(cwd, 'remote', 'set-url', 'origin', path.join(cwd, 'gone.git'));
    const unpushed = await refuse();
    assert.equal(unpushed.nextCommand, '/mandrel-plan 1');
    assert.equal(unpushed.preservation.preserved, false);
    assert.match(unpushed.preservation.detail, /LOCAL ONLY/);
  });
});
