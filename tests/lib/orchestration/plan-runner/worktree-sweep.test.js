import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as realGit from '../../../../.agents/scripts/lib/git-utils.js';
import { sweepStaleStoryWorktrees } from '../../../../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import {
  manifestPath,
  readManifest,
  recordPendingCleanup,
} from '../../../../.agents/scripts/lib/worktree/lifecycle/pending-cleanup.js';
import { makeGitRepo, runGit } from '../../../fixtures/git-fixture.js';
import { MockProvider } from '../../../fixtures/mock-provider.js';

const REPO = '/repo';

function porcelain(paths) {
  return paths
    .map((p, i) =>
      [
        `worktree ${p}`,
        `HEAD abc${i}`,
        `branch refs/heads/${p.split(/[\\/]/).pop()}`,
      ].join('\n'),
    )
    .join('\n\n');
}

function makeFakeGit({ listStdout, removeResponses = {} }) {
  const calls = [];
  return {
    calls,
    gitSpawn: (_cwd, ...args) => {
      calls.push(args);
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { status: 0, stdout: listStdout, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        const path = args[args.length - 1];
        const resp = removeResponses[path] ?? {
          status: 0,
          stdout: '',
          stderr: '',
        };
        return resp;
      }
      if (args[0] === 'worktree' && args[1] === 'prune') {
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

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

test('sweepStaleStoryWorktrees: removes worktrees for agent::done stories through the reap seam', async () => {
  const provider = new MockProvider({
    tickets: {
      100: {
        id: 100,
        title: 'S100',
        labels: ['type::story', 'agent::done'],
        state: 'closed',
      },
      200: {
        id: 200,
        title: 'S200',
        labels: ['type::story', 'agent::executing'],
        state: 'open',
      },
    },
  });
  const listStdout = porcelain([
    '/repo/.worktrees/story-100',
    '/repo/.worktrees/story-200',
  ]);
  const git = makeFakeGit({ listStdout });
  const { logger } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.equal(result.reaped.length, 1);
  assert.equal(result.reaped[0].storyId, 100);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].storyId, 200);
  assert.equal(result.skipped[0].reason, 'story-open');

  const removeCalls = git.calls.filter(
    (a) => a[0] === 'worktree' && a[1] === 'remove',
  );
  assert.equal(removeCalls.length, 1);
  assert.ok(removeCalls[0].includes('/repo/.worktrees/story-100'));
  // Branches belong to the merged-branch sweep, never to this one.
  assert.equal(
    git.calls.some((a) => a[0] === 'branch' || a[0] === 'push'),
    false,
  );
});

test('sweepStaleStoryWorktrees: never removes the tree the running process uses', async () => {
  const provider = new MockProvider({
    tickets: {
      700: {
        id: 700,
        title: 'S700',
        labels: ['type::story', 'agent::done'],
        state: 'closed',
      },
    },
  });
  const git = makeFakeGit({
    listStdout: porcelain(['/repo/.worktrees/story-700']),
  });
  const { logger, sink } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
    runningPaths: ['/repo/.worktrees/story-700/.agents/scripts/boot-sweep.js'],
  });

  assert.equal(result.reaped.length, 0);
  assert.deepEqual(result.skipped, [
    {
      storyId: 700,
      path: '/repo/.worktrees/story-700',
      reason: 'running-from-target-tree',
    },
  ]);
  assert.equal(
    git.calls.some((a) => a[0] === 'worktree' && a[1] === 'remove'),
    false,
  );
  assert.ok(sink.warn.some((m) => m.includes('running process')));
});

test('sweepStaleStoryWorktrees: leaves a host-owned Story checkout in place, reporting it', async () => {
  const provider = new MockProvider({
    tickets: {
      7: { id: 7, title: 'S7', labels: ['agent::done'], state: 'closed' },
    },
  });
  const git = makeFakeGit({
    listStdout: porcelain(['/repo/.claude/worktrees/story-7']),
  });
  const { logger } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.deepEqual(result.reaped, []);
  assert.deepEqual(result.skipped, [
    {
      storyId: 7,
      path: '/repo/.claude/worktrees/story-7',
      reason: 'host-owned',
    },
  ]);
  assert.equal(
    git.calls.some((a) => a[0] === 'worktree' && a[1] === 'remove'),
    false,
  );
});

