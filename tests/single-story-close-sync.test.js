/**
 * tests/single-story-close-sync.test.js — coverage for the Story #2580
 * sync-from-base step inside `single-story-close.js`, and for the Story #4891
 * run-scoped config pin that decides WHICH base that step syncs from.
 *
 * The pure helpers (`buildSyncFailureCommentBody`, `handleSyncFailure`,
 * `pinRunScopedConfig`, `resolveRunScopedConfig`) are exercised in isolation.
 * The end-to-end integration through `runSingleStoryClose` is covered with the
 * standard injection seams (`injectedSync`, `injectedProvider`,
 * `injectedConfig`, `injectedNotify`) plus `t.mock.module` for the validation /
 * push / worktree-manager collaborators.
 */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASELINES_GATE_NAMES as REAL_BASELINES_GATE_NAMES } from '../.agents/scripts/lib/close-validation/gates.js';
import {
  prSurfaceUsesRest,
  setGraphqlAvailability,
} from '../.agents/scripts/lib/gh-exec.js';
import { syncFromBaseByMode } from '../.agents/scripts/lib/git/base-sync-probe.js';
import { pinRunScopedConfig } from '../.agents/scripts/lib/orchestration/run-scoped-config.js';
import { failedTerminalFor } from '../.agents/scripts/lib/orchestration/single-story-close/failed-terminal.js';
import { runBaseSyncPhase } from '../.agents/scripts/lib/orchestration/single-story-close/phases/base-sync.js';
import { validateTerminalEnvelope } from '../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  buildSyncFailureCommentBody,
  handleSyncFailure,
  resolveRunScopedConfig,
} from '../.agents/scripts/single-story-close.js';
import './helpers/local-session-env.js';
import { makeFakeGh as makeSharedFakeGh } from './helpers/fake-gh.js';

const makeFakeGh = (handler) => makeSharedFakeGh(handler, { api: true });

const REPO_ROOT = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  .replace(/\\/g, '/');

const SUT_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/single-story-close.js'),
).href;
const GIT_UTILS_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/git-utils.js'),
).href;
const CLOSE_VALIDATION_GATES_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/gates.js'),
).href;
const CLOSE_VALIDATION_RUNNER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/runner.js'),
).href;

/**
 * Apply a close-validation mock across the split modules (Story #3994):
 * `buildDefaultGates` now lives in `close-validation/gates.js` and
 * `runCloseValidation` in `close-validation/runner.js`, so a single
 * legacy-shaped `{ namedExports }` bag is fanned out to both URLs.
 */
function mockCloseValidation(t, { namedExports }) {
  const { buildDefaultGates, runCloseValidation } = namedExports;
  t.mock.module(CLOSE_VALIDATION_GATES_URL, {
    namedExports: {
      // `single-story-close/runner.js` statically imports the
      // split baselines gate names alongside the builder, so a mock that
      // omits them fails to link the module under test.
      BASELINES_GATE_NAMES: REAL_BASELINES_GATE_NAMES,
      buildDefaultGates,
    },
  });
  t.mock.module(CLOSE_VALIDATION_RUNNER_URL, {
    namedExports: { runCloseValidation },
  });
}
const WORKTREE_MANAGER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/worktree-manager.js'),
).href;
/**
 * plant the init envelope
 * `single-story-init.js` writes, in the shape `emitTerseResult` writes it
 * (human markers around pretty JSON), under a throwaway tempRoot. Returns
 * that tempRoot so a test can point a config at it.
 */
function plantInitEnvelope({ baseBranch, storyId = 4242, extra = null }) {
  const tempRoot = makeTempDir('mandrel-init-envelope-');
  const dir = path.join(tempRoot, 'orchestration');
  mkdirSync(dir, { recursive: true });
  const payload = {
    storyId,
    standalone: true,
    storyBranch: `story-${storyId}`,
    baseBranch,
    runScopedConfig: { baseBranch, ...(extra ?? {}) },
  };
  writeFileSync(
    path.join(dir, `story-init-result-${storyId}.log`),
    [
      '--- STORY INIT RESULT ---',
      JSON.stringify(payload, null, 2),
      '--- END RESULT ---',
      '',
    ].join('\n'),
  );
  return tempRoot;
}

function pinOf(values) {
  return () => values;
}

function gitUtilsMock() {
  return {
    namedExports: {
      getStoryBranch: (s) => `story-${Number(s)}`,
      isStoryBranch: (name) => /^story-\d+$/.test(name),
      parseStoryBranch: (name) =>
        Number(/^story-(\d+)$/.exec(name)?.[1]) || null,
      gitSync: () => ({ status: 0, stdout: '', stderr: '' }),
      gitSyncWithEnv: () => '',
      // single-story-close reaches base-sync / changed-files
      // through the lazily-imported runner, i.e. only after this mock is
      // installed. Surface every git-utils export the chain imports at load
      // time (sync retries + the createGitInterface seam) or the loader throws.
      gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      // the shared land tail (`phases/post-land.js`) reaps the
      // local story ref and fast-forwards the base in-process, putting
      // `gitSpawn` in the close import graph. Same rule as the retries above:
      // the static import resolves whether or not the tail runs, so the mock
      // must surface it. status:1 = "ref absent" (the tail's no-op path).
      gitSpawn: () => ({ status: 1, stdout: '', stderr: '' }),
      createGitInterface: () => ({
        gitSync: () => '',
        gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }),
        gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
        gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      }),
    },
  };
}

function closeValidationMock() {
  return {
    namedExports: {
      buildDefaultGates: () => [],
      runCloseValidation: async () => ({ ok: true, failed: [] }),
    },
  };
}

function worktreeManagerMock() {
  return {
    namedExports: {
      WorktreeManager: class {
        async reap() {}
      },
      // the land tail's fast-forward probes
      // (`git-cleanup/phases/git-probes.js`) statically import this, so it is
      // now in the close import graph and the mock must surface it.
      parseWorktreePorcelain: () => [],
    },
  };
}

const ON_CONFLICT = { delivery: { close: { baseSync: 'on-conflict' } } };

function fakeConfig() {
  return {
    agentSettings: { baseBranch: 'main', commands: {} },
    orchestration: {
      worktreeIsolation: {
        enabled: false,
        root: '.no-such-worktree-root',
        reapOnSuccess: false,
      },
    },
  };
}

function fakeProvider({ labels = ['agent::executing'], comments } = {}) {
  let story = {
    id: 4242,
    state: 'open',
    title: 'Sync test story',
    labels: [...labels],
  };
  const updates = [];
  const posted = [];
  return {
    getTicket: async () => ({ ...story, labels: [...story.labels] }),
    getTicketComments: async () =>
      (comments ?? []).map((body, i) => ({ id: i + 1, body })),
    postComment: async (id, { type, body }) => {
      posted.push({ id, type, body });
      return { id: 900 + posted.length };
    },
    _posted: () => posted,
    updateTicket: async (id, patch) => {
      updates.push({ id, patch });
      if (patch.labels) {
        const add = patch.labels.add ?? [];
        const remove = patch.labels.remove ?? [];
        story = {
          ...story,
          labels: [
            ...story.labels.filter((l) => !remove.includes(l)),
            ...add.filter((l) => !story.labels.includes(l)),
          ],
        };
      }
    },
    _updates: () => updates,
    _labels: () => [...story.labels],
  };
}

