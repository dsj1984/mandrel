import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rm as fsPromisesRm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import * as realGit from '../../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { forceDrainPendingCleanup } from '../../../.agents/scripts/lib/worktree/lifecycle/force-drain.js';
import {
  drainPendingCleanup,
  MAX_SWEEP_ATTEMPTS,
  manifestPath,
  readManifest,
  recordPendingCleanup,
  removePendingCleanup,
} from '../../../.agents/scripts/lib/worktree/lifecycle/pending-cleanup.js';
import { makeGitRepo, runGit } from '../../fixtures/git-fixture.js';

function quietLogger() {
  const sink = { info: [], warn: [], error: [] };
  return {
    sink,
    logger: {
      info: (m) => sink.info.push(m),
      warn: (m) => sink.warn.push(m),
      error: (m) => sink.error.push(m),
    },
  };
}

function tmpWorktreeRoot() {
  const tmp = makeTempDir('pc-');
  const wtRoot = path.join(tmp, '.worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  return { tmp, wtRoot };
}

test('recordPendingCleanup: writes a fresh manifest entry', () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const entry = recordPendingCleanup(wtRoot, {
      storyId: 42,
      branch: 'story-42',
      path: path.join(wtRoot, 'story-42'),
    });
    assert.equal(entry.storyId, 42);
    assert.equal(entry.attempts, 0);
    assert.ok(entry.firstFailedAt);
    assert.equal(entry.firstFailedAt, entry.lastFailedAt);

    const onDisk = readManifest(wtRoot);
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].storyId, 42);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('recordPendingCleanup: increments attempts and updates lastFailedAt on repeat', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const first = recordPendingCleanup(wtRoot, {
      storyId: 7,
      branch: 'story-7',
      path: path.join(wtRoot, 'story-7'),
    });
    assert.equal(first.attempts, 0);
    // Force a distinct timestamp.
    await new Promise((r) => setTimeout(r, 10));
    const second = recordPendingCleanup(wtRoot, {
      storyId: 7,
      branch: 'story-7',
      path: path.join(wtRoot, 'story-7'),
    });
    assert.equal(second.attempts, 1);
    assert.equal(second.firstFailedAt, first.firstFailedAt);
    assert.notEqual(second.lastFailedAt, first.lastFailedAt);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('removePendingCleanup: drops entry and deletes manifest when empty', () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    recordPendingCleanup(wtRoot, {
      storyId: 1,
      branch: 'story-1',
      path: path.join(wtRoot, 'story-1'),
    });
    removePendingCleanup(wtRoot, 1);
    assert.equal(fs.existsSync(manifestPath(wtRoot)), false);
    assert.deepEqual(readManifest(wtRoot), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: empty manifest returns empty result without calling git', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const calls = [];
    const git = {
      gitSpawn: (_cwd, ...args) => {
        calls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: async () => {
        throw new Error('should not be called');
      },
      logger: quietLogger().logger,
    });
    assert.deepEqual(res, {
      drained: [],
      drainedDetails: [],
      persistent: [],
      persistentDetails: [],
      stillPending: [],
      stillPendingDetails: [],
      kept: [],
    });
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: removes entry when Stage 1 retry now succeeds', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-100');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 100,
      branch: 'story-100',
      path: wtPath,
    });

    const calls = [];
    const git = {
      gitSpawn: (_cwd, ...args) => {
        calls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: fsPromisesRm,
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, [100]);
    assert.deepEqual(res.drainedDetails, [
      {
        storyId: 100,
        path: wtPath,
        branch: 'story-100',
        localBranchDeleted: true,
      },
    ]);
    assert.deepEqual(res.persistent, []);
    assert.deepEqual(res.stillPending, []);
    assert.equal(fs.existsSync(manifestPath(wtRoot)), false);
    assert.ok(
      calls.some(
        (a) =>
          a[0] === 'worktree' &&
          a[1] === 'remove' &&
          !a.includes('--force') &&
          a.some(
            (x) =>
              typeof x === 'string' &&
              x.replace(/\\/g, '/').includes('story-100'),
          ),
      ),
      'expect plain git worktree remove before optional --force',
    );
    assert.ok(
      calls.some((a) => a[0] === 'worktree' && a[1] === 'prune'),
      'sweep must run worktree prune after removal',
    );
    assert.ok(
      calls.some(
        (a) => a[0] === 'branch' && a[1] === '-D' && a[2] === 'story-100',
      ),
      'sweep must run branch -D',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: drains an older row that asks for a push, leaving the remote branch', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-43');
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(
      manifestPath(wtRoot),
      JSON.stringify([
        {
          storyId: 43,
          branch: 'story-43',
          path: wtPath,
          push: true,
          firstFailedAt: '2026-01-01T00:00:00.000Z',
          lastFailedAt: '2026-01-01T00:00:00.000Z',
          attempts: 2,
        },
      ]),
    );
    const calls = [];
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git: {
        gitSpawn: (_cwd, ...args) => {
          calls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
      fsRm: fsPromisesRm,
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, [43]);
    assert.equal(fs.existsSync(wtPath), false);
    assert.equal(fs.existsSync(manifestPath(wtRoot)), false);
    assert.equal(
      calls.some((a) => a[0] === 'push'),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: a row without a branch or a tree drains without a branch delete', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    recordPendingCleanup(wtRoot, {
      storyId: 46,
      branch: null,
      path: path.join(wtRoot, 'story-46'),
    });
    const calls = [];
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git: {
        gitSpawn: (_cwd, ...args) => {
          calls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, [46]);
    assert.equal(res.drainedDetails[0].localBranchDeleted, null);
    assert.deepEqual(calls, [
      ['worktree', 'list', '--porcelain'],
      ['worktree', 'prune'],
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: onlyStoryId leaves every other row and its tree', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const paths = [44, 45].map((id) => path.join(wtRoot, `story-${id}`));
    for (const [i, wtPath] of paths.entries()) {
      fs.mkdirSync(wtPath, { recursive: true });
      recordPendingCleanup(wtRoot, {
        storyId: 44 + i,
        branch: `story-${44 + i}`,
        path: wtPath,
      });
    }
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      onlyStoryId: 44,
      git: { gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }) },
      fsRm: fsPromisesRm,
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, [44]);
    assert.deepEqual(
      paths.map((p) => fs.existsSync(p)),
      [false, true],
    );
    assert.deepEqual(
      readManifest(wtRoot).map((e) => [e.storyId, e.attempts]),
      [[45, 0]],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: never-clearing lock promotes to persistent after MAX_SWEEP_ATTEMPTS', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-77');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 77,
      branch: 'story-77',
      path: wtPath,
    });
    // Simulate two prior sweep failures.
    const manifest = readManifest(wtRoot);
    manifest[0].attempts = MAX_SWEEP_ATTEMPTS - 1;
    fs.writeFileSync(
      manifestPath(wtRoot),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    const { logger, sink } = quietLogger();
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git: {
        gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }),
      },
      fsRm: async () => {
        const err = new Error('EBUSY: still locked');
        err.code = 'EBUSY';
        throw err;
      },
      logger,
    });
    assert.deepEqual(res.drained, []);
    assert.deepEqual(res.persistent, [77]);
    assert.equal(res.persistentDetails.length, 1);
    assert.equal(res.persistentDetails[0].storyId, 77);
    assert.deepEqual(res.stillPending, []);
    assert.ok(
      sink.error.some((m) => m.includes('persistent-lock')),
      'expected OPERATOR ACTION REQUIRED: persistent-lock log line',
    );
    // Entry must stay in the manifest so the signal persists next sweep.
    const post = readManifest(wtRoot);
    assert.equal(post.length, 1);
    assert.equal(post[0].attempts, MAX_SWEEP_ATTEMPTS);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: falls back to git worktree remove --force when plain remove fails', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-30');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 30,
      branch: 'story-30',
      path: wtPath,
    });
    let firstRemoveSeen = false;
    const calls = [];
    const git = {
      gitSpawn: (_cwd, ...args) => {
        calls.push(args);
        if (
          args[0] === 'worktree' &&
          args[1] === 'remove' &&
          !args.includes('--force')
        ) {
          if (!firstRemoveSeen) {
            firstRemoveSeen = true;
            // Simulate: command "fails" but the fsRm picks up the leftover.
            return {
              status: 1,
              stdout: '',
              stderr: 'cannot remove worktree (locked)',
            };
          }
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: fsPromisesRm,
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, [30]);
    assert.ok(
      calls.some((a) => a[0] === 'worktree' && a.includes('--force')),
      'expected fallback to git worktree remove --force',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: records error when path persists after worktree-remove + fs.rm', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-31');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 31,
      branch: 'story-31',
      path: wtPath,
    });
    const git = {
      // Both `remove` and `remove --force` return non-zero so we attempt fs.rm.
      gitSpawn: (_cwd, ...args) => {
        if (args[0] === 'worktree' && args[1] === 'remove') {
          return { status: 1, stdout: '', stderr: 'locked' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    // fsRm "succeeds" but the directory is still on disk → triggers the
    // path-still-exists branch.
    const fakeFsRm = async () => {
      /* no-op: directory stays on disk */
    };
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: fakeFsRm,
      logger: quietLogger().logger,
    });
    assert.deepEqual(res.drained, []);
    assert.equal(res.stillPending.length + res.persistent.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: logs and records false when branch -D returns a non-not-found error', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-42');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 42,
      branch: 'story-42',
      path: wtPath,
    });
    const { logger, sink } = quietLogger();
    const git = {
      gitSpawn: (_cwd, ...args) => {
        if (args[0] === 'branch' && args[1] === '-D') {
          return {
            status: 128,
            stdout: '',
            stderr: 'fatal: weird branch boom',
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: fsPromisesRm,
      logger,
    });
    assert.deepEqual(res.drained, [42]);
    assert.equal(res.drainedDetails[0].localBranchDeleted, false);
    assert.ok(
      sink.warn.some((m) => m.includes('branch -D story-42 failed')),
      'expected sweep warn for non-idempotent branch delete failure',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: increments attempts and keeps entry when below max', async () => {
  const { tmp, wtRoot } = tmpWorktreeRoot();
  try {
    const wtPath = path.join(wtRoot, 'story-55');
    fs.mkdirSync(wtPath, { recursive: true });
    recordPendingCleanup(wtRoot, {
      storyId: 55,
      branch: 'story-55',
      path: wtPath,
    });
    const { logger, sink } = quietLogger();
    const res = await drainPendingCleanup({
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git: {
        gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }),
      },
      fsRm: async () => {
        throw new Error('EBUSY');
      },
      logger,
    });
    assert.deepEqual(res.drained, []);
    assert.deepEqual(res.persistent, []);
    assert.deepEqual(res.stillPending, [55]);
    assert.equal(res.stillPendingDetails.length, 1);
    assert.equal(res.stillPendingDetails[0].storyId, 55);
    assert.ok(
      !sink.error.some((m) => m.includes('persistent-lock')),
      'must not escalate below MAX_SWEEP_ATTEMPTS',
    );
    const post = readManifest(wtRoot);
    assert.equal(post[0].attempts, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** A real repository whose earlier removal of `story-60` failed once. */
function repoWithPendingRow() {
  const repo = fs.realpathSync.native(makeGitRepo({ prefix: 'pc-lock-' }));
  const wtRoot = path.join(repo, '.worktrees');
  const wtPath = path.join(wtRoot, 'story-60');
  runGit(repo, 'worktree', 'add', '-q', '-b', 'story-60', wtPath);
  const loose = path.join(wtPath, 'notes.txt');
  fs.writeFileSync(loose, 'only here');
  recordPendingCleanup(wtRoot, {
    storyId: 60,
    branch: 'story-60',
    path: wtPath,
  });
  const { logger, sink } = quietLogger();
  const args = { repoRoot: repo, worktreeRoot: wtRoot, logger };
  return { repo, wtRoot, wtPath, loose, sink, args };
}

test('drainPendingCleanup: keeps a worktree locked since its row was written, until it is unlocked', async () => {
  const { repo, wtRoot, wtPath, loose, sink, args } = repoWithPendingRow();
  try {
    runGit(repo, 'worktree', 'lock', '--reason', 'für Dana', wtPath);
    const before = readManifest(wtRoot);
    // More passes than it takes to ask the operator to act.
    for (let i = 0; i <= MAX_SWEEP_ATTEMPTS; i++) {
      const res = await drainPendingCleanup({ ...args, git: realGit });
      assert.deepEqual(res.drained, []);
      assert.deepEqual(res.stillPending, []);
      assert.deepEqual(res.persistent, []);
      assert.equal(res.kept.length, 1);
      assert.equal(res.kept[0].storyId, 60);
      assert.match(res.kept[0].reason, /^locked .*\(reason: für Dana\)/);
      assert.match(res.kept[0].reason, /git worktree unlock ".*story-60"/);
    }
    assert.equal(fs.readFileSync(loose, 'utf8'), 'only here');
    assert.deepEqual(readManifest(wtRoot), before);
    assert.ok(sink.warn.some((m) => m.includes('für Dana')));
    assert.deepEqual(sink.error, []);

    runGit(repo, 'worktree', 'unlock', wtPath);
    const res = await drainPendingCleanup({ ...args, git: realGit });
    assert.deepEqual(res.drained, [60]);
    assert.equal(fs.existsSync(wtPath), false);
    assert.deepEqual(readManifest(wtRoot), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: a lock taken while the removal runs still keeps the folder', async () => {
  const { repo, wtRoot, wtPath, loose, args } = repoWithPendingRow();
  try {
    const git = {
      gitSpawn: (cwd, ...cmd) => {
        if (cmd[1] === 'remove' && !cmd.includes('--force')) {
          runGit(repo, 'worktree', 'lock', wtPath);
        }
        return realGit.gitSpawn(cwd, ...cmd);
      },
    };
    const res = await drainPendingCleanup({ ...args, git });
    assert.equal(res.kept.length, 1);
    assert.equal(fs.existsSync(loose), true);
    assert.equal(readManifest(wtRoot)[0].attempts, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('drainPendingCleanup: keeps the worktree when git cannot list its worktrees', async () => {
  const { repo, wtRoot, loose, args } = repoWithPendingRow();
  try {
    const git = {
      gitSpawn: (cwd, ...cmd) =>
        cmd[1] === 'list'
          ? { status: 128, stdout: '', stderr: 'fatal: broken' }
          : realGit.gitSpawn(cwd, ...cmd),
    };
    const res = await drainPendingCleanup({ ...args, git });
    assert.match(res.kept[0].reason, /could not say .* fatal: broken/);
    assert.equal(fs.existsSync(loose), true);
    assert.equal(readManifest(wtRoot)[0].attempts, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('forceDrainPendingCleanup: ends no process for a locked worktree', async () => {
  const { repo, wtRoot, wtPath, loose, args } = repoWithPendingRow();
  try {
    runGit(repo, 'worktree', 'lock', wtPath);
    const unused = () => assert.fail('a locked worktree is not stuck');
    const res = await forceDrainPendingCleanup({
      ...args,
      git: realGit,
      findHolders: unused,
      killHolders: unused,
    });
    assert.equal(res.kept[0].storyId, 60);
    assert.deepEqual(res.escalated, []);
    assert.equal(fs.existsSync(loose), true);
    assert.equal(readManifest(wtRoot)[0].attempts, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('forceDrainPendingCleanup: reports a worktree locked between its passes', async () => {
  const { repo, wtPath, loose, args } = repoWithPendingRow();
  try {
    const res = await forceDrainPendingCleanup({
      ...args,
      git: {
        gitSpawn: (cwd, ...cmd) =>
          cmd[1] === 'remove'
            ? { status: 1, stdout: '', stderr: 'resource busy' }
            : realGit.gitSpawn(cwd, ...cmd),
      },
      fsRm: async () => {
        throw new Error('EBUSY');
      },
      findHolders: () => [{ pid: 4242, name: 'node.exe' }],
      killHolders: () => {
        runGit(repo, 'worktree', 'lock', wtPath);
        return [4242];
      },
      sleep: async () => {},
    });
    assert.equal(res.kept[0].storyId, 60);
    assert.deepEqual(res.stillPending, []);
    assert.equal(fs.existsSync(loose), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