test('sweepStaleStoryWorktrees: drops the registration of a closed Story tree already gone from disk', async () => {
  const provider = new MockProvider({
    tickets: {
      300: { id: 300, title: 'S300', labels: ['type::story'], state: 'closed' },
    },
  });
  const git = makeFakeGit({
    listStdout: porcelain(['/repo/.worktrees/story-300']),
  });
  const { logger } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.equal(result.reaped.length, 1);
  assert.equal(result.reaped[0].storyId, 300);
});

test('sweepStaleStoryWorktrees: leaves non-story worktrees alone', async () => {
  const provider = new MockProvider({ tickets: {} });
  const git = makeFakeGit({
    listStdout: porcelain(['/repo', '/repo/.worktrees/hotfix-42']),
  });
  const { logger } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.equal(result.reaped.length, 0);
  assert.equal(result.skipped.length, 0);
  const removeCalls = git.calls.filter(
    (a) => a[0] === 'worktree' && a[1] === 'remove',
  );
  assert.equal(removeCalls.length, 0);
});

test('sweepStaleStoryWorktrees: skips when provider.getTicket throws and logs the reason', async () => {
  const provider = new MockProvider({ tickets: {} });
  provider.getTicket = async () => {
    throw new Error('network boom');
  };
  const git = makeFakeGit({
    listStdout: porcelain(['/repo/.worktrees/story-999']),
  });
  const { logger, sink } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.equal(result.reaped.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /provider-error: network boom/);
  assert.ok(sink.warn.some((m) => m.includes('network boom')));
});