describe('buildSyncFailureCommentBody', () => {
  it('includes conflicting file list when kind=conflict', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 100,
      storyBranch: 'story-100',
      baseBranch: 'main',
      baseConfirmed: true,
      syncCwd: '/repo/.worktrees/story-100',
      result: {
        kind: 'conflict',
        conflictFiles: ['src/foo.js', 'src/bar.js'],
      },
    });
    assert.match(body, /Base-sync conflict on close: story-100/);
    assert.match(body, /Conflicting files:/);
    assert.match(body, /`src\/foo\.js`/);
    assert.match(body, /`src\/bar\.js`/);
    assert.match(
      body,
      /node \.agents\/scripts\/single-story-close\.js --story 100/,
    );
  });

  it('addresses a confirmed-base conflict to the delivering agent, not a human', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 100,
      storyBranch: 'story-100',
      baseBranch: 'main',
      baseConfirmed: true,
      syncCwd: '/repo/.worktrees/story-100',
      result: { kind: 'conflict', conflictFiles: ['src/foo.js'] },
    });
    assert.match(body, /For the delivering agent/);
    assert.match(body, /Labels are unchanged/);
    assert.match(body, /cd \/repo\/\.worktrees\/story-100/);
    assert.match(body, /--state agent::blocked/);
    assert.doesNotMatch(body, /has been transitioned/);
  });

  it('tells the operator the Story is blocked on a non-conflict failure', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 7,
      storyBranch: 'story-7',
      baseBranch: 'main',
      baseConfirmed: true,
      syncCwd: '/repo',
      result: { kind: 'merge-failed', stderr: 'boom' },
    });
    assert.match(body, /has been transitioned to `agent::blocked`/);
    assert.doesNotMatch(body, /For the delivering agent/);
  });

  it('includes truncated stderr when kind=fetch-failed', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 7,
      storyBranch: 'story-7',
      baseBranch: 'main',
      baseConfirmed: true,
      syncCwd: '/repo',
      result: {
        kind: 'fetch-failed',
        stderr: 'fatal: unable to access "https://example.invalid": 403',
      },
    });
    assert.match(body, /Base-sync failed on close \(fetch-failed\)/);
    assert.match(body, /git stderr:/);
    assert.match(body, /unable to access/);
  });

  it('emits a recovery cd / git fetch / merge block when the base is confirmed', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 1,
      storyBranch: 'story-1',
      baseBranch: 'main',
      baseConfirmed: true,
      syncCwd: '/repo',
      result: { kind: 'conflict', conflictFiles: ['a'] },
    });
    assert.match(body, /cd \/repo/);
    assert.match(body, /git fetch origin main/);
    assert.match(body, /git merge --no-edit origin\/main/);
  });

  // advising `git merge origin/<base>` against a base the
  // Story was never seeded from permanently contaminates the branch and its
  // PR diff. The advice is withheld until close has confirmed the base.
  it('withholds the base-merge advice when the base is unconfirmed', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 1,
      storyBranch: 'story-1',
      baseBranch: 'develop',
      baseConfirmed: false,
      syncCwd: '/repo',
      result: { kind: 'conflict', conflictFiles: ['a'] },
    });
    assert.doesNotMatch(body, /git merge --no-edit origin\/develop/);
    assert.doesNotMatch(body, /git fetch origin develop/);
    assert.match(body, /`develop` is unconfirmed/);
    assert.match(body, /story-init/);
    // The re-run command still has to be there — the operator is blocked, not
    // stranded without a next step.
    assert.match(
      body,
      /node \.agents\/scripts\/single-story-close\.js --story 1/,
    );
    // The conflicting-file evidence is orthogonal to the advice and stays.
    assert.match(body, /Conflicting files:/);
  });

  it('defaults to withholding the base-merge advice (fails closed)', () => {
    const body = buildSyncFailureCommentBody({
      storyId: 2,
      storyBranch: 'story-2',
      baseBranch: 'main',
      syncCwd: '/repo',
      result: { kind: 'conflict', conflictFiles: ['a'] },
    });
    assert.doesNotMatch(body, /git merge --no-edit origin\/main/);
    assert.match(body, /`main` is unconfirmed/);
  });
});

describe('handleSyncFailure', () => {
  it('posts a friction comment and flips Story to agent::blocked', async () => {
    const provider = fakeProvider();
    const messages = [];
    const progress = (tag, msg) => messages.push({ tag, msg });
    await handleSyncFailure({
      provider,
      storyId: 4242,
      syncCwd: '/repo',
      baseBranch: 'main',
      storyBranch: 'story-4242',
      result: { kind: 'conflict', conflictFiles: ['src/x.js'] },
      progress,
    });
    const labelUpdate = provider
      ._updates()
      .find((u) => u.patch.labels?.add?.includes('agent::blocked'));
    assert.ok(labelUpdate, 'agent::blocked label flip must be issued');
    assert.deepEqual(labelUpdate.patch.labels.add, ['agent::blocked']);
    assert.ok(
      labelUpdate.patch.labels.remove.includes('agent::executing'),
      'agent::executing must be removed',
    );
    assert.ok(
      provider._labels().includes('agent::blocked'),
      'final label set must include agent::blocked',
    );
  });

  it('hands a confirmed-base conflict back without touching labels (Story #5520)', async () => {
    const provider = fakeProvider();
    const out = await handleSyncFailure({
      provider,
      storyId: 4242,
      syncCwd: '/repo',
      baseBranch: 'main',
      baseConfirmed: true,
      storyBranch: 'story-4242',
      result: { kind: 'conflict', conflictFiles: ['src/x.js'] },
      progress: () => {},
    });
    assert.deepEqual(out, { handedBack: true });
    assert.equal(
      provider._updates().find((u) => u.patch.labels),
      undefined,
      'no label write on a handed-back conflict',
    );
    assert.ok(provider._posted().some((c) => c.type === 'friction'));
  });

  it('hands a fetch failure back with labels unchanged, on either base', async () => {
    for (const baseConfirmed of [true, false]) {
      const provider = fakeProvider();
      const out = await handleSyncFailure({
        provider,
        storyId: 4242,
        syncCwd: '/repo',
        baseBranch: 'main',
        baseConfirmed,
        storyBranch: 'story-4242',
        result: { kind: 'fetch-failed', stderr: 'boom' },
        progress: () => {},
      });
      assert.deepEqual(out, { handedBack: true });
      assert.equal(provider._labels().includes('agent::blocked'), false);
    }
  });

  // Everything but a confirmed-base conflict or a failed fetch still blocks.
  for (const [label, result, baseConfirmed] of [
    ['merge failure', { kind: 'merge-failed', stderr: 'boom' }, true],
    [
      'missing merge driver',
      { kind: 'merge-driver-missing', stderr: 'x' },
      true,
    ],
    ['unconfirmed base', { kind: 'conflict', conflictFiles: ['a.js'] }, false],
  ]) {
    it(`still flips agent::blocked on a ${label}`, async () => {
      const provider = fakeProvider();
      const out = await handleSyncFailure({
        provider,
        storyId: 4242,
        syncCwd: '/repo',
        baseBranch: 'main',
        baseConfirmed,
        storyBranch: 'story-4242',
        result,
        progress: () => {},
      });
      assert.deepEqual(out, { handedBack: false });
      assert.ok(provider._labels().includes('agent::blocked'));
    });
  }

  // the merge wait's PR is already open, so every sync failure
  // it meets is handed back: re-running close is the remedy, not a human.
  for (const result of [
    { kind: 'merge-failed', stderr: 'boom' },
    { kind: 'push-failed', stderr: 'pre-push rejected' },
    { kind: 'conflict', conflictFiles: ['a.js'] },
  ]) {
    it(`handBack leaves the labels alone on a ${result.kind}`, async () => {
      const provider = fakeProvider();
      const out = await handleSyncFailure({
        provider,
        storyId: 4242,
        syncCwd: '/repo/.worktrees/story-4242',
        baseBranch: 'main',
        baseConfirmed: true,
        storyBranch: 'story-4242',
        result,
        handBack: true,
        progress: () => {},
      });
      assert.deepEqual(out, { handedBack: true });
      assert.equal(provider._labels().includes('agent::blocked'), false);
      const friction = provider._posted().find((c) => c.type === 'friction');
      assert.ok(friction, 'friction still names the remedy');
    });
  }

  it('does not throw when comment upsert fails (best-effort)', async () => {
    const provider = {
      getTicket: async () => {
        throw new Error('provider down');
      },
      listComments: async () => {
        throw new Error('provider down');
      },
      createComment: async () => {
        throw new Error('provider down');
      },
      updateComment: async () => {
        throw new Error('provider down');
      },
      updateTicket: async () => {
        throw new Error('provider down');
      },
    };
    await assert.doesNotReject(() =>
      handleSyncFailure({
        provider,
        storyId: 99,
        syncCwd: '/repo',
        baseBranch: 'main',
        storyBranch: 'story-99',
        result: { kind: 'fetch-failed', stderr: 'boom' },
        progress: () => {},
      }),
    );
  });
});

