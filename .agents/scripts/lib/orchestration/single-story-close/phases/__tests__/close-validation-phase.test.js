// The phase after a base merge: over a fixed gate list, what a deferral and a
// full run each report; over the real one, that a deferral hands CI what close
// would have run, and that a merge that cannot be deferred runs the full chain
// even with a changed-tests command set.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildDefaultGates } from '../../../../close-validation/gates.js';
import { runCloseValidationPhase } from '../close-validation.js';

describe('runCloseValidationPhase — after a base merge', () => {
  const GATES = [
    { name: 'typecheck', cmd: 'node', args: [], skip: { reason: 'disabled' } },
    { name: 'lint', cmd: 'node', args: ['lint'] },
    { name: 'format', cmd: 'node', args: ['format'] },
    { name: 'test', cmd: 'node', args: ['test'] },
    { name: 'check-baselines-coverage', cmd: 'node', args: ['baselines'] },
  ];

  async function phase(decision, gates = GATES) {
    const calls = { ran: 0, asked: [], records: [], progress: [] };
    const run = runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: '/main/repo/.worktrees/story-6476',
      config: {},
      baseBranch: 'main',
      storyId: 6476,
      baseSync: { kind: 'merge-commit' },
      onRevalidation: (record) => calls.records.push(record),
      progress: (_tag, msg) => calls.progress.push(msg),
      buildDefaultGates: () => gates,
      decideRevalidation: async (args) => {
        calls.asked.push(args);
        return decision;
      },
      runCloseValidation: () => {
        calls.ran += 1;
        return { ok: true, failed: [], skipped: [] };
      },
    });
    return { out: await run, calls };
  }

  const deferral = {
    applied: 'deferred-to-ci',
    reason: 'conflict-free-merge',
    ciChecks: ['ci'],
    coverageReason: null,
  };

  it('starts nothing and reports every registered gate deferred, none passed', async () => {
    const { out, calls } = await phase(deferral);
    assert.equal(calls.ran, 0);
    assert.deepEqual(out.gates, {
      typecheck: 'skipped',
      lint: 'deferred',
      format: 'deferred',
      test: 'deferred',
      'check-baselines-coverage': 'deferred',
    });
    const record = {
      applied: 'deferred-to-ci',
      reason: 'conflict-free-merge',
      ciChecks: ['ci'],
      deferredGates: ['lint', 'format', 'test', 'check-baselines-coverage'],
    };
    assert.deepEqual(out.revalidation, record);
    assert.deepEqual(calls.records, [record]);
    assert.equal(out.coverageDeferred, 'base-sync-ci');
    assert.equal(out.pending, false);
    assert.ok(calls.progress.some((m) => /required checks \(ci\)/.test(m)));
    assert.equal(calls.asked[0].cwd, '/main/repo/.worktrees/story-6476');
  });

  it("keeps the handoff's coverage reason, and claims none with no suite gate", async () => {
    const kept = await phase({ ...deferral, coverageReason: 'over-budget' });
    assert.equal(kept.out.coverageDeferred, 'over-budget');
    const noSuite = await phase(deferral, GATES.slice(0, 3));
    assert.equal(noSuite.out.coverageDeferred, null);
  });

  it('runs every gate when nothing may be deferred, and says why', async () => {
    const { out, calls } = await phase({
      applied: 'full',
      reason: 'conflict-resolved',
      detail: 'baselines/crap.json',
      ciChecks: [],
    });
    assert.equal(calls.ran, 1);
    assert.equal(out.gates.lint, 'passed');
    assert.equal(out.coverageDeferred, null);
    assert.deepEqual(out.revalidation, {
      applied: 'full',
      reason: 'conflict-resolved',
      detail: 'baselines/crap.json',
      ciChecks: [],
      deferredGates: [],
    });
    assert.ok(
      calls.progress.some((m) =>
        m.includes('(conflict-resolved: baselines/crap.json)'),
      ),
    );
  });

  it('reports no revalidation when nothing was merged', async () => {
    const label = 'test (testChanged since abc)';
    const { out, calls } = await phase(null, [{ ...GATES[3], label }]);
    assert.ok(calls.progress.includes(label), 'a scoped gate is named');
    assert.equal(calls.ran, 1);
    assert.equal(out.revalidation, null);
    assert.deepEqual(calls.records, []);
  });
});

const MERGE = {
  kind: 'merge-commit',
  changedPaths: ['src/b.js'],
  creditedCommit: 'c'.repeat(40),
  resolvedBaselineFiles: [],
};
const CONFIG = {
  project: { commands: { testChanged: 'pnpm vitest run --changed' } },
};

async function runPhase(decision, { packageScripts = {} } = {}) {
  let ran = null;
  const out = await runCloseValidationPhase({
    cwd: '/repo',
    worktreePath: '/repo/.worktrees/story-6476',
    config: CONFIG,
    baseBranch: 'main',
    storyId: 6476,
    baseSync: MERGE,
    progress: () => {},
    createGateLogSink: () => ({
      log: () => {},
      flush: async () => {},
      digest: () => '',
      replay: () => {},
    }),
    decideRevalidation: async () => decision,
    buildDefaultGates: (opts) =>
      buildDefaultGates({
        ...opts,
        packageScripts,
        presentBaselines: ['coverage', 'crap'],
        gitSpawnImpl: () => ({ status: 1, stdout: '' }),
        shouldSkipImpl: () => ({ skip: true, reason: 'credited' }),
        getChangedFilesImpl: () => ['src/a.js'],
      }),
    runCloseValidation: async ({ gates }) => {
      ran = gates;
      return { ok: true, failed: [], skipped: [] };
    },
  });
  return { out, ran };
}

const EVERY_GATE = {
  applied: 'full',
  reason: 'no-ready-handoff',
  ciChecks: [],
};
const LEFT_TO_CI = {
  applied: 'deferred-to-ci',
  reason: 'conflict-free-merge',
  ciChecks: ['ci'],
};

describe('close-validation phase — a base merge over the real gate list', () => {
  for (const [suite, packageScripts] of [
    ['test', {}],
    ['coverage-capture', { 'test:coverage': 'c8 node --test' }],
  ]) {
    it(`leaves the whole chain to CI, the ${suite} suite included`, async () => {
      const { out, ran } = await runPhase(LEFT_TO_CI, { packageScripts });
      assert.equal(ran, null, 'no gate runs');
      const { deferredGates } = out.revalidation;
      for (const name of ['typecheck', 'lint', 'format', suite]) {
        assert.ok(deferredGates.includes(name), name);
      }
      assert.ok(deferredGates.some((n) => n.startsWith('check-baselines')));
      const outcomes = new Set(Object.values(out.gates));
      assert.deepEqual([...outcomes], ['deferred']);
    });
  }

  it('a merge that cannot be deferred runs the full suite, not testChanged', async () => {
    const { out, ran } = await runPhase(EVERY_GATE);
    const [test, ...rest] = ran.filter((g) => g.name === 'test');
    assert.equal(rest.length, 0, 'exactly one test gate');
    assert.deepEqual([test.cmd, ...test.args], ['npm', 'test']);
    assert.equal(test.evidenceNote, undefined);
    assert.equal(out.revalidation.reason, 'no-ready-handoff');
  });
});
