// `single-story-init.js` never reaches `runBootSweep`, so its boot runs the
// closed-Story worktree sweep through the same seam (`runWorktreeSweep`):
// same lock, same invariants, plus the Story being initialized is always
// kept. Every case runs against a throwaway fixture repo — never the real
// checkout, whose `.worktrees/` belongs to other sessions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { FetchCache } from '../../.agents/scripts/lib/git/cached-fetch.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';
import { sweepStaleStoryWorktrees } from '../../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js';
import { reportStalledExecuting } from '../../.agents/scripts/lib/single-story-sweep/report-stalled-executing.js';
import {
  readManifest,
  recordPendingCleanup,
} from '../../.agents/scripts/lib/worktree/lifecycle/pending-cleanup.js';
import {
  materializeBaseBranch,
  reapClosedStoryWorktrees,
  reapMergedStoryBranches,
} from '../../.agents/scripts/single-story-init.js';
import { makeGitRepo } from '../fixtures/git-fixture.js';

const CONFIG = {
  project: { baseBranch: 'main', paths: { tempRoot: 'temp' } },
};

const noopBranchSweep = async () => ({});

const tickets = {
  31: { id: 31, state: 'closed', labels: ['agent::done'] },
  32: { id: 32, state: 'open', labels: ['agent::executing'] },
  // The Story being initialized — closed here on purpose, so only the
  // running-tree guard init hands the sweep (never its ticket state)
  // can protect it.
  33: { id: 33, state: 'closed', labels: ['agent::done'] },
};
const provider = { getTicket: async (id) => tickets[id] };