describe('pinRunScopedConfig (Story #4891 — the write half)', () => {
  it('pins project.baseBranch, defaulting to main when unset', () => {
    assert.deepEqual(pinRunScopedConfig({ project: { baseBranch: 'trunk' } }), {
      baseBranch: 'trunk',
    });
    assert.deepEqual(pinRunScopedConfig({}), { baseBranch: 'main' });
  });

  // AC-5 — the pin is registry-driven on both halves, so a second run-scoped
  // key is one registry row and needs no second mechanism.
  it('enumerates every registry row it is given', () => {
    const keys = {
      baseBranch: {
        read: (c) => c?.project?.baseBranch ?? 'main',
        label: 'project.baseBranch',
      },
      ceremonyProfile: {
        read: (c) => c?.delivery?.routing?.ceremonyProfile ?? 'standard',
        label: 'delivery.routing.ceremonyProfile',
      },
    };
    assert.deepEqual(
      pinRunScopedConfig(
        { project: { baseBranch: 'trunk' }, delivery: { routing: {} } },
        keys,
      ),
      { baseBranch: 'trunk', ceremonyProfile: 'standard' },
    );
  });
});

describe('resolveRunScopedConfig (Story #4891, re-homed by #5343)', () => {
  // AC-1 — the value comes off the run's init envelope, and `confirmed` is a
  // fact only a successful pin read can establish.
  it('derives the base branch from the init envelope pin', async () => {
    const seen = [];
    const out = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'trunk' } },
      readPinFn: (args) => {
        seen.push(args);
        return { baseBranch: 'trunk' };
      },
    });
    assert.equal(out.values.baseBranch, 'trunk');
    assert.equal(out.confirmed, true);
    assert.equal(out.receiptStatus, 'found');
    assert.equal(out.warning, null);
    assert.deepEqual(
      seen.map((a) => a.storyId),
      [4242],
    );
  });

  it('reads a real envelope file the way single-story-init writes one', async () => {
    // The default reader, end to end: `emitTerseResult`'s marker-wrapped
    // pretty JSON under <tempRoot>/orchestration, parsed back into the pin.
    const tempRoot = plantInitEnvelope({ baseBranch: 'trunk' });
    const out = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'trunk', paths: { tempRoot } } },
    });
    assert.equal(out.values.baseBranch, 'trunk');
    assert.equal(out.confirmed, true);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // AC-2 — fail closed, naming BOTH values. Throwing is what keeps every
  // downstream phase (gates, base-sync) from running.
  it('throws naming both values when the pin and current config disagree', async () => {
    await assert.rejects(
      () =>
        resolveRunScopedConfig({
          storyId: 4242,
          config: { project: { baseBranch: 'release-3' } },
          readPinFn: pinOf({ baseBranch: 'main' }),
        }),
      (err) => {
        assert.match(err.message, /run-scoped config changed mid-run/);
        assert.match(err.message, /project\.baseBranch/);
        assert.match(err.message, /pinned at init = `main`/);
        assert.match(err.message, /currently resolves to `release-3`/);
        assert.match(err.message, /No base-sync or gate run was performed/);
        return true;
      },
    );
  });

  // AC-4 — a missing pin is a real state (the temp tree is reapable, and a
  // recovery path may close a Story long after its init). It falls back, but
  // never silently.
  it('falls back to config with an explicit warning when no pin survives', async () => {
    const lines = [];
    const out = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'main' } },
      readPinFn: pinOf(null),
      progress: (tag, msg) => lines.push({ tag, msg }),
    });
    assert.equal(out.values.baseBranch, 'main');
    assert.equal(out.confirmed, false);
    assert.equal(out.receiptStatus, 'absent');
    assert.match(out.warning, /no runScopedConfig pin for Story #4242/);
    assert.match(out.warning, /falling back to the currently-resolved config/);
    assert.match(out.warning, /project\.baseBranch=`main`/);
    assert.ok(
      lines.some((l) => l.msg.includes('⚠️') && l.msg.includes(out.warning)),
      'the fallback must be announced through progress, never silent',
    );
  });

  it('degrades to the same fallback when the envelope is absent on disk', async () => {
    const tempRoot = makeTempDir('mandrel-no-envelope-');
    const out = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'main', paths: { tempRoot } } },
    });
    assert.equal(out.confirmed, false);
    assert.equal(out.receiptStatus, 'absent');
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('warns rather than confirms when the pin carries no value for a key', async () => {
    const out = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'main' } },
      readPinFn: pinOf({}),
    });
    assert.equal(out.values.baseBranch, 'main');
    assert.equal(out.confirmed, false);
    assert.match(out.warning, /pins no value for project\.baseBranch/);
  });

  // AC-5 — the comparison half enumerates the same registry, so an added key
  // is enforced by the existing mechanism with no reader change.
  it('compares every registry row it is given', async () => {
    const keys = {
      baseBranch: {
        read: (c) => c?.project?.baseBranch ?? 'main',
        label: 'project.baseBranch',
      },
      ceremonyProfile: {
        read: (c) => c?.delivery?.routing?.ceremonyProfile ?? 'standard',
        label: 'delivery.routing.ceremonyProfile',
      },
    };
    const readPinFn = pinOf({
      baseBranch: 'main',
      ceremonyProfile: 'standard',
    });
    const ok = await resolveRunScopedConfig({
      storyId: 4242,
      config: { project: { baseBranch: 'main' } },
      keys,
      readPinFn,
    });
    assert.deepEqual(ok.values, {
      baseBranch: 'main',
      ceremonyProfile: 'standard',
    });
    assert.equal(ok.confirmed, true);

    await assert.rejects(
      () =>
        resolveRunScopedConfig({
          storyId: 4242,
          config: {
            project: { baseBranch: 'main' },
            delivery: { routing: { ceremonyProfile: 'strict' } },
          },
          keys,
          readPinFn,
        }),
      /delivery\.routing\.ceremonyProfile: pinned at init = `standard`, currently resolves to `strict`/,
    );
  });
});

