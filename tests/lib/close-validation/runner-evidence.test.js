/**
 * The close runner's two credit seams.
 *
 * These are asserted at the runner, not at `validation-evidence.js`: a unit
 * test on the store can only show that a fingerprint match grants a skip, not
 * that anything ever supplies one.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { runEvidenceGate } from '../../../.agents/scripts/evidence-gate.js';
import { runCloseValidation } from '../../../.agents/scripts/lib/close-validation/runner.js';
import { closeTestGate } from '../../../.agents/scripts/lib/close-validation/skip-branch-test.js';
import { __setGitRunners } from '../../../.agents/scripts/lib/git-utils.js';
import { hashCommandConfig } from '../../../.agents/scripts/lib/validation-evidence.js';

const TREE = `tree:${'a'.repeat(40)}`;

/** A single-gate run with every evidence collaborator injected. */
function harness({
  gates,
  treeFingerprint = TREE,
  headSha = 'c'.repeat(40),
  shouldSkip = () => ({ skip: false, reason: 'no-record' }),
  runner = async () => ({ status: 0 }),
} = {}) {
  const recorded = [];
  const probed = [];
  return {
    recorded,
    probed,
    run: () =>
      runCloseValidation({
        cwd: '/repo',
        gates,
        storyId: 5278,
        standalone: true,
        runner,
        getHeadSha: () => headSha,
        getTreeFingerprint: () => treeFingerprint,
        shouldSkip: (input) => {
          probed.push(input);
          return shouldSkip(input);
        },
        recordPass: (record) => recorded.push(record),
      }),
  };
}

describe('runCloseValidation — evidence is keyed on content (Story #5278)', () => {
  it('AC-8: supplies the tree fingerprint to every gate it probes and records', async () => {
    const h = harness({
      gates: [
        { name: 'lint', cmd: 'npm', args: ['run', 'lint'] },
        { name: 'format', cmd: 'npm', args: ['run', 'format:check'] },
      ],
    });
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.deepEqual(
      h.probed.map((p) => p.inputFingerprint),
      [TREE, TREE],
      'a null here is the pre-#5278 defect: nothing ever set the field',
    );
    assert.deepEqual(
      h.recorded.map((r) => r.inputFingerprint),
      [TREE, TREE],
      'and the deposit must carry it, or the next read has nothing to match',
    );
  });

  it('AC-8: a fingerprint match is reported as skipped, not re-run', async () => {
    let spawns = 0;
    const h = harness({
      gates: [{ name: 'lint', cmd: 'npm', args: ['run', 'lint'] }],
      shouldSkip: (input) =>
        input.inputFingerprint === TREE
          ? { skip: true, reason: 'fingerprint-match', record: {} }
          : { skip: false, reason: 'sha-mismatch', record: {} },
      runner: async () => {
        spawns += 1;
        return { status: 0 };
      },
    });
    const result = await h.run();
    assert.equal(spawns, 0);
    assert.deepEqual(
      result.skipped.map((s) => s.reason),
      ['fingerprint-match'],
    );
  });

  it('a gate carrying its own fingerprint keeps it', async () => {
    const h = harness({
      gates: [
        {
          name: 'lint',
          cmd: 'npm',
          args: ['run', 'lint'],
          inputFingerprint: 'own:1',
        },
      ],
    });
    await h.run();
    assert.equal(h.probed[0].inputFingerprint, 'own:1');
  });

  it('an unreadable tree falls back to SHA-only behaviour', async () => {
    const h = harness({
      gates: [{ name: 'lint', cmd: 'npm', args: ['run', 'lint'] }],
      treeFingerprint: null,
    });
    await h.run();
    assert.equal(h.probed[0].inputFingerprint, null);
    assert.equal(h.recorded[0].inputFingerprint, null);
  });
});

describe('runCloseValidation — a pre-decided gate skip (Story #5278)', () => {
  // AC-2's runner half. The gate list decides that coverage-capture will take
  // its own incremental skip; the runner must then REPORT it as skipped —
  // never omit it (a missing gate reads as a passing one) and never spawn it
  // to discover the same thing minutes later.
  it('AC-2: records a `skip`-marked gate with its reason and never spawns it', async () => {
    let spawns = 0;
    const h = harness({
      gates: [
        {
          name: 'coverage-capture',
          cmd: 'node',
          args: ['.agents/scripts/coverage-capture.js'],
          skip: { reason: 'incremental-no-crap-changes' },
        },
        { name: 'test', cmd: 'npm', args: ['test'], fullSuiteLock: true },
      ],
      runner: async () => {
        spawns += 1;
        return { status: 0 };
      },
    });
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.deepEqual(result.skipped, [
      {
        gate: result.skipped[0].gate,
        reason: 'incremental-no-crap-changes',
      },
    ]);
    assert.equal(result.skipped[0].gate.name, 'coverage-capture');
    assert.equal(spawns, 1, 'the `test` gate in its place still runs');
  });

  it('AC-2: a failing `test` gate beside a skipped capture fails the close', async () => {
    const h = harness({
      gates: [
        {
          name: 'coverage-capture',
          cmd: 'node',
          args: ['x'],
          skip: { reason: 'incremental-no-crap-changes' },
        },
        { name: 'test', cmd: 'npm', args: ['test'], fullSuiteLock: true },
      ],
      runner: async () => ({ status: 1 }),
    });
    const result = await h.run();
    assert.equal(result.ok, false, 'a tests-only Story must not close green');
    assert.equal(result.failed[0].gate.name, 'test');
  });
});

