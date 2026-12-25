// Real-git round-trip tests for WorktreeManager. These tests spawn real git
// processes against a tmp repo and take O(seconds); they are excluded from the
// `test:quick` TDD loop and run only under `test:integration` / `npm test`.
// The pure-mock unit suite lives in worktree-manager.test.js.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as realGit from '../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { readManifest } from '../../.agents/scripts/lib/worktree/lifecycle/pending-cleanup.js';
import { WorktreeManager } from '../../.agents/scripts/lib/worktree-manager.js';
import {
  makeGitRepo,
  runGit,
  seedGitIdentity,
} from '../fixtures/git-fixture.js';

// Strip every GIT_* env var so the integration tests' tmpdir cwd wins.
// When this suite runs inside a git hook (e.g. husky pre-push) the parent
// git invocation exports GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / etc.
// that override execFileSync's `cwd`, breaking fixture isolation.
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

test('integration: round-trips worktree add and remove on a real repo', async () => {
  // Canonicalize via realpathSync.native so paths are in long-name form
  // before WorktreeManager registers them with git. On Windows GH Actions
  // os.tmpdir() can return the 8.3 short form (C:\Users\RUNNER~1\…); git
  // and Node may report the same directory differently downstream, which
  // breaks samePath()-based idempotence checks. The native realpath
  // variant calls Windows' GetFinalPathNameByHandle, which expands short
  // segments; the JS realpathSync does not.
  const tmp = fs.realpathSync.native(makeTempDir('wt-int-'));
  const run = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: CLEAN_ENV,
    });
  try {
    run(tmp, 'init', '-b', 'main');
    seedGitIdentity(tmp);
    fs.writeFileSync(path.join(tmp, 'README.md'), '# test\n');
    run(tmp, 'add', '.');
    run(tmp, 'commit', '-m', 'init');

    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      platform: process.platform,
    });

    const ensured = await wm.ensure(42, 'story-42');
    assert.equal(ensured.created, true);
    assert.ok(fs.existsSync(ensured.path));

    const again = await wm.ensure(42, 'story-42');
    assert.equal(again.created, false, 'ensure must be idempotent');

    assert.match(run(tmp, 'worktree', 'list'), /\[story-42\]/);

    const reaped = await wm.reap(42);
    assert.equal(reaped.removed, true, `reap failed: ${reaped.reason}`);
    assert.equal(fs.existsSync(ensured.path), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// v5.11.5 regression: `_findByPath` used case-sensitive `===` on paths, so
// when the caller handed WorktreeManager a repoRoot with a different drive-
// letter case than git's porcelain output (common on Windows when a shell
// cwd uses `c:\...` while git stored `C:\...`), reap returned
// `not-a-worktree` silently and the worktree was never cleaned up. The
// integration test below is skipped off-win32 because only Windows exposes
// drive letters.
test('integration: reap() tolerates drive-letter-case mismatch on repoRoot (v5.11.5 regression)', {
  skip: process.platform !== 'win32',
}, async () => {
  // Canonicalize via realpathSync.native so the baseline path is
  // long-name form. The test then deliberately flips the drive-letter
  // case below to exercise the v5.11.5 regression — that flip stays
  // load-bearing — but we want the *base* path consistent with what git
  // will report so the reap() drive-case path-comparison branch is the
  // only difference under test.
  const tmp = fs.realpathSync.native(makeTempDir('wt-case-'));
  const run = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: CLEAN_ENV,
    });
  try {
    run(tmp, 'init', '-b', 'main');
    seedGitIdentity(tmp);
    fs.writeFileSync(path.join(tmp, 'README.md'), '# test\n');
    run(tmp, 'add', '.');
    run(tmp, 'commit', '-m', 'init');

    // Create the worktree through a WorktreeManager whose repoRoot drive
    // letter matches git's native reporting (uppercase on Windows).
    const setup = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
    });
    const ensured = await setup.ensure(1337, 'story-1337');
    assert.equal(ensured.created, true);

    // Flip the drive letter on the repoRoot that close() will construct.
    const driveLetter = tmp[0];
    const flipped =
      driveLetter === driveLetter.toUpperCase()
        ? driveLetter.toLowerCase() + tmp.slice(1)
        : driveLetter.toUpperCase() + tmp.slice(1);
    assert.notEqual(flipped, tmp, 'expected a different-case path');

    const wm = new WorktreeManager({
      repoRoot: flipped,
      logger: SILENT_LOGGER,
    });

    const reaped = await wm.reap(1337);
    assert.equal(
      reaped.removed,
      true,
      `reap returned ${reaped.reason} — drive-case mismatch regressed`,
    );
    assert.equal(fs.existsSync(ensured.path), false);

    const still = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: tmp,
      encoding: 'utf8',
      env: CLEAN_ENV,
    });
    assert.ok(
      !/story-1337/.test(still),
      'worktree still registered after reap',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// hooks must be live in a worktree the manager created, via the
// real creation path with real git. The unit tests exercise the ctx binding in
// isolation; this asserts the binding is actually wired into `ensure`, which
// is the part a refactor can silently drop.
test('integration: ensure() leaves the resolved hooks dir populated in the worktree', async () => {
  const tmp = fs.realpathSync.native(makeTempDir('wt-hooks-'));
  const run = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: CLEAN_ENV,
    });
  try {
    run(tmp, 'init', '-b', 'main');
    seedGitIdentity(tmp);
    fs.writeFileSync(path.join(tmp, 'README.md'), '# test\n');
    run(tmp, 'add', '.');
    run(tmp, 'commit', '-m', 'init');

    // A relative hooks path whose directory exists only here — the exact
    // shape that leaves every linked worktree ungated.
    fs.mkdirSync(path.join(tmp, '.husky', '_'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.husky', '_', 'commit-msg'),
      '#!/usr/bin/env sh\nexit 0\n',
      { mode: 0o755 },
    );
    run(tmp, 'config', 'core.hooksPath', '.husky/_');

    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      platform: process.platform,
    });
    const ensured = await wm.ensure(4943, 'story-4943');

    // Ask git, from inside the worktree, where it will look for hooks — then
    // assert something is actually there. Resolving the path is not the
    // property that matters; finding a hook at the end of it is.
    const resolved = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: ensured.path,
      encoding: 'utf8',
      env: CLEAN_ENV,
    }).trim();
    const hookDir = path.resolve(ensured.path, resolved);
    assert.ok(
      fs.existsSync(path.join(hookDir, 'commit-msg')),
      `git resolves hooks to ${hookDir}, which holds no commit-msg — the hook would silently never run`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function repoWithStoryTree(storyId, opts = {}) {
  const repo = fs.realpathSync.native(makeGitRepo({ prefix: 'wt-lock-' }));
  const warnings = [];
  const wm = new WorktreeManager({
    repoRoot: repo,
    logger: { ...SILENT_LOGGER, warn: (m) => warnings.push(m) },
    ...opts,
  });
  const { path: wtPath } = await wm.ensure(storyId, `story-${storyId}`);
  const pending = () => readManifest(path.join(repo, '.worktrees'));
  return { repo, wm, wtPath, warnings, pending };
}

test('integration: reap() keeps a locked worktree with its untracked files, until it is unlocked', async () => {
  const { repo, wm, wtPath, warnings, pending } = await repoWithStoryTree(51);
  try {
    const loose = path.join(wtPath, 'notes.txt');
    fs.writeFileSync(loose, 'only here');
    runGit(repo, 'worktree', 'lock', '--reason', 'long experiment', wtPath);

    const kept = await wm.reap(51);
    assert.equal(kept.removed, false);
    assert.match(kept.reason, /^locked .*\(reason: long experiment\)/);
    assert.match(kept.reason, /git worktree unlock ".*story-51"/);
    assert.ok(warnings.some((m) => m.includes('long experiment')));
    assert.equal(fs.readFileSync(loose, 'utf8'), 'only here');
    assert.deepEqual(pending(), []);

    runGit(repo, 'worktree', 'unlock', wtPath);
    fs.rmSync(loose);
    const reaped = await wm.reap(51);
    assert.equal(reaped.removed, true, `reap failed: ${reaped.reason}`);
    assert.equal(fs.existsSync(wtPath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('integration: reap() keeps a worktree locked while its removal runs', async () => {
  const lockOnRemove = (cwd, ...args) => {
    if (args[1] === 'remove') {
      const wtPath = args.at(-1);
      fs.writeFileSync(path.join(wtPath, 'late.txt'), 'late');
      realGit.gitSpawn(cwd, 'worktree', 'lock', wtPath);
    }
    return realGit.gitSpawn(cwd, ...args);
  };
  const { repo, wm, wtPath, pending } = await repoWithStoryTree(52, {
    git: { ...realGit, gitSpawn: lockOnRemove },
  });
  try {
    const kept = await wm.reap(52);
    assert.equal(kept.removed, false);
    assert.match(kept.reason, /^locked with git worktree lock — unlock/);
    assert.equal(fs.existsSync(path.join(wtPath, 'late.txt')), true);
    assert.match(runGit(repo, 'branch', '--list', 'story-52'), /story-52/);
    assert.deepEqual(pending(), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('integration: a lock taken before the last Windows removal stage still holds', async () => {
  let attempts = 0;
  const { repo, wm, wtPath, pending } = await repoWithStoryTree(53, {
    platform: 'win32',
    git: {
      ...realGit,
      gitSpawn: (cwd, ...args) =>
        args[1] === 'remove'
          ? { status: 1, stdout: '', stderr: 'resource busy' }
          : realGit.gitSpawn(cwd, ...args),
    },
    fsRm: async () => {
      attempts += 1;
      if (attempts === 5) runGit(repo, 'worktree', 'lock', wtPath);
      throw new Error('EBUSY');
    },
  });
  try {
    const kept = await wm.reap(53, {
      retryDelaysMs: [0, 0, 0, 0, 0, 0],
      retryDelay: 0,
      forceRemoveBackoffMs: 0,
      sleepFn: () => {},
    });
    assert.equal(kept.removed, false);
    assert.match(kept.reason, /^locked /);
    assert.equal(attempts, 5, 'the extended removal never ran');
    assert.equal(fs.existsSync(wtPath), true);
    assert.deepEqual(pending(), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