describe('runSingleStoryClose — sync integration', () => {
  it('throws and flips agent::blocked on a sync conflict; no push happens', async (t) => {
    let pushAttempted = false;
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...gitUtilsMock().namedExports,
        gitSyncWithEnv: (_env, _cwd, ...args) => {
          if (args[0] === 'push') pushAttempted = true;
          return '';
        },
      },
    });
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const gh = makeFakeGh(() => {
      throw new Error('gh should not be invoked when sync fails');
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=sync-conflict`);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        runSingleStoryClose({
          storyId: 4242,
          waitForMerge: false,
          cwd: REPO_ROOT,
          injectedProvider: provider,
          injectedConfig: fakeConfig(),
          injectedSync: async () => ({
            synced: false,
            kind: 'conflict',
            conflictFiles: ['src/x.js'],
          }),
          injectedGh: gh,
        }),
      /Base-sync failed \(conflict\).*src\/x\.js/,
    );
    assert.equal(pushAttempted, false, 'push must not run on sync failure');
    assert.ok(
      provider._labels().includes('agent::blocked'),
      'Story must be transitioned to agent::blocked',
    );
  });

  it('proceeds to push when sync is a clean fast-forward', async (t) => {
    const calls = [];
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...gitUtilsMock().namedExports,
        gitSyncWithEnv: (_env, _cwd, ...args) => {
          calls.push(args.slice());
          return '';
        },
      },
    });
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/o/r/pull/1';
      if (args[1] === 'merge') return ''; // auto-merge enable
      return '';
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=sync-clean`);
    const provider = fakeProvider();
    const out = await runSingleStoryClose({
      storyId: 4242,
      waitForMerge: false,
      cwd: REPO_ROOT,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedSync: async () => ({ synced: true, kind: 'fast-forward' }),
      injectedNotify: () => Promise.resolve(),
      injectedGh: gh,
      injectedRunCodeReview: async () => ({
        status: 'ok',
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        posted: false,
        postedCommentId: null,
        commentTargetId: 0,
        halted: false,
        blockerReason: null,
      }),
    });
    assert.equal(out.success, true);
    assert.equal(out.result.pushed, true);
    const push = calls.find((c) => c[0] === 'push');
    assert.ok(push, 'git push must run after a successful sync');
  });

  it('skips the sync step when skipSync=true', async (t) => {
    let syncInvoked = false;
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/o/r/pull/2';
      return '';
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=sync-skip`);
    await runSingleStoryClose({
      storyId: 4242,
      cwd: REPO_ROOT,
      injectedProvider: fakeProvider(),
      injectedConfig: fakeConfig(),
      skipSync: true,
      waitForMerge: false,
      injectedSync: async () => {
        syncInvoked = true;
        return { synced: true, kind: 'fast-forward' };
      },
      injectedNotify: () => Promise.resolve(),
      injectedGh: gh,
      injectedRunCodeReview: async () => ({
        status: 'ok',
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        posted: false,
        postedCommentId: null,
        commentTargetId: 0,
        halted: false,
        blockerReason: null,
      }),
    });
    assert.equal(
      syncInvoked,
      false,
      'syncBranchFromBase must not be called when skipSync=true',
    );
  });
});

describe('runSingleStoryClose — run-scoped base pin (Story #4891)', () => {
  /**
   * A config whose `project.baseBranch` is `baseBranch` and whose tempRoot
   * holds an init envelope pinning `pinnedBase` (default: the same value).
   */
  function pinnedConfig(baseBranch, pinnedBase = baseBranch) {
    const tempRoot = plantInitEnvelope({ baseBranch: pinnedBase });
    return {
      ...fakeConfig(),
      project: { baseBranch, paths: { tempRoot } },
    };
  }

  // AC-2 — the refusal happens before ANY of the destructive-adjacent
  // steps, which is why it is asserted on all of them at once.
  it('refuses with a config-changed error and runs no gates or sync', async (t) => {
    let pushAttempted = false;
    let gatesBuilt = false;
    let validationRun = false;
    let syncInvoked = false;
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...gitUtilsMock().namedExports,
        gitSyncWithEnv: (_env, _cwd, ...args) => {
          if (args[0] === 'push') pushAttempted = true;
          return '';
        },
      },
    });
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => {
          gatesBuilt = true;
          return [];
        },
        runCloseValidation: async () => {
          validationRun = true;
          return { ok: true, failed: [] };
        },
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=pin-conflict`);
    const provider = fakeProvider();
    await assert.rejects(
      () =>
        runSingleStoryClose({
          storyId: 4242,
          waitForMerge: false,
          cwd: REPO_ROOT,
          injectedProvider: provider,
          injectedConfig: pinnedConfig('release-3', 'main'),
          injectedSync: async () => {
            syncInvoked = true;
            return { synced: true, kind: 'fast-forward' };
          },
          injectedGh: makeFakeGh(() => {
            throw new Error('gh must not be invoked on a pin conflict');
          }),
        }),
      (err) => {
        assert.match(err.message, /run-scoped config changed mid-run/);
        assert.match(err.message, /pinned at init = `main`/);
        assert.match(err.message, /currently resolves to `release-3`/);
        return true;
      },
    );
    assert.equal(syncInvoked, false, 'base-sync must not run');
    assert.equal(gatesBuilt, false, 'the gate chain must not be built');
    assert.equal(validationRun, false, 'the gate chain must not run');
    assert.equal(pushAttempted, false, 'push must not run');
  });

  it('base-syncs against the pinned base and advises the merge on a conflict', async (t) => {
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const syncedFrom = [];

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=pin-confirmed`);
    const provider = fakeProvider();
    await assert.rejects(() =>
      runSingleStoryClose({
        storyId: 4242,
        waitForMerge: false,
        cwd: REPO_ROOT,
        injectedProvider: provider,
        injectedConfig: pinnedConfig('trunk'),
        injectedSync: async ({ baseBranch }) => {
          syncedFrom.push(baseBranch);
          return {
            synced: false,
            kind: 'conflict',
            conflictFiles: ['src/x.js'],
          };
        },
        injectedGh: makeFakeGh(() => {
          throw new Error('gh must not be invoked when sync fails');
        }),
      }),
    );
    assert.deepEqual(syncedFrom, ['trunk']);
    const friction = provider._posted().find((c) => c.type === 'friction');
    assert.ok(friction, 'a friction comment must be posted');
    assert.match(friction.body, /git merge --no-edit origin\/trunk/);
  });

  // a source conflict against a confirmed base is the
  // delivering agent's to resolve: friction, labels unchanged, and a `failed`
  // envelope at base-sync whose next command re-runs close.
  it('hands a confirmed-base conflict back to the agent: labels unchanged, close re-run next', async (t) => {
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=hand-back`);
    const provider = fakeProvider();
    const before = provider._labels();
    let thrown = null;
    try {
      await runSingleStoryClose({
        storyId: 4242,
        waitForMerge: false,
        cwd: REPO_ROOT,
        injectedProvider: provider,
        injectedConfig: pinnedConfig('trunk'),
        injectedSync: async () => ({
          synced: false,
          kind: 'conflict',
          conflictFiles: ['src/x.js', 'lib/y.js'],
        }),
        injectedGh: makeFakeGh(() => {
          throw new Error('gh must not be invoked when sync fails');
        }),
      });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, 'close must still end failed');
    assert.deepEqual(provider._labels(), before, 'labels are unchanged');
    assert.ok(!provider._labels().includes('agent::blocked'));

    const friction = provider._posted().find((c) => c.type === 'friction');
    assert.ok(friction, 'a friction comment must be posted');
    assert.match(friction.body, /For the delivering agent/);
    assert.match(friction.body, /`src\/x\.js`/);
    assert.match(friction.body, /`lib\/y\.js`/);
    assert.match(
      friction.body,
      /node \.agents\/scripts\/single-story-close\.js --story 4242/,
    );
    assert.doesNotMatch(friction.body, /has been transitioned/);

    const terminal = failedTerminalFor(thrown, { storyId: 4242 });
    validateTerminalEnvelope(terminal);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.phase, 'base-sync');
    assert.match(terminal.failure.reason, /src\/x\.js, lib\/y\.js/);
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-close.js --story 4242',
    );
  });

  function unpinnedConfig(baseBranch) {
    const tempRoot = makeTempDir('mandrel-unpinned-');
    return { ...fakeConfig(), project: { baseBranch, paths: { tempRoot } } };
  }

  it('falls back with a warning when the pin is absent and withholds merge advice', async (t) => {
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const syncedFrom = [];

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=pin-absent`);
    // No envelope on disk — the temp tree was reaped, or the Story is being
    // closed from a recovery path long after its init.
    const provider = fakeProvider();
    await assert.rejects(() =>
      runSingleStoryClose({
        storyId: 4242,
        waitForMerge: false,
        cwd: REPO_ROOT,
        injectedProvider: provider,
        injectedConfig: unpinnedConfig('main'),
        injectedSync: async ({ baseBranch }) => {
          syncedFrom.push(baseBranch);
          return {
            synced: false,
            kind: 'conflict',
            conflictFiles: ['src/x.js'],
          };
        },
        injectedGh: makeFakeGh(() => {
          throw new Error('gh must not be invoked when sync fails');
        }),
      }),
    );
    assert.deepEqual(syncedFrom, ['main'], 'the fallback base is used');
    const friction = provider._posted().find((c) => c.type === 'friction');
    assert.ok(friction, 'a friction comment must be posted');
    assert.doesNotMatch(friction.body, /git merge --no-edit origin\/main/);
    assert.match(friction.body, /`main` is unconfirmed/);
  });
});

describe('runSingleStoryClose — pre-push phase order (Story #5172)', () => {
  const reviewOk = async () => ({
    status: 'ok',
    severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
    posted: false,
    postedCommentId: null,
    commentTargetId: 0,
    halted: false,
    blockerReason: null,
  });

  /**
   * Model HEAD as a value the pre-push phases move: base-sync writes the
   * merge commit that integrates the base, close-validation observes whatever
   * HEAD it is handed, and the push sends whatever HEAD is current when it
   * runs.
   */
  function orderHarness(
    t,
    { syncResult, gh, gates = [], validate = () => ({ ok: true, failed: [] }) },
  ) {
    const order = [];
    const observed = { validatedSha: null, pushedSha: null, pushEnv: null };
    let head = 'a'.repeat(40);
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...gitUtilsMock().namedExports,
        gitSpawn: (_cwd, ...args) =>
          args.join(' ') === 'rev-parse HEAD'
            ? { status: 0, stdout: `${head}\n`, stderr: '' }
            : { status: 1, stdout: '', stderr: '' },
        gitSyncWithEnv: (env, _cwd, ...args) => {
          if (args[0] === 'push') {
            order.push('push');
            observed.pushedSha = head;
            observed.pushEnv = env;
          }
          return '';
        },
      },
    });
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: (opts) => {
          observed.gateOpts = opts;
          return gates;
        },
        runCloseValidation: async () => {
          order.push('close-validation');
          observed.validatedSha = head;
          return validate();
        },
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const injectedSync = async () => {
      order.push('base-sync');
      // A merge that integrates the base writes a commit; HEAD moves.
      head = 'b'.repeat(40);
      return syncResult;
    };
    const run = (extra = {}) =>
      runSingleStoryCloseFrom(t, {
        injectedSync,
        injectedGh: gh,
        injectedRunCodeReview: reviewOk,
        ...extra,
      });
    return { order, observed, run, injectedSync };
  }

  let tag = 0;
  async function runSingleStoryCloseFrom(_t, opts) {
    tag += 1;
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=order-${tag}`);
    return runSingleStoryClose({
      storyId: 4242,
      waitForMerge: false,
      cwd: REPO_ROOT,
      injectedProvider: fakeProvider(),
      injectedConfig: fakeConfig(),
      injectedNotify: () => Promise.resolve(),
      ...opts,
    });
  }

  const happyGh = () =>
    makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/o/r/pull/7';
      return '';
    });

  it('runs base-sync before close-validation', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'merge-commit' },
      gh: happyGh(),
    });
    const out = await h.run();
    assert.equal(out.success, true);
    assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
  });

  // a baseline-only conflict the sync resolved is a clean
  // merge: close-validation runs and the Story is never blocked.
  it('continues to close-validation after resolving a baseline-only conflict', async (t) => {
    const h = orderHarness(t, {
      syncResult: {
        synced: true,
        kind: 'merge-commit',
        changedPaths: ['baselines/coverage.json'],
        resolvedBaselineFiles: ['baselines/coverage.json'],
      },
      gh: happyGh(),
    });
    const out = await h.run();
    assert.equal(out.success, true);
    assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
  });

  it('never invokes the validation runner when base-sync conflicts', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: false, kind: 'conflict', conflictFiles: ['a.js'] },
      gh: makeFakeGh(() => {
        throw new Error('gh must not be invoked when sync fails');
      }),
    });
    await assert.rejects(() => h.run(), /Base-sync failed \(conflict\)/);
    assert.deepEqual(h.order, ['base-sync']);
  });

  it('pushes the exact SHA close-validation ran against', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'merge-commit' },
      gh: happyGh(),
    });
    await h.run();
    assert.ok(h.observed.validatedSha, 'fixture: validation must observe HEAD');
    assert.equal(
      h.observed.pushedSha,
      h.observed.validatedSha,
      'the push must send the tree the gates validated',
    );
  });

  // a conflict-free, disjoint base move under on-conflict
  // creates no merge commit: close validates and pushes the tree it has.
  it('on-conflict skips a conflict-free disjoint sync and reports it', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'merge-commit' },
      gh: happyGh(),
    });
    const out = await h.run({
      injectedSync: (args) =>
        syncFromBaseByMode({
          ...args,
          resolveConfigImpl: () => ON_CONFLICT,
          probeImpl: async () => ({
            skip: true,
            incoming: 4,
            mergeBase: 'm'.repeat(40),
          }),
          syncImpl: async () => {
            throw new Error('a skipped sync must not merge');
          },
        }),
    });
    assert.equal(out.success, true);
    assert.deepEqual(h.order, ['close-validation', 'push']);
    assert.equal(h.observed.pushedSha, 'a'.repeat(40));
    assert.equal(h.observed.gateOpts.baselineRef, 'm'.repeat(40));
    assert.deepEqual(out.terminal.baseSync, {
      mode: 'on-conflict',
      outcome: 'skipped',
      reason: 'conflict-free',
      incoming: 4,
    });
  });

  it('always merges by default and records the merge', async (t) => {
    const h = orderHarness(t, {
      syncResult: {
        synced: true,
        kind: 'merge-commit',
        changedPaths: ['src/x.js'],
      },
      gh: happyGh(),
    });
    const out = await h.run({
      injectedSync: (args) =>
        syncFromBaseByMode({
          ...args,
          resolveConfigImpl: () => ({}),
          probeImpl: async () => {
            throw new Error('the probe must not run under always');
          },
          syncImpl: h.injectedSync,
        }),
    });
    assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
    assert.equal(h.observed.gateOpts.baselineRef, undefined);
    assert.deepEqual(out.terminal.baseSync, {
      mode: 'always',
      outcome: 'merged',
      reason: 'always',
      incoming: 1,
    });
  });

  describe('after a clean base merge the required checks take over', () => {
    const READY = 'c'.repeat(40);
    const MERGED = {
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['src/x.js'],
      preSyncHead: READY,
    };
    const CURRENT = {
      synced: true,
      kind: 'noop-already-current',
      changedPaths: [],
    };
    const GATE_NAMES = [
      'typecheck',
      'lint',
      'format',
      'coverage-capture',
      'quality-preview-crap',
      ...Object.values(REAL_BASELINES_GATE_NAMES).slice(1),
    ];
    const GATES = GATE_NAMES.map((name) => ({ name, cmd: 'x', args: [] }));
    const DEFERRED = {
      applied: 'deferred-to-ci',
      reason: 'conflict-free-merge',
      deferredGates: GATE_NAMES,
      ciChecks: ['Validate and Test'],
    };

    /** A temp root holding the state a handoff that ended `ready` leaves. */
    function handedOff({ headSha = READY, ...envelope } = {}) {
      const tempRoot = makeTempDir('close-deferral-');
      const dir = path.join(tempRoot, 'orchestration');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'story-handoff-4242.json'),
        JSON.stringify({
          state: {},
          envelope: { status: 'ready', headSha, ...envelope },
        }),
      );
      return {
        ...fakeConfig(),
        project: { baseBranch: 'main', paths: { tempRoot } },
      };
    }

    /** A `gh` whose base requires `contexts`; it records each PR body. */
    function requiringGh(contexts) {
      const bodies = [];
      const gh = makeFakeGh((args) => {
        if (args[1] === 'list') return [];
        if (args[1] !== 'create') return '';
        bodies.push(args[args.indexOf('--body') + 1]);
        return 'https://github.com/o/r/pull/7';
      });
      gh.api = async ({ endpoint = '' }) => {
        if (!endpoint.includes('rules/branches/')) return { stdout: '{}' };
        const required_status_checks = contexts.map((context) => ({ context }));
        const parameters = { required_status_checks };
        const rule = { type: 'required_status_checks', parameters };
        return { stdout: JSON.stringify([rule]) };
      };
      return { gh, bodies };
    }

    function harness(t, syncResult = MERGED, extra = {}) {
      const { gh, bodies } = requiringGh(extra.contexts ?? DEFERRED.ciChecks);
      const h = orderHarness(t, { syncResult, gh, gates: GATES, ...extra });
      return { ...h, bodies };
    }

    it('starts no gate, pushes marked, and opens the pull request saying so', async (t) => {
      const h = harness(t);
      const { success, terminal } = await h.run({
        injectedConfig: handedOff(),
      });
      assert.equal(success, true);
      assert.deepEqual(h.order, ['base-sync', 'push']);
      assert.deepEqual(h.observed.pushEnv, { MANDREL_HANDOFF_STEP: 'push' });
      assert.match(h.bodies[0], /^Coverage-deferred: base-sync-ci$/m);
      assert.deepEqual(terminal.revalidation, DEFERRED);
      for (const name of ['validation', ...GATE_NAMES]) {
        assert.equal(terminal.gates[name], 'deferred', name);
      }
      assert.equal(validateTerminalEnvelope(terminal).valid, true);
    });

    it('run again at that commit it starts no gate, and a second merge defers too', async (t) => {
      const injectedConfig = handedOff();
      const h = harness(t);
      await h.run({ injectedConfig });
      const again = await h.run({
        injectedConfig,
        injectedSync: async () => CURRENT,
      });
      assert.deepEqual(again.terminal.revalidation, {
        ...DEFERRED,
        reason: 'already-deferred',
      });
      const preSyncHead = 'b'.repeat(40);
      const second = await h.run({
        injectedConfig,
        injectedSync: async () => ({ ...MERGED, preSyncHead }),
      });
      assert.deepEqual(second.terminal.revalidation, DEFERRED);
      assert.ok(!h.order.includes('close-validation'), h.order.join(' '));
      assert.equal(h.order.filter((step) => step === 'push').length, 3);
    });

    it('keeps the reason the handoff had already deferred coverage for', async (t) => {
      const coverage = { status: 'deferred', reason: 'over-budget' };
      const h = harness(t);
      await h.run({ injectedConfig: handedOff({ coverage }) });
      assert.match(h.bodies[0], /^Coverage-deferred: over-budget$/m);
    });

    for (const [label, reason, build] of [
      [
        'close chose baseline rows after a conflict',
        'conflict-resolved',
        () => ({
          sync: { ...MERGED, resolvedBaselineFiles: ['baselines/crap.json'] },
        }),
      ],
      [
        'the handoff was ready at another commit',
        'no-ready-handoff',
        () => ({ config: handedOff({ headSha: 'd'.repeat(40) }) }),
      ],
      [
        'the base requires no check',
        'no-required-checks',
        () => ({ extra: { contexts: [] } }),
      ],
    ]) {
      it(`every gate runs when ${label}, and the terminal says so`, async (t) => {
        const { sync, config, extra } = build();
        const h = harness(t, sync, extra);
        const { terminal } = await h.run({
          injectedConfig: config ?? handedOff(),
        });
        assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
        assert.equal(terminal.revalidation.applied, 'full');
        assert.equal(terminal.revalidation.reason, reason);
        assert.deepEqual(terminal.revalidation.deferredGates, []);
        assert.equal(terminal.gates.validation, 'passed');
        assert.doesNotMatch(h.bodies[0], /Coverage-deferred/);
        assert.equal(validateTerminalEnvelope(terminal).valid, true);
      });
    }

    it('a gate that then fails still reports why nothing was deferred', async (t) => {
      const failed = [{ gate: { name: 'lint' }, status: 1 }];
      const h = harness(t, MERGED, {
        contexts: [],
        validate: () => ({ ok: false, failed }),
      });
      const err = await h.run({ injectedConfig: handedOff() }).then(
        () => assert.fail('close must throw on a red gate'),
        (thrown) => thrown,
      );
      const terminal = failedTerminalFor(err, { storyId: 4242 });
      assert.equal(terminal.gates.validation, 'failed');
      assert.equal(terminal.revalidation.reason, 'no-required-checks');
    });

    it('--skip-validation defers nothing and leaves the push unmarked', async (t) => {
      const h = harness(t);
      const { terminal } = await h.run({
        injectedConfig: handedOff(),
        skipValidation: true,
      });
      assert.deepEqual(h.order, ['base-sync', 'push']);
      assert.deepEqual(h.observed.pushEnv, { MANDREL_HANDOFF_STEP: undefined });
      assert.equal('revalidation' in terminal, false);
      assert.equal(terminal.gates.validation, 'skipped');
    });
  });

  it('--skip-sync leaves the envelope baseSync null', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'fast-forward' },
      gh: happyGh(),
    });
    const out = await h.run({ skipSync: true });
    assert.equal(out.terminal.baseSync, null);
  });

  // AC-9 — the two skip flags keep their meanings and stay independent.
  it('--skip-sync elides only base-sync', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'fast-forward' },
      gh: happyGh(),
    });
    await h.run({ skipSync: true });
    assert.deepEqual(h.order, ['close-validation', 'push']);
  });

  it('--skip-validation elides only close-validation', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'fast-forward' },
      gh: happyGh(),
    });
    await h.run({ skipValidation: true });
    assert.deepEqual(h.order, ['base-sync', 'push']);
  });

  it('names each split baselines entry in the terminal envelope gates map', async (t) => {
    const independent = {
      name: 'check-baselines-independent',
      cmd: 'x',
      args: [],
    };
    const coverage = { name: 'check-baselines-coverage', cmd: 'x', args: [] };
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [
          { name: 'lint', cmd: 'x', args: [] },
          independent,
          coverage,
        ],
        // The coverage-consuming entry short-circuited on shared evidence;
        // the other two ran.
        runCloseValidation: async () => ({
          ok: true,
          failed: [],
          skipped: [{ gate: coverage, reason: 'evidence-hit' }],
        }),
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());

    const out = await runSingleStoryCloseFrom(t, {
      injectedSync: async () => ({ synced: true, kind: 'fast-forward' }),
      injectedGh: happyGh(),
      injectedRunCodeReview: reviewOk,
    });
    assert.equal(out.terminal.gates['check-baselines-independent'], 'passed');
    assert.equal(out.terminal.gates['check-baselines-coverage'], 'skipped');
    assert.equal(
      out.terminal.gates.lint,
      undefined,
      'only the baselines entries are broken out; the rest stay rolled up under `validation`',
    );
    assert.equal(out.terminal.gates.validation, 'passed');
  });

  it('omits the baselines entries from the envelope when validation is skipped', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'fast-forward' },
      gh: happyGh(),
    });
    const out = await h.run({ skipValidation: true });
    assert.equal(out.terminal.gates.validation, 'skipped');
    for (const key of Object.keys(out.terminal.gates)) {
      assert.ok(
        !key.startsWith('check-baselines'),
        `no baselines entry ran, so none may be reported; saw ${key}`,
      );
    }
  });

  it('both flags together elide both phases and still push', async (t) => {
    const h = orderHarness(t, {
      syncResult: { synced: true, kind: 'fast-forward' },
      gh: happyGh(),
    });
    const out = await h.run({ skipSync: true, skipValidation: true });
    assert.equal(out.result.pushed, true);
    assert.deepEqual(h.order, ['push']);
  });
});

