// The merge rule over the real gate list: what a deferral hands to CI is what
// close would have run, and a merge that cannot be deferred runs the full
// chain even with a changed-tests command set.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildDefaultGates } from '../../../../close-validation/gates.js';
import { runCloseValidationPhase } from '../close-validation.js';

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
