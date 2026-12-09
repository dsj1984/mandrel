// Unit / mock-based tests for WorktreeManager. Real-git round-trip tests live
// in worktree-manager.integration.test.js and run only under
// `test:integration` / `npm test` (excluded from the `test:quick` TDD loop).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveWorktreeRoot } from '../../.agents/scripts/lib/config/worktree-root.js';
import { resolveConfig } from '../../.agents/scripts/lib/config-resolver.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { provision as provisionWorkspace } from '../../.agents/scripts/lib/workspace-provisioner.js';
import {
  parseWorktreePorcelain,
  WorktreeManager,
} from '../../.agents/scripts/lib/worktree-manager.js';

/**
 * Build a mock `git` object for WorktreeManager. `handlers` maps the
 * first two positional args joined by a space ("worktree add",
 * "status --porcelain", …) to a function `(cwd, args) => { status, stdout, stderr }`.
 */
function mockGit(handlers) {
  const calls = [];
  const dispatch = (cwd, args) => {
    calls.push({ cwd, args });
    const key2 = args.slice(0, 2).join(' ');
    const key1 = args[0];
    const fn = handlers[key2] ?? handlers[key1];
    if (!fn) return { status: 0, stdout: '', stderr: '' };
    return fn(cwd, args);
  };
  return {
    calls,
    gitSync: (cwd, ...args) => {
      const res = dispatch(cwd, args);
      if (res.status !== 0) throw new Error(res.stderr || 'git failed');
      return res.stdout;
    },
    gitSpawn: (cwd, ...args) => dispatch(cwd, args),
  };
}

const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

test('parseWorktreePorcelain: parses multi-block porcelain output', () => {
  const raw = [
    'worktree /repo',
    'HEAD abc123',
    'branch refs/heads/main',
    '',
    'worktree /repo/.worktrees/story-235',
    'HEAD def456',
    'branch refs/heads/story-235',
    '',
    'worktree /repo/.worktrees/bare',
    'bare',
  ].join('\n');
  const recs = parseWorktreePorcelain(raw);
  assert.equal(recs.length, 3);
  assert.equal(recs[0].branch, 'main');
  assert.equal(recs[1].path, '/repo/.worktrees/story-235');
  assert.equal(recs[1].branch, 'story-235');
  assert.equal(recs[2].bare, true);
});

function managerWith(
  root,
  { repoRoot = path.resolve('/repo'), env = {} } = {},
) {
  return new WorktreeManager({
    repoRoot,
    config: root === undefined ? {} : { root },
    logger: SILENT_LOGGER,
    git: mockGit({}),
    env,
  });
}

test('constructor: refuses an unsafe root, naming the key', () => {
  const cases = [
    [
      'wt;rm -rf x',
      /delivery\.worktreeIsolation\.root contains shell meta-characters/,
    ],
    [
      '.git/worktrees-here',
      /delivery\.worktreeIsolation\.root resolves inside a \.git directory/,
    ],
    [
      path.parse(process.cwd()).root,
      /delivery\.worktreeIsolation\.root resolves to the filesystem root/,
    ],
    ['~', /delivery\.worktreeIsolation\.root resolves to the home directory/],
    [
      '.',
      /delivery\.worktreeIsolation\.root resolves to or above the main checkout/,
    ],
    [
      '../repo',
      /delivery\.worktreeIsolation\.root resolves to or above the main checkout/,
    ],
    [
      os.homedir(),
      /delivery\.worktreeIsolation\.root resolves to the home directory/,
    ],
  ];
  for (const [root, message] of cases) {
    assert.throws(() => managerWith(root), message, root);
  }
  assert.throws(
    () => managerWith(undefined, { env: { MANDREL_WORKTREE_ROOT: '/' } }),
    /MANDREL_WORKTREE_ROOT resolves to the filesystem root/,
  );
});

test('constructor: accepts a root outside the repository', () => {
  const repoRoot = path.resolve('/work/app');
  const outside = managerWith('../../shared-wt', { repoRoot });
  assert.equal(
    outside.worktreeRoot,
    path.join(path.resolve(repoRoot, '../../shared-wt'), 'app'),
  );
  const home = managerWith('~/wt', { repoRoot });
  assert.equal(home.worktreeRoot, path.join(os.homedir(), 'wt', 'app'));
  const inRepo = managerWith('.worktrees', { repoRoot });
  assert.equal(inRepo.worktreeRoot, path.join(repoRoot, '.worktrees'));
});