describe('runBaseSyncPhase — the spent-credit warning (Story #5267/#5278)', () => {
  /**
   * Drive the phase with a stubbed sync so the only variable is the outcome
   * envelope, and collect every `progress` line the phase emits. The warning
   * is the phase's whole job here: the worker banks tree-keyed gate evidence
   * and ONE full-suite capture stamp before the push, and this sync can spend
   * either.
   *
   * A stub config carries `coveragePath` because the two credits are spent
   * on different conditions: any tracked
   * path spends the evidence, any path but baseline JSON spends the stamp.
   */
  async function runWithSync(
    result,
    crap = { coveragePath: 'coverage/x.json' },
  ) {
    const lines = [];
    await runBaseSyncPhase({
      cwd: '/repo',
      worktreePath: '/repo/.worktrees/story-5267',
      baseBranch: 'main',
      storyBranch: 'story-5267',
      storyId: 5267,
      provider: {},
      injectedSync: async () => result,
      resolveConfigImpl: () =>
        crap === null
          ? (() => {
              throw new Error('unresolvable config');
            })()
          : { delivery: { quality: { gates: { crap } } } },
      progress: (_tag, msg) => lines.push(msg),
    });
    return lines;
  }

  const warnings = (lines) => lines.filter((l) => l.startsWith('⚠️'));

  it('names the baselines a resolved conflict took from the base', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['baselines/coverage.json'],
      resolvedBaselineFiles: ['baselines/coverage.json'],
    });
    const named = lines.find((l) => l.includes('Baseline-only conflict'));
    assert.ok(named, 'the resolution must be reported');
    assert.match(named, /baselines\/coverage\.json/);
    assert.match(named, /origin\/main/);
  });

  it('reports no resolution when nothing was resolved', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['lib/a.js'],
    });
    assert.equal(
      lines.find((l) => l.includes('Baseline-only conflict')),
      undefined,
    );
  });

  it('warns loudly, naming the paths, when a merge commit changed content', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['baselines/crap.json', 'lib/git/x.js'],
    });
    const warned = warnings(lines);
    assert.ok(warned.length > 0, 'the phase must warn');
    assert.match(warned[0], /BASE MOVED/);
    assert.match(warned[0], /merge-commit/);
    assert.match(warned[0], /origin\/main/);
    assert.ok(warned.some((l) => l.includes('baselines/crap.json')));
    assert.ok(warned.some((l) => l.includes('lib/git/x.js')));
  });

  it('AC-9: names lint/typecheck evidence as spent whenever the tree moved', async () => {
    const warned = warnings(
      await runWithSync({
        synced: true,
        kind: 'fast-forward',
        changedPaths: ['docs/CHANGELOG.md'],
      }),
    );
    assert.match(warned[0], /lint\/typecheck evidence/);
  });

  // AC-9 — and the capture stamp whenever a merged path is a suite input:
  // the suite reads docs and CI files too, not only sources.
  it('AC-9: names the capture stamp spent unless every merged path is baseline JSON', async () => {
    for (const changedPaths of [
      ['lib/git/x.js', 'README.md'],
      ['docs/CHANGELOG.md', '.github/workflows/ci.yml'],
    ]) {
      const spent = warnings(
        await runWithSync({ synced: true, kind: 'merge-commit', changedPaths }),
      );
      assert.ok(
        spent.some((l) => /capture stamp is spent/.test(l)),
        `${changedPaths.join(', ')} must spend it`,
      );
    }

    const survives = warnings(
      await runWithSync({
        synced: true,
        kind: 'merge-commit',
        changedPaths: ['baselines/crap.json', 'baselines/maintainability.json'],
      }),
    );
    assert.ok(
      survives.some((l) => /capture stamp SURVIVES/.test(l)),
      'a baseline-JSON-only sync leaves the stamp describing this tree',
    );
    assert.equal(
      survives.some((l) => /capture stamp is spent/.test(l)),
      false,
      'and must not tell the operator to expect a second full suite',
    );
  });

  it('AC-9: an unresolvable config still names a non-baseline path spent', async () => {
    const warned = warnings(
      await runWithSync(
        {
          synced: true,
          kind: 'merge-commit',
          changedPaths: ['docs/CHANGELOG.md'],
        },
        null,
      ),
    );
    assert.ok(
      warned.some((l) => /capture stamp is spent/.test(l)),
      'no scope resolved is no evidence the stamp survived',
    );
  });

  it('stays quiet on a noop-already-current sync', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'noop-already-current',
      changedPaths: [],
    });
    assert.deepEqual(warnings(lines), []);
    assert.ok(lines.some((l) => l.includes('noop-already-current')));
  });

  it('stays quiet on a fast-forward that changed no tracked content', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'fast-forward',
      changedPaths: [],
    });
    assert.deepEqual(warnings(lines), []);
  });

  it('stays quiet when the sync reports no changedPaths at all', async () => {
    // A caller-supplied envelope from before the field existed must not
    // manufacture a warning out of `undefined`.
    const lines = await runWithSync({ synced: true, kind: 'fast-forward' });
    assert.deepEqual(warnings(lines), []);
  });

  it('warns on a content-changing fast-forward — it spends credit too', async () => {
    const lines = await runWithSync({
      synced: true,
      kind: 'fast-forward',
      changedPaths: ['docs/CHANGELOG.md'],
    });
    assert.match(warnings(lines)[0], /BASE MOVED/);
  });

  it('truncates a long path list rather than printing a diff', async () => {
    const paths = Array.from({ length: 20 }, (_, i) => `pkg/file-${i}.js`);
    const warned = warnings(
      await runWithSync({
        synced: true,
        kind: 'merge-commit',
        changedPaths: paths,
      }),
    );
    assert.match(warned[0], /20 tracked path\(s\)/);
    assert.equal(warned.at(-1), '⚠️    …and 8 more');
    // Header + the capture-stamp verdict + 12 listed + the overflow line.
    assert.equal(warned.length, 15);
  });
});

