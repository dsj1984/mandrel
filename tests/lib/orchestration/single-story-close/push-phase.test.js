// tests/lib/orchestration/single-story-close/push-phase.test.js
//
// The close-time push must remain subject to `pre-push`. The bypass this
// pins against was invisible for as long as it existed: hooks never fired in
// a linked worktree, so removing `--no-verify` would have changed nothing
// observable. Now that they do fire, the flag is the one thing that would put
// the delivery push back outside the gate — so it is asserted, not assumed.
//
// Issue #4990 adds the other half: running the gate is worthless if it reads
// the wrong tree. `core.hooksPath` is relative, so the invocation directory
// decides which tree `pre-push` measures — these tests pin that directory.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pushStoryBranch } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/push.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { makeGitRepo, runGit } from '../../../fixtures/git-fixture.js';

function capture() {
  const calls = [];
  return {
    calls,
    gitSyncWithEnv: (env, cwd, ...args) => {
      calls.push({ env, cwd, args });
      return '';
    },
  };
}

const SHA = 'a'.repeat(40);

/** A gitSpawn world answering `rev-parse` (local) and `ls-remote` (origin). */
function gitWorld({ local = SHA, remote = SHA, lsRemoteFails = false } = {}) {
  const probes = [];
  const gitSpawn = (cwd, ...args) => {
    probes.push({ cwd, args });
    if (args[0] === 'rev-parse') {
      return local
        ? { status: 0, stdout: `${local}\n`, stderr: '' }
        : { status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (lsRemoteFails) {
      return { status: 128, stdout: '', stderr: 'Could not read from remote' };
    }
    const stdout = remote ? `${remote}\trefs/heads/story-5967\n` : '';
    return { status: 0, stdout, stderr: '' };
  };
  return { probes, gitSpawn };
}

test('pushStoryBranch pushes with -u and sets the upstream', () => {
  const { calls, gitSyncWithEnv } = capture();
  pushStoryBranch({
    cwd: '/repo',
    storyBranch: 'story-4943',
    gitSyncWithEnv,
    gitSpawn: gitWorld({ remote: null }).gitSpawn,
    progress: () => {},
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['push', '-u', 'origin', 'story-4943']);
  assert.equal(calls[0].cwd, '/repo');
});

test('pushStoryBranch carries no hook-bypass flag', () => {
  const { calls, gitSyncWithEnv } = capture();
  pushStoryBranch({
    cwd: '/repo',
    storyBranch: 'story-4943',
    gitSyncWithEnv,
    gitSpawn: gitWorld({ remote: null }).gitSpawn,
    progress: () => {},
  });
  const bypass = calls[0].args.filter((a) =>
    ['--no-verify', '--no-gpg-sign'].includes(a),
  );
  assert.deepEqual(
    bypass,
    [],
    `the delivery push must stay subject to pre-push, got: ${calls[0].args.join(' ')}`,
  );
});

test('pushStoryBranch pushes from the Story worktree when one is supplied', () => {
  const { calls, gitSyncWithEnv } = capture();
  pushStoryBranch({
    cwd: '/repo',
    worktreePath: '/repo/.worktrees/story-4990',
    storyBranch: 'story-4990',
    gitSyncWithEnv,
    gitSpawn: gitWorld({ remote: null }).gitSpawn,
    progress: () => {},
  });
  assert.equal(
    calls[0].cwd,
    '/repo/.worktrees/story-4990',
    'pre-push must resolve inside the tree being pushed, not the main checkout',
  );
});

test('pushStoryBranch falls back to the main checkout when there is no worktree', () => {
  for (const worktreePath of [null, undefined]) {
    const { calls, gitSyncWithEnv } = capture();
    pushStoryBranch({
      cwd: '/repo',
      worktreePath,
      storyBranch: 'story-4990',
      gitSyncWithEnv,
      gitSpawn: gitWorld({ remote: null }).gitSpawn,
      progress: () => {},
    });
    assert.equal(
      calls[0].cwd,
      '/repo',
      `single-tree mode pushes from the main checkout (worktreePath=${worktreePath})`,
    );
  }
});

test('pushStoryBranch surfaces a push failure as a throw', () => {
  assert.throws(
    () =>
      pushStoryBranch({
        cwd: '/repo',
        storyBranch: 'story-4943',
        gitSyncWithEnv: () => {
          throw new Error('remote rejected');
        },
        gitSpawn: gitWorld({ remote: null }).gitSpawn,
        progress: () => {},
      }),
    /git push failed for story-4943.*remote rejected/s,
  );
});

function pushWith(world, extra = {}) {
  const { calls, gitSyncWithEnv } = capture();
  const logs = [];
  const result = pushStoryBranch({
    cwd: '/repo',
    worktreePath: '/repo/.worktrees/story-5967',
    storyBranch: 'story-5967',
    gitSyncWithEnv,
    gitSpawn: world.gitSpawn,
    progress: (tag, msg) => logs.push(`${tag} ${msg}`),
    ...extra,
  });
  return { calls, logs, result };
}

test('pushStoryBranch skips the push when origin already holds the local tip', () => {
  const world = gitWorld();
  const { calls, logs, result } = pushWith(world);
  assert.deepEqual(result, { outcome: 'skipped-already-at-head' });
  assert.equal(calls.length, 0, 'no git push — pre-push must not re-run');
  assert.ok(
    logs.some((l) => /already at HEAD — push skipped/.test(l)),
    logs.join('\n'),
  );
  assert.deepEqual(world.probes[0].args, [
    'rev-parse',
    'refs/heads/story-5967',
  ]);
  assert.ok(
    world.probes.every((p) => p.cwd === '/repo/.worktrees/story-5967'),
    'both reads run from the directory the push would run from',
  );
});

test('pushStoryBranch pushes when origin is behind or has no such branch', () => {
  for (const remote of ['b'.repeat(40), null]) {
    const { calls, result } = pushWith(gitWorld({ remote }));
    assert.deepEqual(result, { outcome: 'pushed' });
    assert.deepEqual(calls[0].args, ['push', '-u', 'origin', 'story-5967']);
    assert.equal(calls[0].cwd, '/repo/.worktrees/story-5967');
  }
});

test('pushStoryBranch always pushes under --skip-validation, even at the tip', () => {
  const world = gitWorld();
  const { calls, result } = pushWith(world, { skipValidation: true });
  assert.deepEqual(result, { outcome: 'pushed' });
  assert.equal(calls.length, 1);
  assert.equal(world.probes.length, 0, 'no probe when pre-push is the gate');
});

test('pushStoryBranch pushes when ls-remote fails or the local tip is unreadable', () => {
  for (const world of [
    gitWorld({ lsRemoteFails: true }),
    gitWorld({ local: null }),
    {
      gitSpawn: () => {
        throw new Error('spawn exploded');
      },
    },
  ]) {
    const { calls, result } = pushWith(world);
    assert.deepEqual(result, { outcome: 'pushed' });
    assert.deepEqual(calls[0].args, ['push', '-u', 'origin', 'story-5967']);
  }
});

const MARKER = 'MANDREL_HANDOFF_STEP';

test('pushStoryBranch marks only a push of a settled tree, never one under --skip-validation', () => {
  const behind = () => gitWorld({ remote: null });
  const markerOf = (extra) => pushWith(behind(), extra).calls[0].env[MARKER];
  assert.equal(markerOf({ treeSettled: true }), 'push');
  assert.equal(markerOf({}), undefined);
  assert.equal(
    markerOf({ treeSettled: true, skipValidation: true }),
    undefined,
  );
});

/** A repository whose real `pre-push` hook records the marker it was given. */
function repoWithRecordingHook() {
  const dir = makeGitRepo({ prefix: 'push-marker-' });
  const origin = makeTempDir('push-marker-origin-');
  runGit(origin, 'init', '-q', '--bare');
  runGit(dir, 'remote', 'add', 'origin', origin);
  runGit(dir, 'checkout', '-q', '-b', 'story-6476');
  const seen = path.join(dir, '.git', 'marker-seen');
  const hooks = path.join(dir, '.git', 'recording-hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(
    path.join(hooks, 'pre-push'),
    `#!/bin/sh\ncat > /dev/null\necho "[\${${MARKER}:-}]" >> .git/marker-seen\n`,
    { mode: 0o755 },
  );
  runGit(dir, 'config', 'core.hooksPath', '.git/recording-hooks');
  const commit = () =>
    runGit(
      dir,
      ...['-c', 'user.name=t', '-c', 'user.email=t@t'],
      ...['commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'x'],
    );
  const push = (extra) =>
    pushStoryBranch({
      cwd: dir,
      storyBranch: 'story-6476',
      progress: () => {},
      ...extra,
    });
  const read = () => fs.readFileSync(seen, 'utf8').trim().split('\n');
  return { commit, push, read };
}

test('the marker reaches a real pre-push hook, and an inherited one does not leak', (t) => {
  const inherited = process.env[MARKER];
  process.env[MARKER] = 'push';
  t.after(() => {
    if (inherited === undefined) delete process.env[MARKER];
    else process.env[MARKER] = inherited;
  });
  const repo = repoWithRecordingHook();
  repo.push({ treeSettled: true });
  repo.commit();
  repo.push({});
  repo.commit();
  repo.push({ treeSettled: true, skipValidation: true });
  assert.deepEqual(repo.read(), ['[push]', '[]', '[]']);
});