describe('runCloseValidation — the post-wait re-probe (Story #5278)', () => {
  // AC-7's runner half: only the full-suite gate can end up waiting on the
  // host lock, and only it is expensive enough for the wait to change the
  // answer, so only it is handed a re-probe.
  it('AC-7: hands the full-suite gate a probe that re-asks the evidence store', async () => {
    const seen = [];
    let evidenceReady = false;
    const h = harness({
      gates: [
        { name: 'test', cmd: 'npm', args: ['test'], fullSuiteLock: true },
      ],
      shouldSkip: () =>
        evidenceReady
          ? { skip: true, reason: 'evidence-match', record: {} }
          : { skip: false, reason: 'no-record' },
      runner: async (_cmd, _args, opts) => {
        seen.push(opts);
        // Stand in for the wait: a sibling deposited the record while we
        // queued behind its suite.
        evidenceReady = true;
        return opts.skipIfSatisfied() ?? { status: 0 };
      },
    });
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.equal(typeof seen[0].skipIfSatisfied, 'function');
  });

  it('no probe is attached to a gate that cannot wait on the lock', async () => {
    const seen = [];
    const h = harness({
      gates: [{ name: 'lint', cmd: 'npm', args: ['run', 'lint'] }],
      runner: async (_cmd, _args, opts) => {
        seen.push(opts);
        return { status: 0 };
      },
    });
    await h.run();
    assert.equal(
      'skipIfSatisfied' in seen[0],
      false,
      'a cheap gate re-probing would be pure overhead on the hot path',
    );
  });
});

