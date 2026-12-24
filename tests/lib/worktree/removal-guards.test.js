import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { runCleanWorktrees } from '../../../.agents/scripts/clean-worktrees.js';
import * as git from '../../../.agents/scripts/lib/git-utils.js';
import { sweepStaleStoryWorktrees } from '../../../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { canonicalPath } from '../../../.agents/scripts/lib/worktree/canonical-path.js';
import { writeOwnership } from '../../../.agents/scripts/lib/worktree/ownership.js';
import {
  dirtyReason,
  listProcessCwds,
  liveProcessReason,
  storyStanding,
  unpushedReason,
} from '../../../.agents/scripts/lib/worktree/removal-guards.js';
import { makeGitRepo, seedGitIdentity } from '../../fixtures/git-fixture.js';

const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function run(cwd, ...args) {
  const res = git.gitSpawn(cwd, ...args);
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

function pushedRepo() {
  const repo = fs.realpathSync.native(makeGitRepo({ prefix: 'guards-' }));
  const remote = makeTempDir('guards-remote-');
  tmpDirs.push(repo, remote);
  run(remote, 'init', '-q', '--bare');
  run(repo, 'remote', 'add', 'origin', remote);
  run(repo, 'push', '-q', 'origin', 'main');
  const rec = { path: repo, head: run(repo, 'rev-parse', 'HEAD') };
  return { repo, rec };
}

describe('dirtyReason and unpushedReason', () => {
  it('pass a clean tree whose commit a remote holds', () => {
    const { rec } = pushedRepo();
    assert.equal(dirtyReason(rec, git), null);
    assert.equal(unpushedReason(rec, git), null);
  });

  it('trip on an uncommitted file, tracked or not, whatever status is told to show', () => {
    const { repo, rec } = pushedRepo();
    fs.writeFileSync(path.join(repo, 'wip.txt'), 'x');
    assert.equal(dirtyReason(rec, git), 'dirty-tree');
    run(repo, 'config', 'status.showUntrackedFiles', 'no');
    assert.equal(dirtyReason(rec, git), 'dirty-tree');
  });

  it('trip on a commit no remote holds, or a record without a commit', () => {
    const { repo, rec } = pushedRepo();
    run(repo, 'remote', 'remove', 'origin');
    assert.equal(unpushedReason(rec, git), 'unpushed-commits');
    assert.equal(
      unpushedReason({ ...rec, head: null }, git),
      'unpushed-commits',
    );
  });

  it('trip when git cannot answer', () => {
    const failing = { gitSpawn: () => ({ status: 128, stdout: '' }) };
    const rec = { path: '/r/wt', head: 'abc' };
    assert.equal(dirtyReason(rec, failing), 'dirty-tree');
    assert.equal(unpushedReason(rec, failing), 'unpushed-commits');
  });
});

describe('storyStanding', () => {
  it('reads agent::done as done, whatever the issue state', () => {
    for (const state of ['open', 'closed']) {
      const ticket = { state, labels: ['type::story', 'agent::done'] };
      assert.equal(storyStanding(ticket), 'done');
    }
  });

  it('keeps a closed Story apart from a done one', () => {
    assert.equal(storyStanding({ state: 'closed', labels: [] }), 'closed');
    assert.equal(storyStanding({ state: 'closed' }), 'closed');
  });

  it('reads an open or missing ticket as open', () => {
    const ticket = { state: 'open', labels: ['agent::executing'] };
    assert.equal(storyStanding(ticket), 'open');
    assert.equal(storyStanding(null), 'open');
    assert.equal(storyStanding(undefined), 'open');
  });
});

const DONE = { state: 'closed', labels: ['agent::done'] };
const DONE_OPEN = { state: 'open', labels: ['agent::done'] };
const CLOSED = { state: 'closed', labels: ['agent::executing'] };
const OPEN = { state: 'open', labels: ['agent::executing'] };
const GO = 'go';

const merged = (headRefOid) => [
  {
    number: 1,
    url: 'https://github.com/o/r/pull/1',
    state: 'MERGED',
    mergedAt: '2026-01-01T00:00:00Z',
    headRefOid,
  },
];

/**
 * One row per Story worktree. `arrange` puts the tree in its state and may
 * return the Story's PR rows (or an Error). `expect` is what both callers
 * answer, or `{ sweep, clean }` where they differ on purpose.
 */
const CASES = [
  { name: 'done, its commit on origin', ticket: DONE, expect: GO },
  {
    name: 'done, its remote branch deleted',
    ticket: DONE,
    arrange: ({ wt, id, commit }) => {
      commit();
      run(wt, 'push', '-q', 'origin', `story-${id}`);
      run(wt, 'push', '-q', 'origin', '--delete', `story-${id}`);
    },
    expect: GO,
  },
  {
    name: 'done, the issue still open, a commit never pushed',
    ticket: DONE_OPEN,
    arrange: ({ commit }) => void commit(),
    expect: GO,
  },
  { name: 'closed, clean and pushed', ticket: CLOSED, expect: GO },
  {
    name: 'closed, a merged PR holds the branch',
    ticket: CLOSED,
    arrange: ({ commit }) => merged(commit()),
    expect: GO,
  },
  {
    name: 'closed, a commit past the merged PR',
    ticket: CLOSED,
    arrange: ({ commit }) => {
      const head = commit();
      commit('later.txt');
      return merged(head);
    },
    expect: 'unpushed-commits',
  },
  {
    name: 'closed, never landed, a commit never pushed',
    ticket: CLOSED,
    arrange: ({ commit }) => void commit(),
    expect: 'unpushed-commits',
  },
  {
    name: 'closed, unpushed, the PR list unreadable',
    ticket: CLOSED,
    arrange: ({ commit }) => {
      commit();
      return new Error('gh boom');
    },
    expect: 'unpushed-commits; pr-lookup-failed: gh boom',
  },
  { name: 'open', ticket: OPEN, expect: 'story-open' },
  {
    name: 'ticket unreadable',
    ticket: new Error('ticket boom'),
    expect: 'provider-error: ticket boom',
  },
  {
    name: 'done, the tree moved to another branch',
    ticket: DONE,
    arrange: ({ wt, commit }) => {
      run(wt, 'checkout', '-q', '-b', 'side-done');
      commit();
    },
    expect: GO,
  },
  {
    name: 'open, the tree moved to another branch',
    ticket: OPEN,
    arrange: ({ wt }) => void run(wt, 'checkout', '-q', '-b', 'side-open'),
    expect: 'story-open',
  },
  {
    name: 'done, detached on a commit its branch holds',
    ticket: DONE,
    arrange: ({ wt, commit }) => {
      commit();
      run(wt, 'checkout', '-q', '--detach');
    },
    expect: GO,
  },
  {
    name: 'done, detached on a commit no ref holds',
    ticket: DONE,
    arrange: ({ wt, commit }) => {
      run(wt, 'checkout', '-q', '--detach');
      commit();
    },
    expect: 'unpushed-commits',
  },
  {
    name: 'done, but the host owns the tree',
    ticket: DONE,
    owner: 'host',
    expect: 'host-owned',
  },
  {
    name: 'done, holding a leftover file',
    ticket: DONE,
    arrange: ({ wt }) => fs.writeFileSync(path.join(wt, 'left.log'), 'x'),
    expect: { sweep: GO, clean: 'dirty-tree' },
  },
  {
    name: 'done, a live process working in it',
    ticket: DONE,
    inUse: true,
    expect: { sweep: GO, clean: 'live-process' },
  },
  {
    name: 'closed, landed by its PR, holding a leftover file',
    ticket: CLOSED,
    arrange: ({ wt, commit }) => {
      const head = commit();
      fs.writeFileSync(path.join(wt, 'left.log'), 'x');
      return merged(head);
    },
    expect: { sweep: GO, clean: 'dirty-tree' },
  },
  {
    name: 'closed, landed by its PR, a live process working in it',
    ticket: CLOSED,
    inUse: true,
    arrange: ({ commit }) => merged(commit()),
    expect: { sweep: GO, clean: 'live-process' },
  },
  {
    name: 'closed, never landed, holding an unsaved file',
    ticket: CLOSED,
    arrange: ({ wt }) => fs.writeFileSync(path.join(wt, 'wip.txt'), 'x'),
    expect: 'dirty-tree',
  },
  {
    name: 'closed, never landed, a live process working in it',
    ticket: CLOSED,
    inUse: true,
    expect: 'live-process',
  },
];

describe('may this Story worktree go — the boot sweep and /clean-worktrees', () => {
  /** One worktree per case, Story ids from 100 up. */
  function arrangeCases() {
    const { repo } = pushedRepo();
    seedGitIdentity(repo);
    const prs = {};
    const rows = CASES.map((c, i) => {
      const id = 100 + i;
      const wt = path.join(repo, '.worktrees', `story-${id}`);
      run(repo, 'worktree', 'add', '-q', '-b', `story-${id}`, wt);
      writeOwnership(wt, { owner: c.owner ?? 'mandrel', storyId: id });
      const commit = (file = 'work.txt') => {
        fs.writeFileSync(path.join(wt, file), `${id}`);
        run(wt, 'add', file);
        run(wt, 'commit', '-q', '-m', `add ${file}`);
        return run(wt, 'rev-parse', 'HEAD');
      };
      prs[`story-${id}`] = c.arrange?.({ wt, id, commit }) ?? [];
      return { ...c, id, wt };
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const getTicket = async (id) => {
      const { ticket } = byId.get(id);
      if (ticket instanceof Error) throw ticket;
      return { id, ...ticket };
    };
    const list = async ([, branch]) => {
      if (prs[branch] instanceof Error) throw prs[branch];
      return prs[branch];
    };
    const inUse = rows.filter((r) => r.inUse).map((r) => r.wt);
    return { repo, rows, getTicket, gh: { pr: { list } }, inUse };
  }

  const silent = { info() {}, warn() {}, error() {} };

  it('agree on every clean, unused tree; only the sweep takes a landed one that is dirty or in use', async () => {
    const { repo, rows, getTicket, gh, inUse } = arrangeCases();

    const cleaned = await runCleanWorktrees({
      cwd: repo,
      config: {},
      env: {},
      getTicket,
      gh,
      processCwds: inUse,
      sizeOf: () => 0,
      logger: silent,
    });
    const swept = await sweepStaleStoryWorktrees({
      repoRoot: repo,
      env: {},
      provider: { getTicket },
      gh,
      listProcessCwdsFn: () => inUse,
      logger: silent,
    });

    const cleanAnswer = ({ wt }) => {
      const entry = cleaned.entries.find((e) => e.path === canonicalPath(wt));
      return entry.class ? GO : entry.reason;
    };
    const sweepAnswer = ({ id }) =>
      swept.reaped.some((r) => r.storyId === id)
        ? GO
        : swept.skipped.find((s) => s.storyId === id).reason;
    for (const row of rows) {
      const want =
        typeof row.expect === 'string'
          ? { sweep: row.expect, clean: row.expect }
          : row.expect;
      assert.deepEqual(
        { sweep: sweepAnswer(row), clean: cleanAnswer(row) },
        want,
        row.name,
      );
      assert.equal(fs.existsSync(row.wt), want.sweep !== GO, row.name);
    }
    for (const { id } of rows) {
      run(repo, 'rev-parse', '--verify', '-q', `refs/heads/story-${id}`);
    }
  });
});

describe('liveProcessReason', () => {
  it('trips on the tree itself and anything below it, never on a sibling', () => {
    const dir = makeTempDir('guards-live-');
    tmpDirs.push(dir);
    const wt = path.join(dir, 'story-1');
    const reason = (cwd) => liveProcessReason(wt, [cwd], process.platform);
    assert.equal(reason(wt), 'live-process');
    assert.equal(reason(path.join(wt, 'src')), 'live-process');
    assert.equal(reason(path.join(dir, 'story-10')), null);
    assert.equal(reason(dir), null);
  });

  it('is skipped where the platform lists no working directories', () => {
    assert.equal(listProcessCwds({ platform: 'win32' }), null);
    assert.equal(liveProcessReason('/wt', null, 'win32'), null);
  });

  it('sees a real process working inside the tree', {
    skip: !['linux', 'darwin'].includes(process.platform),
  }, async () => {
    const dir = makeTempDir('guards-proc-');
    tmpDirs.push(dir);
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)"],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      await new Promise((resolve) => child.stdout.once('data', resolve));
      const seen = liveProcessReason(dir, listProcessCwds(), process.platform);
      assert.equal(seen, 'live-process');
    } finally {
      child.kill();
    }
  });
});

describe('listProcessCwds', () => {
  it('listProcessCwds reads /proc on Linux, lsof on macOS, nothing on Windows', () => {
    const fakeFs = {
      readdirSync: () => ['1', '2', 'self'],
      readlinkSync: (p) => {
        if (p === '/proc/2/cwd') throw new Error('EACCES');
        return '/work/a';
      },
    };
    assert.deepEqual(listProcessCwds({ platform: 'linux', fsImpl: fakeFs }), [
      '/work/a',
    ]);
    const spawn = () => ({ status: 0, stdout: 'p1\nfcwd\nn/work/b\np2\nn/c' });
    assert.deepEqual(listProcessCwds({ platform: 'darwin', spawn }), [
      '/work/b',
      '/c',
    ]);
    assert.equal(
      listProcessCwds({ platform: 'darwin', spawn: () => ({ stdout: '' }) }),
      null,
    );
    const noProc = {
      readdirSync: () => {
        throw new Error('ENOENT');
      },
    };
    assert.equal(listProcessCwds({ platform: 'linux', fsImpl: noProc }), null);
    assert.equal(listProcessCwds({ platform: 'win32' }), null);
  });
});