describe('runSingleStoryClose — GraphQL preflight (Story #5355)', () => {
  const reviewOk = async () => ({
    status: 'ok',
    severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
    posted: false,
    postedCommentId: null,
    commentTargetId: 0,
    halted: false,
    blockerReason: null,
  });

  let preflightTag = 0;

  /**
   * Record which pre-push steps a close reaches. The defect this Story fixes
   * is that ALL of them ran — gates, sync, push — before the run discovered
   * it could not open a PR, so "what did the run spend?" is the assertion
   * that matters, and an empty list is the fix.
   */
  function preflightHarness(t, { probe }) {
    const order = [];
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...gitUtilsMock().namedExports,
        gitSyncWithEnv: (_env, _cwd, ...args) => {
          if (args[0] === 'push') order.push('push');
          return '';
        },
      },
    });
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [],
        runCloseValidation: async () => {
          order.push('close-validation');
          return { ok: true, failed: [] };
        },
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    const provider = fakeProvider();
    const releaseCalls = [];
    const run = async () => {
      preflightTag += 1;
      const { runSingleStoryClose } = await import(
        `${SUT_URL}?t=preflight-${preflightTag}`
      );
      return runSingleStoryClose({
        storyId: 4242,
        waitForMerge: false,
        cwd: REPO_ROOT,
        injectedProvider: provider,
        injectedConfig: fakeConfig(),
        injectedNotify: () => Promise.resolve(),
        injectedRunCodeReview: reviewOk,
        injectedGraphqlProbe: probe,
        injectedReleaseLease: async ({ storyId }) => {
          releaseCalls.push(storyId);
          return { released: true, owner: 'alice', reason: 'released' };
        },
        injectedSync: async () => {
          order.push('base-sync');
          return { synced: true, kind: 'fast-forward' };
        },
        injectedGh: makeFakeGh((args) => {
          if (args[1] === 'list') return [];
          if (args[1] === 'create') return 'https://github.com/o/r/pull/9';
          return '';
        }),
      });
    };
    return { order, provider, releaseCalls, run };
  }

  // The REST requests themselves are pinned end to end in
  // `single-story-close-orchestration.test.js`.
  it('proceeds on an unavailable verdict, with the PR surface on REST', async (t) => {
    t.after(() => setGraphqlAvailability(null));
    const h = preflightHarness(t, {
      probe: async () => ({
        verdict: 'unavailable',
        available: false,
        reason: 'http-403',
        detail: 'gh: HTTP 403',
      }),
    });
    const out = await h.run();
    assert.equal(out.success, true);
    assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
    assert.equal(out.terminal.status, 'pending');
    assert.equal(prSurfaceUsesRest(), true, 'the preflight seeded the latch');
    assert.ok(
      !h.provider._labels().includes('agent::blocked'),
      'a REST-capable session is not a blocker',
    );
    validateTerminalEnvelope(out.terminal);
  });

  it('refuses an auth failure with its own message, not the 403 one', async (t) => {
    const h = preflightHarness(t, {
      probe: async () => ({
        verdict: 'auth-failed',
        available: false,
        reason: 'auth',
        detail: 'gh: run gh auth login',
      }),
    });
    const out = await h.run();
    assert.equal(out.terminal.status, 'blocked');
    assert.equal(out.terminal.phase, 'init');
    assert.equal(out.terminal.blocked.blockClass, 'graphql-auth');
    assert.equal(out.terminal.blocked.recovery, 'operator');
    assert.ok(h.provider._labels().includes('agent::blocked'));
    assert.match(out.terminal.blocked.reason, /gh auth login/);
    assert.doesNotMatch(
      out.terminal.blocked.reason,
      /re-run the close from a local session/i,
    );
    assert.deepEqual(h.order, []);
  });

  it('changes nothing when GraphQL is available', async (t) => {
    const h = preflightHarness(t, {
      probe: async () => ({
        verdict: 'available',
        available: true,
        reason: 'ok',
      }),
    });
    const out = await h.run();
    assert.equal(out.success, true);
    assert.deepEqual(h.order, ['base-sync', 'close-validation', 'push']);
    assert.equal(out.terminal.status, 'pending');
  });
});

