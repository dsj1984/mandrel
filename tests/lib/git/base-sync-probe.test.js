import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import {
  containedBase,
  probeBaseSync,
  syncFromBaseByMode,
} from '../../../.agents/scripts/lib/git/base-sync-probe.js';
import { syncBranchFromBase } from '../../../.agents/scripts/lib/git/sync-from-base.js';
import { gitSpawn } from '../../../.agents/scripts/lib/git-utils.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../../fixtures/git-fixture.js';

// The fetch is stubbed; `origin/main` is a local remote-tracking ref.

for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}

const LINES = Array.from(
  { length: 12 },
  (_, i) => `export const v${i} = ${i};`,
);
const body = (edit = {}) => `${LINES.map((l, i) => edit[i] ?? l).join('\n')}\n`;

/** Each incoming main-side commit, prebuilt on a `sync/<name>` branch. */
const SYNCS = {
  disjoint: { 'src/b.js': 'export const b = 2;\n', 'docs/x.md': '# x\n' },
  conflict: { 'src/a.js': body({ 0: 'export const v0 = "main";' }) },
  intersects: { 'src/a.js': body({ 11: 'export const v11 = "main";' }) },
  baseline: {
    'baselines/coverage.json': body({ 11: 'export const v11 = "main";' }),
  },
  rename: { 'src/old.js': body({ 11: 'export const v11 = "main";' }) },
};

let template;

before(() => {
  template = makeGitTemplate({
    prefix: 'base-sync-probe-',
    files: {
      'src/a.js': body(),
      'src/b.js': 'export const b = 1;\n',
      'src/old.js': body(),
      'baselines/coverage.json': body(),
    },
  });
  const git = (...args) => runGit(template, ...args);
  const commit = () => {
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'work');
  };
  for (const [name, files] of Object.entries(SYNCS)) {
    git('checkout', '-q', '-b', `sync/${name}`, 'main');
    writeFiles(template, files);
    commit();
  }
  git('checkout', '-q', '-b', 'landed-later', 'sync/disjoint');
  writeFiles(template, { 'src/b.js': 'export const b = 3;\n' });
  commit();
  git('checkout', '-q', '-b', 'story', 'main');
  writeFiles(template, {
    'src/a.js': body({ 0: 'export const v0 = "story";' }),
    'baselines/coverage.json': body({ 0: 'export const v0 = "story";' }),
  });
  git('mv', 'src/old.js', 'src/new.js');
  commit();
});

/** A copy whose `origin/main` sits at `sync/<name>`. */
async function probeAt(name, opts = {}) {
  const dir = copyGitRepo(template);
  runGit(dir, 'update-ref', 'refs/remotes/origin/main', name);
  return probeBaseSync({
    cwd: dir,
    baseBranch: 'main',
    gitFetchWithRetry: async () => ({ status: opts.fetchStatus ?? 0 }),
    gitSpawn: opts.gitSpawn ?? gitSpawn,
  });
}

describe('probeBaseSync (Story #5954)', () => {
  it('skips a conflict-free, disjoint merge and counts the incoming paths', async () => {
    const probe = await probeAt('sync/disjoint');
    assert.equal(probe.skip, true);
    assert.equal(probe.incoming, 2);
    assert.match(probe.mergeBase, /^[0-9a-f]{40}$/);
  });

  it('answers already-current when origin is an ancestor of HEAD', async () => {
    const probe = await probeAt('main');
    assert.deepEqual(probe, { skip: false, reason: 'already-current' });
  });

  it('merges on a conflict', async () => {
    const probe = await probeAt('sync/conflict');
    assert.deepEqual(probe, { skip: false, reason: 'conflict' });
  });

  it('merges when a clean merge still shares a path, naming it', async () => {
    const probe = await probeAt('sync/intersects');
    assert.deepEqual(probe, {
      skip: false,
      reason: 'intersects',
      path: 'src/a.js',
    });
  });

  it('a shared baselines/ file intersects', async () => {
    const probe = await probeAt('sync/baseline');
    assert.deepEqual(probe, {
      skip: false,
      reason: 'intersects',
      path: 'baselines/coverage.json',
    });
  });

  it("a renamed file's old path intersects", async () => {
    const probe = await probeAt('sync/rename');
    assert.deepEqual(probe, {
      skip: false,
      reason: 'intersects',
      path: 'src/old.js',
    });
  });

  it('a merge-tree that exits neither 0 nor 1 is unsupported', async () => {
    const probe = await probeAt('sync/disjoint', {
      gitSpawn: (cwd, ...args) =>
        args[0] === 'merge-tree'
          ? { status: 129, stdout: '' }
          : gitSpawn(cwd, ...args),
    });
    assert.deepEqual(probe, { skip: false, reason: 'unsupported' });
  });

  it('a failed fetch merges', async () => {
    const probe = await probeAt('sync/disjoint', { fetchStatus: 1 });
    assert.deepEqual(probe, { skip: false, reason: 'fetch-failed' });
  });
});