describe('runCloseValidation — the delta re-credit identity (Story #5880)', () => {
  const deltaGate = {
    name: 'test',
    label: 'test (delta since abcdef012345, 2 incoming path(s))',
    cmd: 'pnpm',
    args: ['vitest', 'run', '--changed', 'abcdef0123456789'],
    env: { MANDREL_CHANGED_SINCE: 'abcdef0123456789' },
    evidenceIdentity: { cmd: 'npm', args: ['test'] },
    evidenceNote: { scope: 'delta', since: 'abcdef0123456789' },
  };
  const fullHash = hashCommandConfig({
    cmd: 'npm',
    args: ['test'],
    cwd: '/repo',
  });

  it('AC-2: probes and records under the full-suite identity, noted as a delta', async () => {
    const spawned = [];
    const h = harness({
      gates: [deltaGate],
      runner: async (cmd, args, opts) => {
        spawned.push({ cmd, args, env: opts.env });
        return { status: 0 };
      },
    });
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.deepEqual(spawned, [
      {
        cmd: 'pnpm',
        args: ['vitest', 'run', '--changed', 'abcdef0123456789'],
        env: { MANDREL_CHANGED_SINCE: 'abcdef0123456789' },
      },
    ]);
    assert.equal(h.probed[0].configHash, fullHash);
    assert.equal(h.recorded[0].configHash, fullHash);
    assert.equal(h.recorded[0].scope, 'delta');
    assert.equal(h.recorded[0].since, 'abcdef0123456789');
    assert.equal(h.recorded[0].inputFingerprint, TREE);
  });

  it('AC-2: a re-close on the credited tree skips the delta gate', async () => {
    let spawns = 0;
    const h = harness({
      gates: [deltaGate],
      shouldSkip: (input) =>
        input.configHash === fullHash
          ? { skip: true, reason: 'fingerprint-match', record: {} }
          : { skip: false, reason: 'no-record' },
      runner: async () => {
        spawns += 1;
        return { status: 0 };
      },
    });
    const result = await h.run();
    assert.equal(spawns, 0);
    assert.deepEqual(
      result.skipped.map((s) => s.gate.name),
      ['test'],
    );
  });

  it('AC-4: a red delta run fails like a red full run and logs its label', async () => {
    const lines = [];
    const result = await runCloseValidation({
      cwd: '/repo',
      gates: [{ ...deltaGate, hint: 'delta hint' }],
      runner: async () => ({ status: 1 }),
      log: (m) => lines.push(m),
      useEvidence: false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failed[0].gate.name, 'test');
    assert.equal(result.failed[0].gate.hint, 'delta hint');
    assert.ok(
      lines.some((l) =>
        l.includes('▶ test (delta since abcdef012345, 2 incoming path(s))'),
      ),
    );
  });
});

describe('the skip-branch scoped deposit credits close at the same HEAD (Story #5961)', () => {
  it("a green `evidence-gate --changed-since` run skips close's scoped `test` gate without spawning", async () => {
    const head = 'c'.repeat(40);
    const since = 'd'.repeat(40);
    // A cwd `path.resolve` rewrites on every platform (a Windows drive does
    // the same to any POSIX path): both sides must hash it identically.
    const worktree = '/repo/.worktrees/x/../story-5961';
    const config = { project: { commands: { test: 'npm test' } } };
    const testChanged = {
      cmd: 'pnpm',
      args: ['vitest', '--changed', '$MANDREL_CHANGED_SINCE'],
      raw: 'pnpm vitest',
    };
    const store = [];
    const silent = { info() {}, warn() {}, error() {}, fatal() {} };
    await runEvidenceGate(
      {
        scopeId: 5961,
        standalone: true,
        gate: 'test',
        useEvidence: true,
        cwd: '/repo',
        worktreePath: worktree,
        runnerArgs: [testChanged.cmd, ...testChanged.args],
        changedSince: since,
      },
      {
        gitSpawnFn: (_cwd, verb) =>
          verb === 'status'
            ? { status: 0, stdout: '' }
            : { status: 0, stdout: head },
        runSuiteFn: async () => 0,
        shouldSkipFn: () => ({ skip: false }),
        recordPassFn: (record) => store.push(record),
        loadConfigFn: () => config,
        logger: silent,
      },
    );
    assert.equal(store.length, 1);
    assert.equal(store[0].scope, 'delta');

    let spawned = 0;
    const result = await runCloseValidation({
      cwd: '/repo',
      worktreePath: worktree,
      gates: [closeTestGate(config, { testChanged, since })],
      storyId: 5961,
      standalone: true,
      runner: async () => {
        spawned += 1;
        return { status: 0 };
      },
      getHeadSha: () => head,
      getTreeFingerprint: () => store[0].inputFingerprint,
      shouldSkip: (q) => {
        const hit = store.find(
          (r) =>
            r.gateName === q.gateName &&
            r.sha === q.currentSha &&
            r.configHash === q.configHash,
        );
        return hit
          ? { skip: true, reason: 'evidence-match', record: hit }
          : { skip: false };
      },
      recordPass: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(
      spawned,
      0,
      'close must not spawn a suite the deposit credited',
    );
  });
});

describe('the HEAD sha the evidence is keyed on', () => {
  afterEach(() => __setGitRunners(execFileSync, spawnSync));

  /** One close gate over the default HEAD reader, with git's answer faked. */
  async function closeOver(gitAnswer) {
    const seen = { git: [], probed: [], recorded: [], spawns: 0 };
    __setGitRunners(execFileSync, (_cmd, args, { cwd }) => {
      seen.git.push({ cwd, args });
      return gitAnswer();
    });
    const result = await runCloseValidation({
      cwd: '/repo',
      worktreePath: '/worktree',
      gates: [{ name: 'lint', cmd: 'npm', args: ['run', 'lint'] }],
      storyId: 1,
      standalone: true,
      runner: async () => {
        seen.spawns += 1;
        return { status: 0 };
      },
      getTreeFingerprint: () => TREE,
      shouldSkip: (input) => {
        seen.probed.push(input.currentSha);
        return { skip: false };
      },
      recordPass: (record) => seen.recorded.push(record.sha),
    });
    assert.equal(result.ok, true);
    return seen;
  }

  it("is the worktree's trimmed `git rev-parse HEAD`", async () => {
    const seen = await closeOver(() => ({ status: 0, stdout: 'abc1234\n' }));
    assert.deepEqual(seen.git, [
      { cwd: '/worktree', args: ['rev-parse', 'HEAD'] },
    ]);
    assert.deepEqual(seen.probed, ['abc1234']);
    assert.deepEqual(seen.recorded, ['abc1234']);
  });

  for (const [name, gitAnswer] of [
    ['git exits non-zero', () => ({ status: 128, stdout: 'abc1234' })],
    ['stdout is empty', () => ({ status: 0, stdout: '' })],
    ['stdout is whitespace', () => ({ status: 0, stdout: '   \n' })],
    ['stdout is undefined', () => ({ status: 0, stdout: undefined })],
    [
      'the spawn throws',
      () => {
        throw new Error('spawn ENOENT');
      },
    ],
  ]) {
    it(`runs the gate without touching the store when ${name}`, async () => {
      const { spawns, probed, recorded } = await closeOver(gitAnswer);
      assert.deepEqual(
        { spawns, probed, recorded },
        { spawns: 1, probed: [], recorded: [] },
      );
    });
  }
});