describe('runBaseSyncPhase — the result the gate chain reads (Story #5880)', () => {
  const run = (result) =>
    runBaseSyncPhase({
      cwd: '/repo',
      worktreePath: '/repo/.worktrees/story-5880',
      baseBranch: 'main',
      storyBranch: 'story-5880',
      storyId: 5880,
      provider: {},
      injectedSync: async () => result,
      resolveConfigImpl: () => ({}),
      progress: () => {},
    });

  it('exposes the incoming paths and the pre-sync head as the credited commit', async () => {
    const out = await run({
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['lib/a.js'],
      preSyncHead: 'c'.repeat(40),
    });
    assert.deepEqual(out, {
      changedPaths: ['lib/a.js'],
      creditedCommit: 'c'.repeat(40),
      baselineRef: undefined,
      decision: null,
      kind: 'merge-commit',
      resolvedBaselineFiles: [],
    });
  });

  it('carries the sync kind and the baseline files it auto-resolved', async () => {
    const out = await run({
      synced: true,
      kind: 'merge-commit',
      changedPaths: ['baselines/coverage.json'],
      preSyncHead: 'c'.repeat(40),
      resolvedBaselineFiles: ['baselines/coverage.json'],
    });
    assert.equal(out.kind, 'merge-commit');
    assert.deepEqual(out.resolvedBaselineFiles, ['baselines/coverage.json']);
  });

  it('a no-op sync reports no incoming path and no credited commit', async () => {
    const out = await run({
      synced: true,
      kind: 'noop-already-current',
      changedPaths: [],
    });
    assert.deepEqual(out, {
      changedPaths: [],
      creditedCommit: null,
      baselineRef: undefined,
      decision: null,
      kind: 'noop-already-current',
      resolvedBaselineFiles: [],
    });
  });
});

