// Real-git tests for Story worktrees a host owns or places: discovery by
// branch, in-place adoption, the ownership marker, and the removal
// invariant every cleanup path applies. Spawns git; O(seconds).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCleanWorktrees } from '../../.agents/scripts/clean-worktrees.js';
import { probeBranch } from '../../.agents/scripts/lib/orchestration/deliver-recover.js';
import { executeCleanup } from '../../.agents/scripts/lib/orchestration/git-cleanup/phases/branches.js';
import { sweepStaleStoryWorktrees } from '../../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js';
import { reapWorktreePhase } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/worktree-reap.js';
import { existingWorktreePath } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/worktree-restore.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  readOwnership,
  worktreeOwner,
  writeOwnership,
} from '../../.agents/scripts/lib/worktree/ownership.js';
import { WorktreeManager } from '../../.agents/scripts/lib/worktree-manager.js';
import { provisionWorktree } from '../../.agents/scripts/single-story-init.js';
import { seedGitIdentity } from '../fixtures/git-fixture.js';

const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);
const SILENT = { info() {}, warn() {}, error() {} };
const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: CLEAN_ENV,
  }).trim();
}

/** `<tmp>/app` pushed to an origin, with relative hooks, a bootstrap `.env` and a clean tree. */
function makeProject() {
  const tmp = fs.realpathSync.native(makeTempDir('wt-host-'));
  tmpDirs.push(tmp);
  const main = path.join(tmp, 'app');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  seedGitIdentity(main);
  fs.writeFileSync(path.join(main, '.gitignore'), '.husky/_\n.env\n');
  fs.writeFileSync(path.join(main, 'README.md'), '# app\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  const remote = path.join(tmp, 'remote.git');
  git(tmp, 'init', '-q', '--bare', remote);
  git(main, 'remote', 'add', 'origin', remote);
  git(main, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(path.join(main, '.husky', '_'), { recursive: true });
  fs.writeFileSync(path.join(main, '.husky', '_', 'pre-commit'), '#!/bin/sh\n');
  git(main, 'config', 'core.hooksPath', '.husky/_');
  fs.writeFileSync(path.join(main, '.env'), 'A=1\n');
  return { tmp, main };
}

function hostTree(main, dir, ...addArgs) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(main, 'worktree', 'add', '-q', ...addArgs, dir);
  return dir;
}

function registered(main) {
  return git(main, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => fs.realpathSync.native(l.slice('worktree '.length)));
}

function manager(main, config = {}) {
  return new WorktreeManager({
    repoRoot: main,
    config,
    logger: SILENT,
    platform: process.platform,
    env: {},
  });
}

function provision(main, storyId, { sessionCwd, env = {}, cwd = main } = {}) {
  return provisionWorktree({
    runtime: { worktreeEnabled: true },
    cwd,
    storyId,
    storyBranch: `story-${storyId}`,
    config: {},
    progress: () => {},
    sessionCwd,
    env,
  });
}

const real = (p) => fs.realpathSync.native(p);

describe('managed root outside the repository', () => {
  it('creates <root>/<main dir name>/story-<id>, marked Mandrel-owned with a clean status', async () => {
    const { tmp, main } = makeProject();
    const root = path.join(tmp, 'shared-wt');
    const ensured = await manager(main, { root }).ensure(3, 'story-3');
    assert.equal(ensured.path, path.join(root, 'app', 'story-3'));
    assert.equal(ensured.source, 'created');
    assert.equal(readOwnership(ensured.path).owner, 'mandrel');
    assert.equal(git(ensured.path, 'status', '--porcelain'), '');
  });

  it('keeps the dirty, detached, running-from-target and force refusals there', async () => {
    const { tmp, main } = makeProject();
    const wm = manager(main, { root: path.join(tmp, 'shared-wt') });
    const { path: wt } = await wm.ensure(4, 'story-4');

    fs.writeFileSync(path.join(wt, 'wip.txt'), 'x');
    assert.equal((await wm.reap(4)).reason, 'uncommitted-changes');
    fs.rmSync(path.join(wt, 'wip.txt'));

    git(wt, 'checkout', '-q', '--detach');
    assert.equal(
      (await manager(main, { root: path.join(tmp, 'shared-wt') }).reap(4))
        .reason,
      'detached-head',
    );
    git(wt, 'checkout', '-q', 'story-4');

    const argv1 = process.argv[1];
    process.argv[1] = path.join(wt, 'script.js');
    try {
      assert.equal((await wm.reap(4)).reason, 'running-from-target-tree');
    } finally {
      process.argv[1] = argv1;
    }
    await assert.rejects(() => wm.reap(4, { force: true }), /not permitted/);
    assert.ok(fs.existsSync(wt));
  });

  it('sees an untracked file under status.showUntrackedFiles=no', async () => {
    const { tmp, main } = makeProject();
    const wm = manager(main, { root: path.join(tmp, 'shared-wt') });
    const { path: wt } = await wm.ensure(4, 'story-4');
    git(main, 'config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(wt, 'wip.txt'), 'x');
    assert.equal((await wm.reap(4)).reason, 'uncommitted-changes');
    assert.ok(fs.existsSync(path.join(wt, 'wip.txt')));
  });
});

describe('discovery by branch', () => {
  it('reuses, locates and reaps the checkout on story-<id> at any managed path', async () => {
    const { main } = makeProject();
    const odd = hostTree(
      main,
      path.join(main, '.worktrees', 'odd-5'),
      '-b',
      'story-5',
    );
    writeOwnership(odd, { owner: 'mandrel', storyId: 5 });
    const wm = manager(main);

    const ensured = await wm.ensure(5, 'story-5');
    assert.equal(real(ensured.path), real(odd));
    assert.equal(ensured.source, 'registered');
    assert.equal(registered(main).length, 2, 'no second worktree');
    assert.equal(
      real(existingWorktreePath({ cwd: main, storyId: 5 })),
      real(odd),
    );
    const probe = probeBranch({ cwd: main, storyBranch: 'story-5' });
    assert.equal(real(probe.worktreePath), real(odd));

    assert.equal((await wm.reap(5)).removed, true);
    assert.equal(fs.existsSync(odd), false);
  });

  it('operates on a host-placed checkout but never removes it', async () => {
    const { tmp, main } = makeProject();
    const odd = hostTree(main, path.join(tmp, 'codex', 'abc'), '-b', 'story-6');
    const wm = manager(main);
    assert.equal(real((await wm.ensure(6, 'story-6')).path), real(odd));
    const reaped = await wm.reap(6);
    assert.deepEqual([reaped.removed, reaped.reason], [false, 'host-owned']);
    assert.ok(fs.existsSync(odd));
  });
});

describe('in-place adoption at init', () => {
  it('adopts a clean detached linked worktree at the base tip', async () => {
    const { tmp, main } = makeProject();
    const host = hostTree(main, path.join(tmp, 'codex', 'wt'), '--detach');
    const res = await provision(main, 7, { sessionCwd: host });

    assert.equal(real(res.workCwd), real(host));
    assert.equal(res.worktreeOwner, 'host');
    assert.equal(res.worktreeSource, 'adopted');
    assert.equal(res.worktreeCreated, false);
    assert.equal(git(host, 'branch', '--show-current'), 'story-7');
    assert.equal(registered(main).length, 2, 'no other worktree');
    assert.ok(fs.existsSync(path.join(host, '.husky', '_', 'pre-commit')));
    assert.ok(fs.existsSync(path.join(host, '.env')));
    assert.equal(readOwnership(host).owner, 'host');
    assert.equal(git(host, 'status', '--porcelain'), '');
  });

  const declines = {
    'the main checkout': ({ main }) => main,
    'a dirty checkout': ({ tmp, main }) => {
      const wt = hostTree(main, path.join(tmp, 'h', 'dirty'), '--detach');
      fs.writeFileSync(path.join(wt, 'wip.txt'), 'x');
      return wt;
    },
    'a commit off the base branch': ({ tmp, main }) => {
      const wt = hostTree(main, path.join(tmp, 'h', 'ahead'), '--detach');
      git(wt, 'commit', '-q', '--allow-empty', '-m', 'ahead');
      return wt;
    },
    'another story branch': ({ tmp, main }) =>
      hostTree(main, path.join(tmp, 'h', 'other'), '-b', 'story-99'),
  };
  for (const [name, session] of Object.entries(declines)) {
    it(`declines ${name} and creates a managed worktree instead`, async () => {
      const project = makeProject();
      const sessionCwd = session(project);
      const res = await provision(project.main, 8, { sessionCwd });
      assert.equal(res.worktreeSource, 'created');
      assert.equal(res.worktreeOwner, 'mandrel');
      assert.equal(
        res.workCwd,
        path.join(project.main, '.worktrees', 'story-8'),
      );
    });
  }

  it('honours MANDREL_WORKTREE_PATH, and fails closed when it cannot be adopted', async () => {
    const { tmp, main } = makeProject();
    const named = hostTree(main, path.join(tmp, 'named'), '--detach');
    const env = { MANDREL_WORKTREE_PATH: named };
    const res = await provision(main, 9, { sessionCwd: main, env });
    assert.equal(real(res.workCwd), real(named));

    const dirty = hostTree(main, path.join(tmp, 'dirty'), '--detach');
    fs.writeFileSync(path.join(dirty, 'wip.txt'), 'x');
    const before = registered(main);
    await assert.rejects(
      () => provision(main, 10, { env: { MANDREL_WORKTREE_PATH: dirty } }),
      /MANDREL_WORKTREE_PATH=.*has uncommitted changes/,
    );
    assert.deepEqual(registered(main), before, 'nothing created');
  });

  it('resolves a relative root against the main checkout from inside a linked worktree', async () => {
    const { main } = makeProject();
    const linked = hostTree(
      main,
      path.join(main, '.claude', 'worktrees', 'x'),
      '-b',
      'story-98',
    );
    const res = await provision(main, 11, { cwd: linked, sessionCwd: linked });
    assert.equal(res.workCwd, path.join(main, '.worktrees', 'story-11'));
  });
});

describe('ownership', () => {
  it('treats an unmarked tree at its managed or legacy path as Mandrel-owned', () => {
    const { tmp, main } = makeProject();
    const managed = { root: path.join(main, '.worktrees'), external: false };
    const legacy = hostTree(
      main,
      path.join(main, '.worktrees', 'story-12'),
      '-b',
      'story-12',
    );
    const elsewhere = hostTree(
      main,
      path.join(tmp, 'x', 'story-13'),
      '-b',
      'story-13',
    );
    const opts = { mainRoot: main, managed };
    assert.equal(
      worktreeOwner({ path: legacy, branch: 'story-12' }, opts),
      'mandrel',
    );
    const external = { root: path.join(tmp, 'ext'), external: true };
    assert.equal(
      worktreeOwner(
        { path: legacy, branch: 'story-12' },
        { ...opts, managed: external },
      ),
      'mandrel',
    );
    assert.equal(
      worktreeOwner({ path: elsewhere, branch: 'story-13' }, opts),
      'host',
    );
  });
});

describe('every removal path leaves a host-owned worktree', () => {
  async function fleet() {
    const { tmp, main } = makeProject();
    const root = path.join(tmp, 'shared-wt');
    const config = { delivery: { worktreeIsolation: { root } } };
    const ours = (await manager(main, { root }).ensure(20, 'story-20')).path;
    const host = hostTree(main, path.join(tmp, 'codex', 'h'), '--detach');
    await provision(main, 21, { sessionCwd: host });
    return { main, root, config, ours, host };
  }

  function assertHostKept({ main, host }) {
    assert.ok(fs.existsSync(host));
    assert.ok(registered(main).includes(real(host)));
  }

  it('the boot sweep', async () => {
    const f = await fleet();
    const out = await sweepStaleStoryWorktrees({
      provider: {
        getTicket: async (id) => ({ id, state: 'closed', labels: [] }),
      },
      repoRoot: f.main,
      config: f.config,
      env: {},
      logger: SILENT,
    });
    assert.deepEqual(
      out.reaped.map((r) => r.storyId),
      [20],
    );
    assert.deepEqual(
      out.skipped.map((s) => [s.storyId, s.reason]),
      [[21, 'host-owned']],
    );
    assertHostKept(f);
  });

  it('clean-worktrees --execute', async () => {
    const f = await fleet();
    const out = await runCleanWorktrees({
      cwd: f.main,
      config: f.config,
      env: {},
      execute: true,
      yes: true,
      getTicket: async (id) => ({ id, state: 'closed', labels: [] }),
      prLookup: () => [],
      processCwds: [],
      sizeOf: () => 1,
      logger: SILENT,
    });
    const byPath = Object.fromEntries(out.entries.map((e) => [e.path, e]));
    assert.equal(byPath[real(f.host)].reason, 'host-owned');
    assert.equal(byPath[canonical(f.ours)].action, 'removed');
    assertHostKept(f);
  });

  it('clean-worktrees never sweeps another clone sharing the external root', async () => {
    const f = await fleet();
    const other = path.join(f.root, 'app', 'story-77');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(
      path.join(other, '.git'),
      'gitdir: /elsewhere/.git/worktrees/x\n',
    );
    const out = await runCleanWorktrees({
      cwd: f.main,
      config: f.config,
      env: {},
      getTicket: async (id) => ({ id, state: 'open', labels: [] }),
      prLookup: () => [],
      processCwds: [],
      sizeOf: () => 1,
    });
    assert.equal(
      out.entries.some((e) => e.path === canonical(other)),
      false,
    );
  });

  it('the clean-git merged-branch reap', async () => {
    const f = await fleet();
    const out = executeCleanup({
      candidates: [
        {
          branch: 'story-21',
          hasWorktree: true,
          worktreePath: f.host,
          localExists: true,
        },
      ],
      cwd: f.main,
      remote: false,
      logger: SILENT,
    });
    assert.deepEqual(out.worktrees, [
      { path: f.host, ok: false, skipped: true, reason: 'host-owned' },
    ]);
    assertHostKept(f);
    assert.equal(git(f.host, 'branch', '--show-current'), 'story-21');
  });
});

describe('after a Story lands', () => {
  it('detaches a clean adopted checkout at the base tip so the branch can go', async () => {
    const { tmp, main } = makeProject();
    const host = hostTree(main, path.join(tmp, 'codex', 'h'), '--detach');
    await provision(main, 30, { sessionCwd: host });
    const out = await reapWorktreePhase({
      cwd: main,
      storyId: 30,
      baseBranch: 'main',
      worktreePath: host,
      wtIsolation: {},
      progress: () => {},
    });
    assert.deepEqual(out, {
      removed: false,
      skipped: true,
      reason: 'host-owned',
    });
    assert.ok(fs.existsSync(host));
    assert.equal(git(host, 'branch', '--show-current'), '');
    assert.equal(
      git(host, 'rev-parse', 'HEAD'),
      git(main, 'rev-parse', 'main'),
    );
    git(main, 'branch', '-D', 'story-30');
  });

  it('leaves a dirty adopted checkout on its branch and reports it', async () => {
    const { tmp, main } = makeProject();
    const host = hostTree(main, path.join(tmp, 'codex', 'h'), '--detach');
    await provision(main, 31, { sessionCwd: host });
    fs.writeFileSync(path.join(host, 'wip.txt'), 'x');
    const out = await reapWorktreePhase({
      cwd: main,
      storyId: 31,
      baseBranch: 'main',
      worktreePath: host,
      wtIsolation: {},
      progress: () => {},
    });
    assert.deepEqual(out, {
      removed: false,
      skipped: false,
      reason: 'uncommitted-changes',
    });
    assert.equal(git(host, 'branch', '--show-current'), 'story-31');
    assert.ok(fs.existsSync(path.join(host, 'wip.txt')));
  });
});

function canonical(p) {
  return fs.realpathSync.native(path.dirname(p)) + path.sep + path.basename(p);
}
