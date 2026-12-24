import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  buildSummaryLine,
  runBootSweep,
} from '../../.agents/scripts/boot-sweep.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';
import { sweepStaleStoryWorktrees } from '../../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js';
import {
  acquireSweepLock,
  resolveSweepLockPath,
} from '../../.agents/scripts/lib/single-story-sweep/sweep-lock.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { recordPendingCleanup } from '../../.agents/scripts/lib/worktree/lifecycle/pending-cleanup.js';
import { writeOwnership } from '../../.agents/scripts/lib/worktree/ownership.js';
import { WorktreeManager } from '../../.agents/scripts/lib/worktree-manager.js';
import { makeGitRepo, seedGitIdentity } from '../fixtures/git-fixture.js';

/** Keep the closed-Story worktree sweep (and its lockfile) out of these cases. */
const NO_WORKTREE_SWEEP = {
  worktreeSweepFn: async () => ({ reaped: [], skipped: [] }),
  acquireLockFn: () => ({ acquired: true, release: () => {} }),
};

const CONFIG = {
  project: { baseBranch: 'main', paths: { tempRoot: 'temp' } },
  delivery: { worktreeIsolation: { sweepLockMs: 1234 } },
};

function makeProvider() {
  return { getTicket: async (id) => ({ id, state: 'closed', labels: [] }) };
}

function okEnvelope(extra = {}) {
  return {
    ok: true,
    skipped: false,
    candidates: 0,
    localDeleted: 0,
    remoteDeleted: 0,
    protected: [],
    failures: [],
    ...extra,
  };
}

describe('runBootSweep', () => {
  it('defaults the include glob to story-* and passes a protection ctx', async () => {
    let seen = null;
    await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: (args) => {
        seen = args;
        return okEnvelope();
      },
    });
    assert.deepEqual(seen.include, ['story-*']);
    assert.equal(seen.baseBranch, 'main');
    assert.equal(seen.fastForward, true);
    assert.equal(typeof seen.protectionCtx.getTicket, 'function');
    assert.equal(
      'ghRunner' in seen.protectionCtx,
      false,
      'a candidate carries its merged head, so no check reads a PR',
    );
    // runBootSweep resolves cwd via path.resolve, so the repoRoot it threads
    // into the protection ctx is the platform-absolute form ('/tmp/repo' on
    // POSIX, 'D:\\tmp\\repo' on Windows). Resolve the expected value the same
    // way so the assertion holds cross-platform (Windows Smoke).
    assert.equal(seen.protectionCtx.repoRoot, path.resolve('/tmp/repo'));
    // the shared merged-branch sweep lock, not a boot-sweep
    // private one: `single-story-init.js` reaps the same branches through the
    // same engine and must contend with this run, not run alongside it.
    assert.equal(
      seen.lockPath,
      resolveSweepLockPath({
        cwd: path.resolve('/tmp/repo'),
        tempRoot: 'temp',
      }),
    );
    assert.equal(seen.lockTimeoutMs, 1234);
  });

  it('appends --current to the exclude set', async () => {
    let seen = null;
    await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      current: 'story-999',
      exclude: ['epic/*'],
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: (args) => {
        seen = args;
        return okEnvelope();
      },
    });
    assert.deepEqual(seen.exclude, ['epic/*', 'story-999']);
  });

  it('honours a custom include glob and --no-fast-forward', async () => {
    let seen = null;
    await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      include: ['feat/*'],
      fastForward: false,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: (args) => {
        seen = args;
        return okEnvelope();
      },
    });
    assert.deepEqual(seen.include, ['feat/*']);
    assert.equal(seen.fastForward, false);
  });

  it('swallows a sweep error and returns a skipped envelope (never throws)', async () => {
    const warns = [];
    const result = await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      logger: { warn: (m) => warns.push(m) },
      injectedSweep: () => {
        throw new Error('lock contention');
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.match(result.error, /lock contention/);
    assert.equal(
      warns.some((w) => /sweep threw/.test(w)),
      true,
    );
    assert.deepEqual(result.contentMerged, []);
  });

  it('returns the engine envelope verbatim on success', async () => {
    const envelope = okEnvelope({ localDeleted: 3, remoteDeleted: 3 });
    const result = await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: () => envelope,
    });
    assert.equal(result.localDeleted, 3);
    assert.equal(result.remoteDeleted, 3);
  });

  it('passes the content-merged partition through verbatim (report-only, Story #4396)', async () => {
    const envelope = okEnvelope({
      contentMerged: [{ branch: 'story-42', worktreePath: null }],
    });
    const result = await runBootSweep({
      cwd: '/tmp/repo',
      ...NO_WORKTREE_SWEEP,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: () => envelope,
    });
    assert.deepEqual(result.contentMerged, [
      { branch: 'story-42', worktreePath: null },
    ]);
  });
});