describe('runBaseSyncPhase — on-conflict probe answers (Story #5954)', () => {
  const run = (probe) => {
    const lines = [];
    let synced = 0;
    const out = runBaseSyncPhase({
      cwd: '/repo',
      worktreePath: '/repo/.worktrees/story-5954',
      baseBranch: 'main',
      storyBranch: 'story-5954',
      storyId: 5954,
      provider: {},
      injectedSync: (args) =>
        syncFromBaseByMode({
          ...args,
          resolveConfigImpl: () => ON_CONFLICT,
          probeImpl: async () => probe,
          syncImpl: async () => {
            synced += 1;
            return {
              synced: true,
              kind: 'merge-commit',
              changedPaths: ['src/x.js', 'src/y.js'],
              preSyncHead: 'c'.repeat(40),
            };
          },
        }),
      resolveConfigImpl: () => ({}),
      progress: (_tag, msg) => lines.push(msg),
    });
    return out.then((result) => ({ result, lines, synced }));
  };

  for (const probe of [
    { skip: false, reason: 'conflict' },
    { skip: false, reason: 'intersects', path: 'baselines/coverage.json' },
    { skip: false, reason: 'unsupported' },
    { skip: false, reason: 'fetch-failed' },
  ]) {
    it(`merges when the probe answers ${probe.reason}`, async () => {
      const { result, lines, synced } = await run(probe);
      assert.equal(synced, 1);
      assert.equal(result.baselineRef, undefined);
      assert.deepEqual(result.changedPaths, ['src/x.js', 'src/y.js']);
      assert.deepEqual(result.decision, {
        mode: 'on-conflict',
        outcome: 'merged',
        reason: probe.reason,
        incoming: 2,
      });
      assert.ok(
        lines.some((l) => l.includes(`probe answered ${probe.reason}`)),
      );
    });
  }

  it('a skip runs no sync and carries the merge-base', async () => {
    const { result, lines, synced } = await run({
      skip: true,
      incoming: 3,
      mergeBase: 'm'.repeat(40),
    });
    assert.equal(synced, 0);
    assert.deepEqual(result.changedPaths, []);
    assert.equal(result.creditedCommit, null);
    assert.equal(result.baselineRef, 'm'.repeat(40));
    assert.equal(result.decision.outcome, 'skipped');
    assert.ok(lines.some((l) => /skipped .*3 incoming path/.test(l)));
    assert.ok(!lines.some((l) => l.startsWith('⚠️')), 'no BASE MOVED warning');
  });
});