test('sweepStaleStoryWorktrees: surfaces remove failures in skipped, keeps going', async () => {
  const tmp = makeTempDir('sweep-remove-fail-');
  const wtRoot = path.join(tmp, '.worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  const stuck = path.join(wtRoot, 'story-500');
  const freed = path.join(wtRoot, 'story-501');
  try {
    const provider = new MockProvider({
      tickets: {
        500: {
          id: 500,
          title: 'S500',
          labels: ['type::story', 'agent::done'],
          state: 'closed',
        },
        501: {
          id: 501,
          title: 'S501',
          labels: ['type::story', 'agent::done'],
          state: 'closed',
        },
      },
    });
    const git = makeFakeGit({
      listStdout: porcelain([stuck, freed]),
      removeResponses: {
        [stuck]: { status: 1, stdout: '', stderr: 'sharing violation' },
      },
    });
    const { logger } = quietLogger();

    const result = await sweepStaleStoryWorktrees({
      provider,
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      logger,
      sleepFn: () => {},
      fsRm: async (target) => {
        if (target === stuck) throw new Error('EBUSY: sharing violation');
      },
    });

    assert.equal(result.reaped.length, 1);
    assert.equal(result.reaped[0].storyId, 501);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].storyId, 500);
    assert.match(
      result.skipped[0].reason,
      /remove-failed: .*sharing violation/,
    );
    // The seam hands the stuck tree to the pending-cleanup ledger.
    assert.deepEqual(
      readManifest(wtRoot).map((e) => e.storyId),
      [500],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sweepStaleStoryWorktrees: returns empty result when git worktree list fails', async () => {
  const provider = new MockProvider({ tickets: {} });
  const calls = [];
  const git = {
    calls,
    gitSpawn: (_cwd, ...args) => {
      calls.push(args);
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { status: 128, stdout: '', stderr: 'not a git repo' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  const { logger, sink } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.deepEqual(result, { reaped: [], skipped: [] });
  assert.ok(sink.warn.some((m) => m.includes('git worktree list failed')));
});

test('sweepStaleStoryWorktrees: throws when provider is missing', async () => {
  await assert.rejects(
    () => sweepStaleStoryWorktrees({ repoRoot: REPO }),
    /provider with getTicket/,
  );
});

test('sweepStaleStoryWorktrees: throws when repoRoot is missing', async () => {
  await assert.rejects(
    () =>
      sweepStaleStoryWorktrees({ provider: new MockProvider({ tickets: {} }) }),
    /repoRoot is required/,
  );
});

test('sweepStaleStoryWorktrees: provider reads fan out at concurrency=8', async () => {
  const N = 10;
  const LATENCY_MS = 80;
  const ids = Array.from({ length: N }, (_, i) => 1000 + i);

  const tickets = {};
  for (const id of ids) {
    tickets[id] = {
      id,
      title: `S${id}`,
      labels: ['type::story', 'agent::executing'],
      state: 'open',
    };
  }
  const provider = new MockProvider({ tickets });
  const baseGet = provider.getTicket.bind(provider);
  let inFlight = 0;
  let peakInFlight = 0;
  provider.getTicket = async (id) => {
    inFlight++;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    try {
      await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
      return baseGet(id);
    } finally {
      inFlight--;
    }
  };

  const git = makeFakeGit({
    listStdout: porcelain(ids.map((id) => `/repo/.worktrees/story-${id}`)),
  });
  const { logger } = quietLogger();

  const result = await sweepStaleStoryWorktrees({
    provider,
    repoRoot: REPO,
    git,
    logger,
  });

  assert.equal(result.reaped.length, 0);
  assert.equal(result.skipped.length, N);

  // The fan-out is proven by the in-flight peak, not a wall-clock bound a
  // loaded host can blow: 10 reads at concurrency 8 peak at exactly 8.
  assert.equal(peakInFlight, 8, `expected peakInFlight 8, got ${peakInFlight}`);
});

test('sweepStaleStoryWorktrees: drains the pending-cleanup manifest when Stage 1 retry succeeds', async () => {
  const tmp = makeTempDir('sweep-drain-');
  const wtRoot = path.join(tmp, '.worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  try {
    recordPendingCleanup(wtRoot, {
      storyId: 808,
      branch: 'story-808',
      path: path.join(wtRoot, 'story-808'),
    });

    const provider = new MockProvider({ tickets: {} });
    const git = makeFakeGit({ listStdout: porcelain([tmp]) });
    const { logger } = quietLogger();

    const result = await sweepStaleStoryWorktrees({
      provider,
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: async () => {
        // Lock cleared — fs.rm now succeeds.
      },
      logger,
    });

    assert.deepEqual(result.drainedPending, [808]);
    assert.deepEqual(result.persistentPending, []);
    assert.deepEqual(result.stillPending, []);
    assert.equal(fs.existsSync(manifestPath(wtRoot)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sweepStaleStoryWorktrees: keeps stuck manifest entry and logs persistent-lock after MAX_SWEEP_ATTEMPTS', async () => {
  const tmp = makeTempDir('sweep-stuck-');
  const wtRoot = path.join(tmp, '.worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  try {
    recordPendingCleanup(wtRoot, {
      storyId: 909,
      branch: 'story-909',
      path: path.join(wtRoot, 'story-909'),
    });
    fs.mkdirSync(path.join(wtRoot, 'story-909'), { recursive: true });
    const manifest = readManifest(wtRoot);
    manifest[0].attempts = 2;
    fs.writeFileSync(
      manifestPath(wtRoot),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    const provider = new MockProvider({ tickets: {} });
    const git = makeFakeGit({ listStdout: porcelain([tmp]) });
    const { logger, sink } = quietLogger();

    const result = await sweepStaleStoryWorktrees({
      provider,
      repoRoot: tmp,
      worktreeRoot: wtRoot,
      git,
      fsRm: async () => {
        const err = new Error('EBUSY: still locked');
        err.code = 'EBUSY';
        throw err;
      },
      logger,
    });

    assert.deepEqual(result.drainedPending, []);
    assert.deepEqual(result.persistentPending, [909]);
    assert.ok(
      sink.error.some((m) => m.includes('persistent-lock')),
      'expected OPERATOR ACTION REQUIRED: persistent-lock log',
    );
    // The holder hunt that ends in `taskkill` always logs; it must never run.
    assert.deepEqual(
      sink.warn.filter((m) => m.includes('force-drain')),
      [],
    );
    const post = readManifest(wtRoot);
    assert.equal(post.length, 1);
    assert.equal(post[0].attempts, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sweepStaleStoryWorktrees: keeps a landed Story worktree the operator locked, until it is unlocked', async () => {
  const repo = fs.realpathSync.native(makeGitRepo({ prefix: 'sweep-lock-' }));
  const wtRoot = path.join(repo, '.worktrees');
  const treeOf = (id) => path.join(wtRoot, `story-${id}`);
  const ids = [610, 611];
  try {
    const tickets = {};
    for (const id of ids) {
      tickets[id] = { id, labels: ['agent::done'], state: 'closed' };
      runGit(repo, 'worktree', 'add', '-q', '-b', `story-${id}`, treeOf(id));
      fs.writeFileSync(path.join(treeOf(id), 'notes.txt'), 'only here');
      runGit(repo, 'worktree', 'lock', '--reason', `keep ${id}`, treeOf(id));
    }
    // 611 also has a row from a removal that failed before it was locked.
    recordPendingCleanup(wtRoot, {
      storyId: 611,
      branch: 'story-611',
      path: treeOf(611),
    });
    const rows = readManifest(wtRoot);
    const { logger, sink } = quietLogger();
    const sweep = () =>
      sweepStaleStoryWorktrees({
        provider: new MockProvider({ tickets }),
        repoRoot: repo,
        worktreeRoot: wtRoot,
        git: realGit,
        logger,
      });

    const kept = await sweep();
    assert.deepEqual(kept.reaped, []);
    assert.deepEqual(kept.drainedPending, []);
    assert.deepEqual(
      kept.keptPending.map((r) => r.storyId),
      [611],
    );
    for (const id of ids) {
      const { reason } = kept.skipped.find((s) => s.storyId === id);
      assert.match(reason, new RegExp(`^locked .*\\(reason: keep ${id}\\)`));
      assert.match(reason, new RegExp(`git worktree unlock ".*story-${id}"`));
      assert.ok(sink.warn.some((m) => m.includes(`keep ${id}`)));
      assert.equal(fs.existsSync(path.join(treeOf(id), 'notes.txt')), true);
    }
    assert.deepEqual(readManifest(wtRoot), rows);

    for (const id of ids) runGit(repo, 'worktree', 'unlock', treeOf(id));
    const gone = await sweep();
    assert.deepEqual(gone.drainedPending, [611]);
    assert.deepEqual(
      gone.reaped.map((r) => r.storyId),
      [610],
    );
    assert.deepEqual(
      ids.map((id) => fs.existsSync(treeOf(id))),
      [false, false],
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('sweepStaleStoryWorktrees: reports a worktree locked just before its removal as locked, not failed', async () => {
  const wtPath = '/repo/.worktrees/story-620';
  const listed = porcelain([wtPath]);
  let lists = 0;
  const git = {
    gitSpawn: (_cwd, ...args) => {
      if (args[1] !== 'list') return { status: 0, stdout: '', stderr: '' };
      lists += 1;
      // The sweep's own listing and its first look still see it unlocked.
      const stdout = lists > 2 ? `${listed}\nlocked` : listed;
      return { status: 0, stdout, stderr: '' };
    },
  };
  const result = await sweepStaleStoryWorktrees({
    provider: new MockProvider({
      tickets: { 620: { id: 620, labels: ['agent::done'], state: 'closed' } },
    }),
    repoRoot: REPO,
    git,
    logger: quietLogger().logger,
  });
  assert.deepEqual(result.reaped, []);
  assert.match(result.skipped[0].reason, /^locked with git worktree lock/);
});
