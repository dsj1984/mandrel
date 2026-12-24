// The changed-tests command, driven with a config loaded from a fixture
// `.agentrc.json` through the real resolver — a hand-built object hid that
// the resolver dropped `project.commands.testChanged`.

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { resolveConfig } from '../../config-resolver.js';
import { hashCommandConfig } from '../../validation-evidence.js';
import { scopedEvidenceRun, skipBranchDeposit } from '../skip-branch-test.js';
import {
  resolveTestChangedCommand,
  substituteChangedSince,
} from '../test-delta.js';

const ROOT = path.resolve('/fixture-5936');
const TEST_CHANGED = 'pnpm vitest run --changed $MANDREL_CHANGED_SINCE';

/** Resolve a fixture `.agentrc.json` held in an in-memory fs (only the two calls the resolver makes). */
function loadConfig(commands) {
  const agentrc = path.join(ROOT, '.agentrc.json');
  const body = JSON.stringify({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      ...(commands ? { commands } : {}),
    },
  });
  const fs = {
    existsSync: (p) => p === agentrc,
    readFileSync: () => body,
  };
  return resolveConfig({ cwd: ROOT, ctx: { fs } });
}

describe('resolveTestChangedCommand through the real config resolver', () => {
  it('splits a configured command into its argv', () => {
    const config = loadConfig({ testChanged: TEST_CHANGED });
    assert.deepEqual(resolveTestChangedCommand(config), {
      cmd: 'pnpm',
      args: ['vitest', 'run', '--changed', '$MANDREL_CHANGED_SINCE'],
      raw: TEST_CHANGED,
      disabled: false,
    });
  });

  for (const [label, commands] of [
    ['absent', undefined],
    ['null', { testChanged: null }],
  ]) {
    it(`is disabled when testChanged is ${label}`, () => {
      const config = loadConfig(commands);
      assert.equal(config.project.commands.testChanged, null);
      assert.equal(resolveTestChangedCommand(config).disabled, true);
    });
  }
});

const MERGE_BASE = 'd'.repeat(40);

/** A `gitSpawn`-shaped double answering `merge-base` only. */
function mergeBaseGit(result) {
  const calls = [];
  const git = (cwd, ...args) => {
    calls.push({ cwd, args });
    if (result instanceof Error) throw result;
    return result;
  };
  git.calls = calls;
  return git;
}

describe('the skip-branch deposit (Story #5961)', () => {
  it('scopes testChanged to the origin/<baseBranch> merge-base', () => {
    const config = loadConfig({ testChanged: TEST_CHANGED });
    const git = mergeBaseGit({ status: 0, stdout: `${MERGE_BASE}\n` });
    const deposit = skipBranchDeposit({
      config,
      cwd: ROOT,
      baseBranch: 'trunk',
      gitSpawnImpl: git,
    });
    assert.deepEqual(deposit.argv, [
      '--changed-since',
      MERGE_BASE,
      '--',
      ...TEST_CHANGED.split(' '),
    ]);
    assert.match(deposit.label, /testChanged since dddddddddddd/);
    assert.deepEqual(git.calls, [
      { cwd: ROOT, args: ['merge-base', 'origin/trunk', 'HEAD'] },
    ]);
  });

  for (const [label, commands] of [
    ['absent', undefined],
    ['null', { testChanged: null }],
  ]) {
    it(`falls back naming the unset command when testChanged is ${label}`, () => {
      const git = mergeBaseGit({ status: 0, stdout: MERGE_BASE });
      const deposit = skipBranchDeposit({
        config: loadConfig(commands),
        cwd: ROOT,
        baseBranch: 'main',
        gitSpawnImpl: git,
      });
      assert.match(deposit.fallback, /no `project\.commands\.testChanged`/);
      assert.deepEqual(deposit.argv, ['--', 'npm', 'test']);
      assert.equal(git.calls.length, 0);
    });
  }

  for (const [label, result] of [
    ['exits non-zero', { status: 128, stdout: '' }],
    ['prints nothing', { status: 0, stdout: '  ' }],
    ['throws', new Error('spawn failed')],
  ]) {
    it(`falls back to the full suite when merge-base ${label}`, () => {
      const deposit = skipBranchDeposit({
        config: loadConfig({ testChanged: TEST_CHANGED }),
        cwd: ROOT,
        baseBranch: 'main',
        gitSpawnImpl: mergeBaseGit(result),
      });
      assert.equal(deposit.fallback, 'merge-base unreadable');
      assert.deepEqual(deposit.argv, ['--', 'npm', 'test']);
    });
  }

  it('substitutes only the literal token and sets the env', () => {
    assert.deepEqual(
      substituteChangedSince(
        {
          cmd: 'x',
          args: [
            '--changed',
            '$MANDREL_CHANGED_SINCE',
            'a$MANDREL_CHANGED_SINCE',
          ],
        },
        MERGE_BASE,
      ),
      {
        cmd: 'x',
        args: ['--changed', MERGE_BASE, 'a$MANDREL_CHANGED_SINCE'],
        env: { MANDREL_CHANGED_SINCE: MERGE_BASE },
      },
    );
  });

  it('credits the scoped run under the full-suite identity', () => {
    const [cmd, ...args] = TEST_CHANGED.split(' ');
    const run = scopedEvidenceRun({
      cmd,
      args,
      since: MERGE_BASE,
      config: loadConfig({ testChanged: TEST_CHANGED }),
      cwd: ROOT,
    });
    assert.deepEqual(run.cmdArgs, ['vitest', 'run', '--changed', MERGE_BASE]);
    assert.deepEqual(run.env, { MANDREL_CHANGED_SINCE: MERGE_BASE });
    assert.deepEqual(run.note, { scope: 'delta', since: MERGE_BASE });
    assert.equal(
      run.configHash,
      hashCommandConfig({ cmd: 'npm', args: ['test'], cwd: ROOT }),
    );
  });
});
