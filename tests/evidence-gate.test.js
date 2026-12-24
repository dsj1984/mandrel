import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import {
  parseWrapperArgs,
  runEvidenceGate,
  splitOnDashDash,
} from '../.agents/scripts/evidence-gate.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

test('splitOnDashDash() partitions argv at the first --', () => {
  const { wrapperArgs, runnerArgs } = splitOnDashDash([
    '--scope-id',
    '817',
    '--gate',
    'lint',
    '--',
    'npm',
    'run',
    'lint',
  ]);
  assert.deepEqual(wrapperArgs, ['--scope-id', '817', '--gate', 'lint']);
  assert.deepEqual(runnerArgs, ['npm', 'run', 'lint']);
});

test('splitOnDashDash() returns empty runner side when -- is missing', () => {
  const { wrapperArgs, runnerArgs } = splitOnDashDash(['--gate', 'lint']);
  assert.deepEqual(wrapperArgs, ['--gate', 'lint']);
  assert.deepEqual(runnerArgs, []);
});

test('parseWrapperArgs() coerces --scope-id and toggles --no-evidence', () => {
  const args = parseWrapperArgs([
    '--standalone',
    '--scope-id',
    '817',
    '--gate',
    'lint',
    '--no-evidence',
  ]);
  assert.equal(args.scopeId, 817);
  assert.equal(args.gate, 'lint');
  assert.equal(args.useEvidence, false);
});

test('parseWrapperArgs() defaults --no-evidence to false (evidence ON)', () => {
  const args = parseWrapperArgs([
    '--standalone',
    '--scope-id',
    '817',
    '--gate',
    'test',
  ]);
  assert.equal(args.useEvidence, true);
});

test('parseWrapperArgs() reads --changed-since, null when absent (Story #5961)', () => {
  const sha = 'a'.repeat(40);
  assert.equal(
    parseWrapperArgs(['--gate', 'test', '--changed-since', sha]).changedSince,
    sha,
  );
  assert.equal(parseWrapperArgs(['--gate', 'test']).changedSince, null);
});

test('parseWrapperArgs() yields scopeId=null on non-positive input', () => {
  assert.equal(parseWrapperArgs(['--scope-id', '0']).scopeId, null);
  assert.equal(parseWrapperArgs(['--scope-id', 'abc']).scopeId, null);
  assert.equal(parseWrapperArgs([]).scopeId, null);
});

test('parseWrapperArgs() parses --standalone (Story #4250)', () => {
  const args = parseWrapperArgs([
    '--standalone',
    '--scope-id',
    '4250',
    '--gate',
    'lint',
  ]);
  assert.equal(args.standalone, true);
  assert.equal(args.scopeId, 4250);
});

test('parseWrapperArgs() defaults --standalone to false', () => {
  assert.equal(parseWrapperArgs(['--scope-id', '4250']).standalone, false);
});

/**
 * A pass is kept for the content the gate read, never for the commit it ran
 * at: a reworded commit, or a baselines-only one for a gate that never reads
 * them, costs nothing; any other change does.
 */
describe('a pass is keyed on content', () => {
  const store = { cwd: null };
  const world = { code: 'a', rows: 'b' };
  const git = (_cwd, verb) =>
    verb === 'status'
      ? { status: 0, stdout: '' }
      : {
          status: 0,
          stdout: `040000 tree ${world.rows}\tbaselines\n040000 tree ${world.code}\tsrc`,
        };
  /** Whether replaying `gate` over the world as it stands spawns it. */
  async function spawns(gate) {
    let spawned = false;
    const quiet = () => {};
    await runEvidenceGate(
      {
        scopeId: 5278,
        standalone: true,
        gate,
        useEvidence: true,
        cwd: store.cwd,
        worktreePath: '/repo/.worktrees/story-5278',
        runnerArgs: ['npm', 'run', gate],
      },
      {
        gitSpawnFn: git,
        spawnFn: () => {
          spawned = true;
          return { status: 0 };
        },
        logger: { info: quiet, warn: quiet, error: quiet, fatal: quiet },
      },
    );
    return spawned;
  }
  const reset = () => {
    store.cwd = makeTempDir('evidence-content-');
    Object.assign(world, { code: 'a', rows: 'b' });
  };

  test('the same content is not checked twice, whatever the commit', async () => {
    reset();
    assert.equal(await spawns('lint'), true);
    assert.equal(await spawns('lint'), false);
  });

  test('changed content is checked again', async () => {
    reset();
    await spawns('lint');
    world.code = 'changed';
    assert.equal(await spawns('lint'), true);
  });

  test('a change to baselines/ alone spares typecheck, not lint', async () => {
    reset();
    await spawns('typecheck');
    await spawns('lint');
    world.rows = 'changed';
    assert.equal(await spawns('typecheck'), false);
    assert.equal(await spawns('lint'), true);
  });
});