describe('single-story-init — closed-Story worktree sweep (Story #5461)', () => {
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

  function fixtureRepo() {
    const repo = fs.realpathSync.native(
      makeGitRepo({ prefix: 'init-wt-sweep-' }),
    );
    tmpDirs.push(repo);
    const trees = {};
    for (const id of [31, 32, 33]) {
      const wt = path.join(repo, '.worktrees', `story-${id}`);
      const res = gitSpawn(repo, 'worktree', 'add', '-b', `story-${id}`, wt);
      assert.equal(res.status, 0, res.stderr);
      trees[id] = wt;
    }
    return { repo, trees };
  }

  function assertSwept(outcome, trees, repo) {
    assert.equal(outcome.ok, true);
    assert.deepEqual(
      outcome.reaped.map((r) => r.storyId),
      [31],
    );
    assert.equal(fs.existsSync(trees[31]), false, 'closed Story tree removed');
    assert.equal(fs.existsSync(trees[32]), true, 'open Story tree kept');
    assert.equal(fs.existsSync(trees[33]), true, 'initializing Story kept');
    const reasons = Object.fromEntries(
      outcome.skipped.map((s) => [s.storyId, s.reason]),
    );
    assert.deepEqual(reasons, {
      32: 'story-open',
      33: 'running-from-target-tree',
    });
    const list = gitSpawn(repo, 'worktree', 'list', '--porcelain').stdout;
    assert.equal(list.includes('story-31'), false, 'registration pruned');
  }

  it('the init reap removes a closed Story tree, keeping the open one and its own', async () => {
    const { repo, trees } = fixtureRepo();
    const { worktreeSweep } = await reapMergedStoryBranches({
      cwd: repo,
      baseBranch: 'main',
      storyBranch: 'story-33',
      config: CONFIG,
      provider,
      injectedSweep: noopBranchSweep,
    });
    assertSwept(worktreeSweep, trees, repo);
  });

  it('keeps a closed Story tree that holds unlanded work, naming the reason', async () => {
    const { repo, trees } = fixtureRepo();
    // No remote: the committed work is nowhere else.
    fs.writeFileSync(path.join(trees[32], 'wip.txt'), 'unsaved');
    const { worktreeSweep } = await reapMergedStoryBranches({
      cwd: repo,
      baseBranch: 'main',
      storyBranch: 'story-33',
      config: CONFIG,
      provider: {
        getTicket: async (id) => ({
          id,
          state: 'closed',
          labels: ['agent::executing'],
        }),
      },
      injectedSweep: noopBranchSweep,
      worktreeSweepFn: (args) =>
        sweepStaleStoryWorktrees({
          ...args,
          gh: { pr: { list: async () => [] } },
        }),
    });
    assert.deepEqual(worktreeSweep.reaped, []);
    const reasons = Object.fromEntries(
      worktreeSweep.skipped.map((s) => [s.storyId, s.reason]),
    );
    assert.deepEqual(reasons, {
      31: 'unpushed-commits',
      32: 'dirty-tree',
      33: 'running-from-target-tree',
    });
    assert.equal(fs.existsSync(path.join(trees[32], 'wip.txt')), true);
  });

  it('spares its own Story tree when a leftover pending-cleanup row names it', async () => {
    const { repo, trees } = fixtureRepo();
    const wtRoot = path.join(repo, '.worktrees');
    recordPendingCleanup(wtRoot, {
      storyId: 33,
      branch: 'story-33',
      path: trees[33],
      push: false,
    });
    fs.writeFileSync(path.join(trees[33], 'wip.txt'), 'unsaved');
    await reapMergedStoryBranches({
      cwd: repo,
      baseBranch: 'main',
      storyBranch: 'story-33',
      config: CONFIG,
      provider,
      injectedSweep: noopBranchSweep,
    });
    assert.equal(fs.existsSync(path.join(trees[33], 'wip.txt')), true);
    assert.equal(gitSpawn(repo, 'rev-parse', 'story-33').status, 0);
    assert.deepEqual(readManifest(wtRoot), []);
  });

  it('hands the merged-branch sweep the reapOnSuccess setting', async () => {
    const { repo } = fixtureRepo();
    const seen = [];
    for (const reapOnSuccess of [true, false]) {
      await reapMergedStoryBranches({
        cwd: repo,
        baseBranch: 'main',
        storyBranch: 'story-33',
        config: {
          ...CONFIG,
          delivery: { worktreeIsolation: { reapOnSuccess } },
        },
        provider,
        injectedSweep: async (args) => {
          seen.push(
            args.protectionCtx.config.delivery.worktreeIsolation.reapOnSuccess,
          );
          return {};
        },
        worktreeSweepFn: async () => ({ reaped: [], skipped: [] }),
      });
    }
    assert.deepEqual(seen, [true, false]);
  });

  it('the init reap also heals closed Stories stranded at agent::closing (Story #5652)', async () => {
    const { repo } = fixtureRepo();
    let seen = null;
    const { closingReconcile } = await reapMergedStoryBranches({
      cwd: repo,
      baseBranch: 'main',
      storyBranch: 'story-33',
      config: CONFIG,
      provider,
      injectedSweep: noopBranchSweep,
      closingReconcileFn: async (args) => {
        seen = args;
        return { ok: true, reconciled: [4561], skipped: [] };
      },
    });
    assert.equal(seen.provider, provider);
    assert.equal(seen.config, CONFIG);
    assert.equal(seen.cwd, repo);
    assert.deepEqual(closingReconcile.reconciled, [4561]);
  });

  it('the init reap reports stalled agent::executing Stories, never its own (Story #5980)', async () => {
    const { repo } = fixtureRepo();
    const progress = [];
    // init's progress sink writes to stderr.
    const origErr = console.error;
    console.error = (...a) => progress.push(a.join(' '));
    let outcome;
    try {
      outcome = await reapMergedStoryBranches({
        cwd: repo,
        baseBranch: 'main',
        storyBranch: 'story-33',
        config: CONFIG,
        provider: {
          ...provider,
          listTicketsByLabel: async () =>
            [32, 33].map((id) => ({
              id,
              state: 'open',
              labels: ['type::story', 'agent::executing'],
            })),
        },
        injectedSweep: noopBranchSweep,
        closingReconcileFn: async () => ({ ok: true, reconciled: [] }),
        stalledExecutingFn: (args) =>
          reportStalledExecuting({
            ...args,
            now: () => Date.parse('2026-11-06T12:00:00Z'),
            gh: {
              api: async () => ({
                stdout: JSON.stringify({
                  commit: {
                    sha: 'abc',
                    commit: { committer: { date: '2026-11-05T12:00:00Z' } },
                  },
                }),
              }),
              pr: { list: async () => [] },
            },
          }),
      });
    } finally {
      console.error = origErr;
    }
    assert.deepEqual(
      outcome.stalledExecuting.stalled.map((s) => s.storyId),
      [32],
    );
    const lines = progress.filter((l) => l.includes('Story #32'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /CLEANUP/);
    assert.match(lines[0], /idle 24h/);
    assert.match(lines[0], /deliver-recover\.js --story 32/);
  });

  it('materializeBaseBranch carries the sweep outcome back for the init envelope', async () => {
    const { repo, trees } = fixtureRepo();
    // A warm fetch cache keeps the fixture (which has no remote) off the network.
    const fetchCache = new FetchCache({ now: () => 0 });
    fetchCache.recordFetch(repo, 'origin');
    const out = await materializeBaseBranch({
      cwd: repo,
      baseBranch: 'main',
      storyBranch: 'story-33',
      config: CONFIG,
      provider,
      injectedSweep: noopBranchSweep,
      progress: () => {},
      fetchCache,
    });
    assertSwept(out.worktreeSweep, trees, repo);
  });

  it('a contended sweep lock skips the sweep and removes nothing', async () => {
    const { repo, trees } = fixtureRepo();
    const outcome = await reapClosedStoryWorktrees({
      cwd: repo,
      storyBranch: 'story-33',
      provider,
      lockPath: path.join(repo, 'temp', 'sweep.lock'),
      lockTimeoutMs: 60_000,
      acquireLockFn: () => ({ acquired: false, reason: 'contended' }),
    });
    assert.equal(outcome.reason, 'lock-contended');
    assert.deepEqual(outcome.reaped, []);
    for (const wt of Object.values(trees))
      assert.equal(fs.existsSync(wt), true);
  });

  it('degrades a throwing sweep into the outcome; init never fails', async () => {
    const outcome = await reapClosedStoryWorktrees({
      cwd: '/nonexistent-repo',
      storyBranch: 'story-33',
      provider,
      lockPath: '/nonexistent-repo/temp/sweep.lock',
      lockTimeoutMs: 60_000,
      acquireLockFn: () => ({ acquired: true, release: () => {} }),
      worktreeSweepFn: async () => {
        throw new Error('worktree list exploded');
      },
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /worktree list exploded/);
    assert.deepEqual(outcome.reaped, []);
  });
});