test('managed root precedence: env over local over project over default', () => {
  const tmp = makeTempDir('wt-root-precedence-');
  try {
    const project = {
      delivery: { worktreeIsolation: { root: 'from-project' } },
    };
    const local = { delivery: { worktreeIsolation: { root: 'from-local' } } };
    const rootOf = (env = {}) =>
      resolveWorktreeRoot({
        mainRoot: tmp,
        config: resolveConfig({ cwd: tmp, validate: false, bustCache: true }),
        env,
      }).root;

    assert.equal(rootOf(), path.join(tmp, '.worktrees'));
    fs.writeFileSync(path.join(tmp, '.agentrc.json'), JSON.stringify(project));
    assert.equal(rootOf(), path.join(tmp, 'from-project'));
    fs.writeFileSync(
      path.join(tmp, '.agentrc.local.json'),
      JSON.stringify(local),
    );
    assert.equal(rootOf(), path.join(tmp, 'from-local'));
    assert.equal(
      rootOf({ MANDREL_WORKTREE_ROOT: 'from-env' }),
      path.join(tmp, 'from-env'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pathFor: resolves .worktrees/story-<id>/ and validates id', () => {
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: SILENT_LOGGER,
    git: mockGit({}),
    platform: 'linux',
  });
  assert.equal(
    wm.pathFor(235),
    path.resolve('/repo', '.worktrees', 'story-235'),
  );
  assert.throws(() => wm.pathFor('abc'), /invalid storyId/);
  assert.throws(() => wm.pathFor(-5), /invalid storyId/);
});

test('ensure: rejects branch not matching storyId', async () => {
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: SILENT_LOGGER,
    git: mockGit({}),
    platform: 'linux',
  });
  await assert.rejects(() => wm.ensure(235, 'story-999'), /does not match/);
  await assert.rejects(() => wm.ensure(235, 'main'), /must match/);
});