describe('syncFromBaseByMode (Story #5954)', () => {
  const merged = {
    synced: true,
    kind: 'noop-already-current',
    changedPaths: [],
  };

  it('an unresolvable config keeps always: no probe, today’s sync', async () => {
    const out = await syncFromBaseByMode({
      cwd: '/repo',
      baseBranch: 'main',
      resolveConfigImpl: () => {
        throw new Error('unreadable');
      },
      probeImpl: async () => {
        throw new Error('the probe must not run');
      },
      syncImpl: async () => merged,
    });
    assert.deepEqual(out.decision, {
      mode: 'always',
      outcome: 'already-current',
      reason: 'always',
      incoming: 0,
    });
  });

  /** Close's sync over `origin/main` at `name`, moved once it has merged. */
  async function syncThenMove(name, baseSync) {
    const dir = copyGitRepo(template);
    const moveTo = (ref) =>
      runGit(dir, 'update-ref', 'refs/remotes/origin/main', ref);
    const gitFetchWithRetry = async () => ({ status: 0 });
    moveTo(name);
    const out = await syncFromBaseByMode({
      cwd: dir,
      baseBranch: 'main',
      resolveConfigImpl: () => ({ delivery: { close: { baseSync } } }),
      probeImpl: (args) => probeBaseSync({ ...args, gitFetchWithRetry }),
      syncImpl: async (args) => {
        const result = await syncBranchFromBase({ ...args, gitFetchWithRetry });
        moveTo('landed-later');
        return result;
      },
    });
    return { out, shaOf: (ref) => runGit(dir, 'rev-parse', ref) };
  }

  it('names the commit it merged, though origin/main has moved on', async () => {
    const { out, shaOf } = await syncThenMove('sync/disjoint', 'always');
    assert.equal(out.kind, 'merge-commit');
    assert.equal(out.baselineRef, shaOf('sync/disjoint'));
    assert.notEqual(out.baselineRef, shaOf('origin/main'));
  });

  it('names the base commit of a branch that was already current', async () => {
    const { out, shaOf } = await syncThenMove('main', 'always');
    assert.equal(out.kind, 'noop-already-current');
    assert.equal(out.baselineRef, shaOf('main'));
  });

  it('names the merge-base when it skipped the merge', async () => {
    const { out, shaOf } = await syncThenMove('sync/disjoint', 'on-conflict');
    assert.equal(out.kind, 'skipped');
    assert.equal(out.baselineRef, shaOf('main'));
  });

  it('names no base for a sync that failed', async () => {
    const { out } = await syncThenMove('sync/conflict', 'always');
    assert.equal(out.synced, false);
    assert.equal('baselineRef' in out, false);
  });
});

describe('containedBase', () => {
  const at = (res) =>
    containedBase({ cwd: '/w', baseBranch: 'main', gitSpawn: () => res });

  it('is undefined when git cannot say', () => {
    assert.equal(at({ status: 128, stdout: '' }), undefined);
    assert.equal(at({ status: 0, stdout: '\n' }), undefined);
    assert.equal(at(undefined), undefined);
  });
});