describe('buildSummaryLine (Story #4396)', () => {
  it('keeps the pre-Story #4396 line byte-identical on a zero contentMerged count', () => {
    const line = buildSummaryLine({
      localDeleted: 0,
      remoteDeleted: 0,
      protected: [],
      contentMerged: [],
    });
    assert.equal(line, '[boot-sweep] reaped 0 local + 0 remote; protected 0.');
  });

  it('omits the contentMerged clause when the field is absent entirely', () => {
    const line = buildSummaryLine({ localDeleted: 2, remoteDeleted: 2 });
    assert.equal(line, '[boot-sweep] reaped 2 local + 2 remote; protected 0.');
  });

  it('appends a routing hint with the count when contentMerged is nonzero', () => {
    const line = buildSummaryLine({
      localDeleted: 1,
      remoteDeleted: 1,
      protected: [],
      contentMerged: [
        { branch: 'story-42', worktreePath: null },
        { branch: 'story-43', worktreePath: null },
      ],
    });
    assert.equal(
      line,
      '[boot-sweep] reaped 1 local + 1 remote; protected 0; 2 content-merged branch(es) left for /clean-git.',
    );
  });
});

describe('boot-sweep — one lock per checkout (Story #5112)', () => {
  const tmpDirs = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      try {
        fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  it('reports skipped/lock-contended while another sweep holds the lock', async () => {
    const root = makeTempDir('boot-sweep-lock-');
    tmpDirs.push(root);

    // Stand in for another run's in-flight sweep: it resolves the very same
    // path through the shared helper.
    const held = acquireSweepLock({
      lockPath: resolveSweepLockPath({ cwd: root, tempRoot: 'temp' }),
      timeoutMs: 60_000,
      ownerId: 'other-sweep',
    });
    assert.equal(held.acquired, true);

    // No injectedSweep: the real engine runs, hits the lock and short-circuits
    // before it can touch git.
    const result = await runBootSweep({
      cwd: root,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      purgeFn: async () => ({ purged: [] }),
      logger: { info: () => {}, warn: () => {} },
    });

    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'lock-contended');
    assert.equal(result.ok, true, 'contention never fails the host');
    assert.equal(result.localDeleted, 0);
    assert.equal(result.remoteDeleted, 0);
    assert.equal(
      result.worktreeSweep.reason,
      'lock-contended',
      'the worktree sweep contends on the same lock',
    );
    assert.deepEqual(result.worktreeSweep.reaped, []);

    held.release();
  });

  it('acquires and completes once the other sweep releases', async () => {
    const root = makeTempDir('boot-sweep-lock-');
    tmpDirs.push(root);
    const lockPath = resolveSweepLockPath({ cwd: root, tempRoot: 'temp' });

    const held = acquireSweepLock({ lockPath, ownerId: 'other-sweep' });
    assert.equal(held.acquired, true);
    held.release();

    let seenLockPath = null;
    const result = await runBootSweep({
      cwd: root,
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      purgeFn: async () => ({ purged: [] }),
      injectedSweep: (args) => {
        seenLockPath = args.lockPath;
        return okEnvelope();
      },
    });

    assert.equal(seenLockPath, lockPath);
    assert.equal(result.skipped, false);
  });
});