test('ensure: creates new branch + worktree when neither exists', async () => {
  const tmp = makeTempDir('wt-');
  try {
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: 'worktree /repo\nHEAD x\nbranch refs/heads/main\n',
        stderr: '',
      }),
      'show-ref': () => ({ status: 1, stdout: '', stderr: '' }), // branch does not exist
      'worktree add': (_cwd, args) => {
        assert.deepEqual(args.slice(0, 4), [
          'worktree',
          'add',
          '-b',
          'story-235',
        ]);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const res = await wm.ensure(235, 'story-235');
    assert.equal(res.created, true);
    assert.equal(res.path, path.join(tmp, '.worktrees', 'story-235'));
    assert.ok(fs.existsSync(path.join(tmp, '.worktrees')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensure: idempotent when worktree already on correct branch', async () => {
  const tmp = makeTempDir('wt-');
  try {
    const wtPath = path.join(tmp, '.worktrees', 'story-235');
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'worktree add': () => {
        assert.fail(
          'ensure should not call `worktree add` for existing worktree',
        );
      },
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const res = await wm.ensure(235, 'story-235');
    assert.equal(res.created, false);
    assert.equal(res.path, wtPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensure: throws on branch mismatch at existing path', async () => {
  const tmp = makeTempDir('wt-');
  try {
    const wtPath = path.join(tmp, '.worktrees', 'story-235');
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-999\n`,
        stderr: '',
      }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    await assert.rejects(
      () => wm.ensure(235, 'story-235'),
      /on branch story-999/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isSafeToRemove: refuses on dirty tree', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, 'dirty');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'status --porcelain': () => ({
        status: 0,
        stdout: ' M file.js',
        stderr: '',
      }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.isSafeToRemove(wtPath);
    assert.equal(r.safe, false);
    assert.equal(r.reason, 'uncommitted-changes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isSafeToRemove: refuses when branch has unmerged commits vs epic', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, 'clean');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': (_cwd, args) => {
        if (args.includes('--abbrev-ref'))
          return { status: 0, stdout: 'story-235', stderr: '' };
        return { status: 0, stdout: 'TIP_SHA', stderr: '' };
      },
      // `merge-base --is-ancestor` exits 1 when branch is NOT an ancestor
      // of epicBranch — i.e. the branch has unmerged commits.
      'merge-base': () => ({ status: 1, stdout: '', stderr: '' }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.isSafeToRemove(wtPath, { epicBranch: 'epic/229' });
    assert.equal(r.safe, false);
    // Reason carries head + epicBranch context for triage.
    assert.match(r.reason, /^unmerged-commits: head=\S+ epic=epic\/229$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isSafeToRemove: refuses when merge verification errors unexpectedly', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, 'clean');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': (_cwd, args) => {
        if (args.includes('--abbrev-ref'))
          return { status: 0, stdout: 'story-235', stderr: '' };
        return { status: 0, stdout: 'SHA', stderr: '' };
      },
      'merge-base': () => ({
        status: 128,
        stdout: '',
        stderr: 'fatal: Not a valid object name epic/229',
      }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.isSafeToRemove(wtPath, { epicBranch: 'epic/229' });
    assert.equal(r.safe, false);
    assert.match(r.reason, /merge-check-failed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isSafeToRemove: safe when clean and merged', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, 'clean');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': (_cwd, args) => {
        if (args.includes('--abbrev-ref'))
          return { status: 0, stdout: 'story-235', stderr: '' };
        return { status: 0, stdout: 'SAME_SHA', stderr: '' };
      },
      'show-ref': () => ({ status: 0, stdout: '', stderr: '' }),
      'merge-base': () => ({ status: 0, stdout: 'SAME_SHA', stderr: '' }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.isSafeToRemove(wtPath, { epicBranch: 'epic/229' });
    assert.equal(r.safe, true);
    assert.equal(r.reason, 'head-reachable-from-epic');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reap: throws on force=true', async () => {
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: SILENT_LOGGER,
    git: mockGit({}),
    platform: 'linux',
  });
  await assert.rejects(
    () => wm.reap(235, { force: true }),
    /--force is not permitted/,
  );
});

test('reap: returns not-a-worktree when path not registered', async () => {
  const git = mockGit({
    'worktree list': () => ({
      status: 0,
      stdout: 'worktree /repo\nHEAD x\nbranch refs/heads/main\n',
      stderr: '',
    }),
  });
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: SILENT_LOGGER,
    git,
    platform: 'linux',
  });
  const r = await wm.reap(235);
  assert.equal(r.removed, false);
  assert.equal(r.reason, 'not-a-worktree');
});

test('reap: skips unsafe worktree with warning', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, '.worktrees', 'story-235');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'status --porcelain': () => ({
        status: 0,
        stdout: ' M file',
        stderr: '',
      }),
      'worktree remove': () =>
        assert.fail('reap must not call remove on unsafe worktree'),
    });
    const warnings = [];
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
      git,
      platform: 'linux',
    });
    const r = await wm.reap(235, {
      epicBranch: 'epic/229',
      discardAfterMerge: false,
    });
    assert.equal(r.removed, false);
    assert.equal(r.reason, 'uncommitted-changes');
    assert.ok(warnings.some((w) => /reap-skipped/.test(w)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reap: retries lock-like remove failures on win32', async () => {
  const tmp = makeTempDir('wt-reap-lock-');
  const wtPath = path.join(tmp, '.worktrees', 'story-235');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    let removeCalls = 0;
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': () => ({ status: 0, stdout: 'story-235', stderr: '' }),
      'merge-base': () => ({ status: 0, stdout: '', stderr: '' }),
      'ls-files --stage': () => ({ status: 0, stdout: '', stderr: '' }),
      'worktree remove': () => {
        removeCalls++;
        if (removeCalls < 3) {
          return { status: 1, stdout: '', stderr: 'Permission denied' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'win32',
    });
    const r = await wm.reap(235, { epicBranch: 'main' });
    assert.equal(r.removed, true, `reap failed: ${r.reason}`);
    assert.equal(removeCalls, 3, 'remove should retry lock-like failures');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reap: treats prune-cleared registration as removed after repeated remove failures', async () => {
  const tmp = makeTempDir('wt-reap-prune-');
  const wtPath = path.join(tmp, '.worktrees', 'story-235');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    let pruned = false;
    let removeCalls = 0;
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: pruned
          ? `worktree ${tmp}\nHEAD x\nbranch refs/heads/main\n`
          : `worktree ${tmp}\nHEAD x\nbranch refs/heads/main\n\nworktree ${wtPath}\nHEAD y\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': () => ({ status: 0, stdout: 'story-235', stderr: '' }),
      'merge-base': () => ({ status: 0, stdout: '', stderr: '' }),
      'ls-files --stage': () => ({ status: 0, stdout: '', stderr: '' }),
      'worktree remove': () => {
        removeCalls++;
        return { status: 1, stdout: '', stderr: 'Directory not empty' };
      },
      'worktree prune': () => {
        pruned = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.reap(235, { epicBranch: 'main' });
    assert.equal(
      r.removed,
      true,
      `reap should succeed once registration is prune-cleared: ${r.reason}`,
    );
    assert.equal(removeCalls, 2, 'linux path should attempt remove twice');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('gc: reaps only worktrees for stories NOT in openStoryIds', async () => {
  const tmp = makeTempDir('wt-');
  try {
    const wt235 = path.join(tmp, '.worktrees', 'story-235');
    const wt236 = path.join(tmp, '.worktrees', 'story-236');
    fs.mkdirSync(wt235, { recursive: true });
    fs.mkdirSync(wt236, { recursive: true });
    const removed = [];
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: [
          `worktree ${tmp}`,
          'HEAD x',
          'branch refs/heads/main',
          '',
          `worktree ${wt235}`,
          'HEAD y',
          'branch refs/heads/story-235',
          '',
          `worktree ${wt236}`,
          'HEAD z',
          'branch refs/heads/story-236',
          '',
        ].join('\n'),
        stderr: '',
      }),
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse': (cwd, args) => {
        if (args.includes('--abbrev-ref')) {
          const leaf = path.basename(cwd);
          return { status: 0, stdout: leaf, stderr: '' };
        }
        return { status: 0, stdout: 'SHA', stderr: '' };
      },
      'worktree remove': (_cwd, args) => {
        removed.push(args[2]);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.gc([235], { epicBranch: 'epic/229' }); // only 235 is still "open"
    assert.deepEqual(
      r.reaped.map((x) => x.storyId),
      [236],
    );
    assert.deepEqual(removed, [wt236]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reap: reaps a clean managed story worktree without any epicBranch (Story #4539)', async () => {
  // Nothing is lost by reaping here —
  // close pushes `story-<id>` to origin before this runs, and a dirty tree
  // is still refused by the `uncommitted-changes` check below.
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, '.worktrees', 'story-235');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'status --porcelain': () => ({ status: 0, stdout: '', stderr: '' }),
      'rev-parse --abbrev-ref HEAD': () => ({
        status: 0,
        stdout: 'story-235\n',
        stderr: '',
      }),
      'worktree remove': () => ({ status: 0, stdout: '', stderr: '' }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.reap(235);
    assert.equal(
      r.removed,
      true,
      'a clean story worktree reaps without an Epic ref',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reap: still refuses a dirty managed story worktree — the safety net that actually matters', async () => {
  const tmp = makeTempDir('wt-');
  const wtPath = path.join(tmp, '.worktrees', 'story-235');
  fs.mkdirSync(wtPath, { recursive: true });
  try {
    const git = mockGit({
      'worktree list': () => ({
        status: 0,
        stdout: `worktree ${wtPath}\nHEAD x\nbranch refs/heads/story-235\n`,
        stderr: '',
      }),
      'status --porcelain': () => ({
        status: 0,
        stdout: ' M src/thing.js\n',
        stderr: '',
      }),
    });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      logger: SILENT_LOGGER,
      git,
      platform: 'linux',
    });
    const r = await wm.reap(235);
    assert.equal(r.removed, false);
    assert.equal(r.reason, 'uncommitted-changes');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('prune: runs git worktree prune through WorktreeManager', () => {
  const git = mockGit({
    'worktree prune': () => ({ status: 0, stdout: '', stderr: '' }),
  });
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: SILENT_LOGGER,
    git,
    platform: 'linux',
  });
  const r = wm.prune();
  assert.equal(r.pruned, true);
  assert.ok(
    git.calls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    ),
  );
});

test('ensure: returns windowsPathWarning when estimated path exceeds threshold on win32', async () => {
  // Use a deep repoRoot so wtPath + 80-char allowance crosses the threshold.
  const deepRoot = `C:\\${'x'.repeat(180)}`;
  const warns = [];
  const git = mockGit({
    'worktree list': () => ({ status: 0, stdout: '', stderr: '' }),
    'show-ref': () => ({ status: 1, stdout: '', stderr: '' }),
    'worktree add': () => ({ status: 0, stdout: '', stderr: '' }),
    config: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  const wm = new WorktreeManager({
    repoRoot: deepRoot,
    config: { windowsPathLengthWarnThreshold: 240 },
    logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    git,
    platform: 'win32',
  });
  // Skip the real mkdirSync — deepRoot does not exist on disk. Stub it.
  const originalMkdir = fs.mkdirSync;
  fs.mkdirSync = () => undefined;
  try {
    const res = await wm.ensure(42, 'story-42');
    assert.ok(res.windowsPathWarning, 'warning payload must be present');
    assert.ok(res.windowsPathWarning.length > 240);
    assert.equal(res.windowsPathWarning.threshold, 240);
    assert.ok(warns.some((m) => /windows-long-path/.test(m)));
  } finally {
    fs.mkdirSync = originalMkdir;
  }
});

test('ensure: no windowsPathWarning when path is short', async () => {
  const git = mockGit({
    'worktree list': () => ({ status: 0, stdout: '', stderr: '' }),
    'show-ref': () => ({ status: 1, stdout: '', stderr: '' }),
    'worktree add': () => ({ status: 0, stdout: '', stderr: '' }),
    config: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  const wm = new WorktreeManager({
    repoRoot: 'C:\\repo',
    logger: SILENT_LOGGER,
    git,
    platform: 'win32',
  });
  const originalMkdir = fs.mkdirSync;
  fs.mkdirSync = () => undefined;
  try {
    const res = await wm.ensure(42, 'story-42');
    assert.equal(res.windowsPathWarning, undefined);
  } finally {
    fs.mkdirSync = originalMkdir;
  }
});

function defaultStrategyGit() {
  return mockGit({
    'worktree list': () => ({ status: 0, stdout: '', stderr: '' }),
    'show-ref': () => ({ status: 1, stdout: '', stderr: '' }),
    'worktree add': (_cwd, args) => {
      // Create the worktree directory so _applyNodeModulesStrategy can find it.
      const wtPath = args[args.length - 1];
      fs.mkdirSync(wtPath, { recursive: true });
      return { status: 0, stdout: '', stderr: '' };
    },
    config: () => ({ status: 0, stdout: '', stderr: '' }),
  });
}

test('nodeModulesStrategy: per-worktree is a no-op (default)', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: {},
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });
    const res = await wm.ensure(100, 'story-100');
    assert.equal(fs.existsSync(path.join(res.path, 'node_modules')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: pnpm-store is a no-op (agent runs pnpm install)', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: { nodeModulesStrategy: 'pnpm-store' },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });
    const res = await wm.ensure(101, 'story-101');
    assert.equal(fs.existsSync(path.join(res.path, 'node_modules')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: symlink creates link from primed donor', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    const prime = path.join(tmp, 'prime');
    fs.mkdirSync(path.join(prime, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(prime, 'node_modules', 'pkg', 'index.js'), '//');

    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: {
        nodeModulesStrategy: 'symlink',
        primeFromPath: 'prime',
      },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });

    const res = await wm.ensure(102, 'story-102');
    const nm = path.join(res.path, 'node_modules');
    assert.ok(fs.existsSync(nm), 'symlink should exist');
    assert.ok(fs.existsSync(path.join(nm, 'pkg', 'index.js')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: symlink without primeFromPath throws', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: { nodeModulesStrategy: 'symlink' },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });
    await assert.rejects(
      () => wm.ensure(103, 'story-103'),
      /requires orchestration\.worktreeIsolation\.primeFromPath/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: symlink with missing primed node_modules throws', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    fs.mkdirSync(path.join(tmp, 'empty-prime'), { recursive: true });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: {
        nodeModulesStrategy: 'symlink',
        primeFromPath: 'empty-prime',
      },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });
    await assert.rejects(
      () => wm.ensure(104, 'story-104'),
      /no node_modules directory/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: symlink refuses on Windows without explicit opt-in', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    fs.mkdirSync(path.join(tmp, 'prime', 'node_modules'), { recursive: true });
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: {
        nodeModulesStrategy: 'symlink',
        primeFromPath: 'prime',
      },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'win32',
    });
    await assert.rejects(
      () => wm.ensure(105, 'story-105'),
      /refuses on Windows/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: symlink uses junction on Windows when opted in', async () => {
  const tmp = makeTempDir('wt-strat-');
  const originalSymlinkSync = fs.symlinkSync;
  const calls = [];
  try {
    fs.mkdirSync(path.join(tmp, 'prime', 'node_modules'), { recursive: true });
    fs.symlinkSync = (...args) => {
      calls.push(args);
    };
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: {
        nodeModulesStrategy: 'symlink',
        primeFromPath: 'prime',
        allowSymlinkOnWindows: true,
      },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'win32',
    });
    await wm.ensure(105, 'story-105');
    assert.equal(calls.length, 1);
    const expectedLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    assert.equal(calls[0][2], expectedLinkType);
  } finally {
    fs.symlinkSync = originalSymlinkSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nodeModulesStrategy: unknown value throws (defense-in-depth vs schema)', async () => {
  const tmp = makeTempDir('wt-strat-');
  try {
    const wm = new WorktreeManager({
      repoRoot: tmp,
      config: { nodeModulesStrategy: 'bogus' },
      logger: SILENT_LOGGER,
      git: defaultStrategyGit(),
      platform: 'linux',
    });
    await assert.rejects(
      () => wm.ensure(106, 'story-106'),
      /unknown nodeModulesStrategy 'bogus'/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('provisionWorkspace: default copies .env when present', () => {
  const tmp = makeTempDir('wt-env-');
  try {
    fs.writeFileSync(path.join(tmp, '.env'), 'DATABASE_URL=postgres://x\n');
    fs.writeFileSync(path.join(tmp, '.mcp.json'), '{"servers":{}}\n');
    const wtPath = path.join(tmp, '.worktrees', 'story-1');
    fs.mkdirSync(wtPath, { recursive: true });

    provisionWorkspace({
      sourceRoot: tmp,
      targetWorktree: wtPath,
      files: ['.env'],
      logger: SILENT_LOGGER,
    });

    assert.equal(
      fs.readFileSync(path.join(wtPath, '.env'), 'utf-8'),
      'DATABASE_URL=postgres://x\n',
    );
    assert.equal(fs.existsSync(path.join(wtPath, '.mcp.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('provisionWorkspace: no-op when source .env does not exist', () => {
  const tmp = makeTempDir('wt-env-');
  try {
    const wtPath = path.join(tmp, '.worktrees', 'story-1');
    fs.mkdirSync(wtPath, { recursive: true });

    provisionWorkspace({
      sourceRoot: tmp,
      targetWorktree: wtPath,
      files: ['.env'],
      logger: SILENT_LOGGER,
    });

    assert.equal(fs.existsSync(path.join(wtPath, '.env')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('provisionWorkspace: never overwrites an existing worktree .env', () => {
  const tmp = makeTempDir('wt-env-');
  try {
    fs.writeFileSync(path.join(tmp, '.env'), 'ROOT=1\n');
    const wtPath = path.join(tmp, '.worktrees', 'story-1');
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(path.join(wtPath, '.env'), 'AGENT_OVERRIDE=1\n');

    provisionWorkspace({
      sourceRoot: tmp,
      targetWorktree: wtPath,
      files: ['.env'],
      logger: SILENT_LOGGER,
    });

    assert.equal(
      fs.readFileSync(path.join(wtPath, '.env'), 'utf-8'),
      'AGENT_OVERRIDE=1\n',
      'agent-placed .env must survive',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('provisionWorkspace: rejects path traversal and absolute paths', () => {
  const tmp = makeTempDir('wt-env-');
  try {
    const wtPath = path.join(tmp, '.worktrees', 'story-1');
    fs.mkdirSync(wtPath, { recursive: true });

    const warns = [];
    provisionWorkspace({
      sourceRoot: tmp,
      targetWorktree: wtPath,
      files: ['../../etc/passwd', '/abs/path', '.env'],
      logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    });

    assert.equal(
      warns.filter((m) => m.includes('skipped invalid')).length,
      2,
      'both traversal and absolute paths should be rejected',
    );
    // Legitimate `.env` in the list should still have been attempted (no
    // source file here, so it's a silent no-op — no warning).
    assert.equal(fs.existsSync(path.join(wtPath, '.env')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('provisionWorkspace: honors configured workspace files list', () => {
  const tmp = makeTempDir('wt-env-');
  try {
    fs.writeFileSync(path.join(tmp, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(tmp, '.env.test'), 'B=2\n');
    const wtPath = path.join(tmp, '.worktrees', 'story-1');
    fs.mkdirSync(wtPath, { recursive: true });

    provisionWorkspace({
      sourceRoot: tmp,
      targetWorktree: wtPath,
      files: ['.env', '.env.test'],
      logger: SILENT_LOGGER,
    });

    assert.equal(fs.existsSync(path.join(wtPath, '.env')), true);
    assert.equal(fs.existsSync(path.join(wtPath, '.env.test')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensure: never warns on non-win32 even with very long paths', async () => {
  const deepRoot = `/${'x'.repeat(300)}`;
  const warns = [];
  const git = mockGit({
    'worktree list': () => ({ status: 0, stdout: '', stderr: '' }),
    'show-ref': () => ({ status: 1, stdout: '', stderr: '' }),
    'worktree add': () => ({ status: 0, stdout: '', stderr: '' }),
  });
  const wm = new WorktreeManager({
    repoRoot: deepRoot,
    logger: { info() {}, warn: (m) => warns.push(m), error() {} },
    git,
    platform: 'linux',
  });
  const originalMkdir = fs.mkdirSync;
  fs.mkdirSync = () => undefined;
  try {
    const res = await wm.ensure(42, 'story-42');
    assert.equal(res.windowsPathWarning, undefined);
    assert.equal(warns.length, 0);
  } finally {
    fs.mkdirSync = originalMkdir;
  }
});

// The ctx binding is what carries hook materialization into every worktree
// the manager creates, and its two reporting branches are the operator's only
// evidence of which happened. A silently-skipped provisioning reads exactly
// like a successful one —
// so both branches are pinned.

test('provisionGitHooks reports the materialized hooks it placed', () => {
  const tmp = makeTempDir('wm-hooks-');
  const repoRoot = path.join(tmp, 'main');
  const wtPath = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(repoRoot, '.husky', '_'), { recursive: true });
  fs.mkdirSync(wtPath, { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, '.husky', '_', 'commit-msg'),
    '#!/bin/sh\n',
  );

  const infos = [];
  const wm = new WorktreeManager({
    repoRoot,
    logger: { info: (m) => infos.push(m), warn() {}, error() {} },
    git: mockGit({
      config: () => ({ status: 0, stdout: '.husky/_\n', stderr: '' }),
    }),
    platform: 'linux',
  });

  const result = wm._ctx().provisionGitHooks(wtPath);
  assert.equal(result.action, 'materialized');
  assert.ok(
    fs.existsSync(path.join(wtPath, '.husky', '_', 'commit-msg')),
    'the hook must actually be on disk in the worktree',
  );
  assert.equal(infos.length, 1);
  assert.match(infos[0], /hooks materialized/);
  assert.match(infos[0], /hooks=1/);
});

test('provisionGitHooks names the reason when there is nothing to place', () => {
  const infos = [];
  const wm = new WorktreeManager({
    repoRoot: '/repo',
    logger: { info: (m) => infos.push(m), warn() {}, error() {} },
    // `git config --get core.hooksPath` exits non-zero when the key is unset.
    git: mockGit({ config: () => ({ status: 1, stdout: '', stderr: '' }) }),
    platform: 'linux',
  });

  const result = wm._ctx().provisionGitHooks('/repo/.worktrees/story-1');
  assert.equal(result.action, 'skipped');
  assert.equal(infos.length, 1);
  assert.match(
    infos[0],
    /hooks skipped reason=hooks-path-unset/,
    'a skip must say which case it took, never pass silently',
  );
});