describe('boot-sweep — closed-Story worktree sweep (Story #5460)', () => {
  const tmpDirs = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      try {
        fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  function addStoryWorktree(repo, id) {
    const wt = path.join(repo, '.worktrees', `story-${id}`);
    const res = gitSpawn(repo, 'worktree', 'add', '-b', `story-${id}`, wt);
    assert.equal(res.status, 0, res.stderr);
    return wt;
  }

  it('removes a closed Story worktree; keeps an open one and the running one', async () => {
    const repo = fs.realpathSync.native(
      makeGitRepo({ prefix: 'boot-wt-sweep-' }),
    );
    const aliasRoot = makeTempDir('boot-wt-alias-');
    tmpDirs.push(repo, aliasRoot);
    const closed = addStoryWorktree(repo, 11);
    const open = addStoryWorktree(repo, 12);
    const running = addStoryWorktree(repo, 13);
    // Residue in a done Story's tree is noise, not work: it goes too.
    fs.writeFileSync(path.join(closed, 'residue.log'), 'x');
    // The running process names its tree by another spelling (a junction /
    // symlink here; an 8.3 short name on Windows runners): the guard must
    // still recognise it.
    const alias = path.join(aliasRoot, 'running-alias');
    fs.symlinkSync(running, alias, 'junction');

    const tickets = {
      11: { id: 11, state: 'closed', labels: ['agent::done'] },
      12: { id: 12, state: 'open', labels: ['agent::executing'] },
      13: { id: 13, state: 'closed', labels: ['agent::done'] },
    };
    const result = await runBootSweep({
      cwd: repo,
      injectedConfig: CONFIG,
      injectedProvider: { getTicket: async (id) => tickets[id] },
      injectedSweep: () => okEnvelope(),
      purgeFn: async () => ({ purged: [] }),
      logger: { info: () => {}, warn: () => {} },
      // Stand in for "this process was loaded from story-13".
      worktreeSweepFn: (args) =>
        sweepStaleStoryWorktrees({
          ...args,
          runningPaths: [path.join(alias, 'index.js')],
        }),
    });

    assert.equal(result.worktreeSweep.ok, true);
    assert.deepEqual(
      result.worktreeSweep.reaped.map((r) => r.storyId),
      [11],
    );
    assert.equal(fs.existsSync(closed), false, 'closed Story tree removed');
    assert.equal(fs.existsSync(open), true, 'open Story tree kept');
    assert.equal(fs.existsSync(running), true, 'running tree kept');
    const reasons = Object.fromEntries(
      result.worktreeSweep.skipped.map((s) => [s.storyId, s.reason]),
    );
    assert.deepEqual(reasons, {
      12: 'story-open',
      13: 'running-from-target-tree',
    });
    const list = gitSpawn(repo, 'worktree', 'list', '--porcelain').stdout;
    assert.equal(list.includes('story-11'), false, 'registration pruned');
    assert.match(buildSummaryLine(result), /removed 1 closed-Story worktree/);
  });

  function git(cwd, ...args) {
    const res = gitSpawn(cwd, ...args);
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout.trim();
  }

  /** A repo with a bare `origin` that already holds `main`. */
  function pushedRepo() {
    const repo = fs.realpathSync.native(
      makeGitRepo({ prefix: 'boot-wt-unlanded-' }),
    );
    const remote = makeTempDir('boot-wt-remote-');
    tmpDirs.push(repo, remote);
    seedGitIdentity(repo);
    git(remote, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main');
    return repo;
  }

  function commitIn(wt, name = 'work.txt') {
    fs.writeFileSync(path.join(wt, name), name);
    git(wt, 'add', name);
    git(wt, 'commit', '-q', '-m', `add ${name}`);
    return git(wt, 'rev-parse', 'HEAD');
  }

  /** `prs` maps a branch to its `gh pr list` rows; an Error is thrown. */
  function fakeGh(prs = {}) {
    const lookups = [];
    const list = async ([, branch]) => {
      lookups.push(branch);
      const rows = prs[branch] ?? [];
      if (rows instanceof Error) throw rows;
      return rows;
    };
    return { lookups, pr: { list } };
  }

  const mergedPr = (headRefOid, number = 1) => ({
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state: 'MERGED',
    mergedAt: '2026-01-01T00:00:00Z',
    headRefOid,
  });

  const CLOSED = { state: 'closed', labels: ['agent::executing'] };

  async function boot(repo, { tickets = {}, gh = fakeGh(), config, ...seams }) {
    const { worktreeSweep } = await runBootSweep({
      cwd: repo,
      injectedConfig: config ?? CONFIG,
      injectedProvider: {
        getTicket: async (id) => {
          const ticket = tickets[id] ?? CLOSED;
          if (ticket instanceof Error) throw ticket;
          return { id, ...ticket };
        },
      },
      injectedSweep: () => okEnvelope(),
      closingReconcileFn: async () => ({ ok: true, reconciled: [] }),
      stalledExecutingFn: async () => ({ ok: true, stalled: [] }),
      purgeFn: async () => ({ purged: [] }),
      logger: { info: () => {}, warn: () => {} },
      worktreeSweepFn: (args) =>
        sweepStaleStoryWorktrees({ ...args, gh, ...seams }),
    });
    assert.equal(worktreeSweep.ok, true, worktreeSweep.error);
    return {
      reaped: worktreeSweep.reaped.map((r) => r.storyId),
      reasons: Object.fromEntries(
        worktreeSweep.skipped.map((s) => [s.storyId, s.reason]),
      ),
    };
  }

  it('keeps a closed Story tree holding an uncommitted file or an unpushed commit', async () => {
    const repo = pushedRepo();
    const dirty = addStoryWorktree(repo, 21);
    const unpushed = addStoryWorktree(repo, 22);
    fs.writeFileSync(path.join(dirty, 'wip.txt'), 'unsaved');
    commitIn(unpushed);

    const out = await boot(repo, {});

    assert.deepEqual(out.reaped, []);
    assert.deepEqual(out.reasons, {
      21: 'dirty-tree',
      22: 'unpushed-commits',
    });
    assert.equal(
      fs.readFileSync(path.join(dirty, 'wip.txt'), 'utf8'),
      'unsaved',
    );
    assert.equal(fs.existsSync(unpushed), true);
  });

  it('keeps a closed Story tree another live process works in', {
    skip: !['linux', 'darwin'].includes(process.platform),
  }, async () => {
    const repo = pushedRepo();
    const wt = addStoryWorktree(repo, 23);
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)"],
      { cwd: wt, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      await new Promise((resolve) => child.stdout.once('data', resolve));
      const out = await boot(repo, {});
      assert.deepEqual(out.reasons, { 23: 'live-process' });
      assert.equal(fs.existsSync(wt), true);
      assert.equal(child.exitCode, null, 'the process is left alone');
    } finally {
      child.kill();
    }
  });

  it('removes a clean, pushed, unused closed Story tree without a PR lookup, leaving its branch', async () => {
    const repo = pushedRepo();
    const wt = addStoryWorktree(repo, 24);
    const gh = fakeGh();
    const out = await boot(repo, { gh });
    assert.deepEqual(out.reaped, [24]);
    assert.equal(fs.existsSync(wt), false);
    assert.deepEqual(gh.lookups, []);
    git(repo, 'rev-parse', '--verify', 'refs/heads/story-24');
  });

  it('removes a dirty tree at agent::done, and one whose merged PR holds the whole branch', async () => {
    const repo = pushedRepo();
    const done = addStoryWorktree(repo, 25);
    const landed = addStoryWorktree(repo, 26);
    fs.writeFileSync(path.join(done, 'residue.log'), 'x');
    const head = commitIn(landed);
    fs.writeFileSync(path.join(landed, 'residue.log'), 'x');
    const gh = fakeGh({ 'story-26': [mergedPr(head)] });

    const out = await boot(repo, {
      gh,
      tickets: { 25: { state: 'open', labels: ['agent::done'] } },
    });

    assert.deepEqual(out.reaped, [25, 26]);
    assert.equal(fs.existsSync(done), false);
    assert.equal(fs.existsSync(landed), false);
    assert.deepEqual(gh.lookups, ['story-26']);
  });

  it('keeps a tree whose merged PR does not cover its commit', async () => {
    const repo = pushedRepo();
    const past = addStoryWorktree(repo, 27);
    const pastHead = commitIn(past);
    commitIn(past, 'after-merge.txt');
    const detached = addStoryWorktree(repo, 28);
    const detachedHead = commitIn(detached);
    writeOwnership(detached, { owner: 'mandrel', storyId: 28 });
    git(detached, 'checkout', '-q', '--detach');
    commitIn(detached, 'off-branch.txt');

    const out = await boot(repo, {
      gh: fakeGh({
        'story-27': [mergedPr(pastHead)],
        'story-28': [mergedPr(detachedHead)],
      }),
    });

    assert.deepEqual(out.reaped, []);
    assert.deepEqual(out.reasons, {
      27: 'unpushed-commits',
      28: 'unpushed-commits',
    });
  });

  it('keeps the tree and says why when the ticket, the PR list or a tip cannot be read', async () => {
    const repo = pushedRepo();
    for (const id of [31, 32, 33]) {
      const wt = addStoryWorktree(repo, id);
      fs.writeFileSync(path.join(wt, 'wip.txt'), 'x');
    }
    const out = await boot(repo, {
      tickets: { 31: new Error('ticket boom') },
      gh: fakeGh({
        'story-32': new Error('gh boom'),
        'story-33': [mergedPr('')],
      }),
    });
    assert.deepEqual(out.reaped, []);
    assert.equal(out.reasons[31], 'provider-error: ticket boom');
    assert.equal(out.reasons[32], 'dirty-tree; pr-lookup-failed: gh boom');
    assert.match(
      out.reasons[33],
      /^dirty-tree; pr-lookup-failed: the head commit of PR #1/,
    );
  });

  it('lists the live processes at most once per sweep, and only when a tree needs it', async () => {
    const repo = pushedRepo();
    let listed = 0;
    const listProcessCwdsFn = () => {
      listed += 1;
      return [];
    };
    fs.writeFileSync(path.join(addStoryWorktree(repo, 34), 'wip.txt'), 'x');
    await boot(repo, { listProcessCwdsFn });
    assert.equal(listed, 0, 'an earlier check already kept the tree');
    addStoryWorktree(repo, 35);
    addStoryWorktree(repo, 36);
    const out = await boot(repo, { listProcessCwdsFn });
    assert.deepEqual(out.reaped, [35, 36]);
    assert.equal(listed, 1);
  });

  it('removes no Story tree and drains nothing under reapOnSuccess: false', async () => {
    const repo = pushedRepo();
    const done = addStoryWorktree(repo, 37);
    const pending = addStoryWorktree(repo, 38);
    recordPendingCleanup(path.join(repo, '.worktrees'), {
      storyId: 38,
      branch: 'story-38',
      path: pending,
    });
    const out = await boot(repo, {
      tickets: { 37: { state: 'closed', labels: ['agent::done'] } },
      config: {
        ...CONFIG,
        delivery: { worktreeIsolation: { reapOnSuccess: false } },
      },
    });
    assert.deepEqual(out.reaped, []);
    assert.deepEqual(out.reasons, {
      37: 'reap-disabled',
      38: 'reap-disabled',
    });
    assert.equal(fs.existsSync(done), true);
    assert.equal(fs.existsSync(pending), true);
  });

  it('spares a Story tree created or reused over a leftover pending-cleanup row, and its branch', async () => {
    const repo = pushedRepo();
    const wtRoot = path.join(repo, '.worktrees');
    const silent = { info() {}, warn() {}, error() {} };
    const manager = () =>
      new WorktreeManager({ repoRoot: repo, logger: silent, env: {} });
    const row = (id) =>
      recordPendingCleanup(wtRoot, {
        storyId: id,
        branch: `story-${id}`,
        path: path.join(wtRoot, `story-${id}`),
        push: false,
      });
    const OPEN = { state: 'open', labels: ['agent::executing'] };
    const tickets = { 41: OPEN, 42: OPEN };

    row(41);
    const created = await manager().ensure(41, 'story-41');
    addStoryWorktree(repo, 42);
    row(42);
    const reused = await manager().ensure(42, 'story-42');
    const heads = [created, reused].map(({ path: wt }) => {
      const head = commitIn(wt);
      fs.writeFileSync(path.join(wt, 'wip.txt'), 'unsaved');
      return head;
    });

    const out = await boot(repo, { tickets });

    assert.deepEqual(out.reasons, { 41: 'story-open', 42: 'story-open' });
    for (const [i, { path: wt }] of [created, reused].entries()) {
      assert.equal(fs.existsSync(path.join(wt, 'wip.txt')), true);
      assert.equal(git(repo, 'rev-parse', `story-${41 + i}`), heads[i]);
    }
  });

  it('degrades a throwing worktree sweep into the envelope; boot never fails', async () => {
    const warns = [];
    const result = await runBootSweep({
      cwd: '/tmp/repo',
      injectedConfig: CONFIG,
      injectedProvider: makeProvider(),
      injectedSweep: () => okEnvelope({ localDeleted: 2 }),
      purgeFn: async () => ({ purged: [] }),
      acquireLockFn: () => ({ acquired: true, release: () => {} }),
      worktreeSweepFn: async () => {
        throw new Error('worktree list exploded');
      },
      logger: { info: () => {}, warn: (m) => warns.push(m) },
    });
    assert.equal(result.ok, true, 'the branch sweep envelope survives');
    assert.equal(result.localDeleted, 2);
    assert.equal(result.worktreeSweep.ok, false);
    assert.match(result.worktreeSweep.error, /worktree list exploded/);
    assert.ok(warns.some((w) => /worktree sweep threw/.test(w)));
  });
});
