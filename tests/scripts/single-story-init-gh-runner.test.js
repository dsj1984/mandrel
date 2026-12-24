/**
 * Verifies that `makeGhRunner` accepts an injectable `spawnImpl` boundary so
 * its success/error handling can be unit-tested without a live `gh` binary.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { makeGhRunner } from '../../.agents/scripts/lib/single-story-sweep/protection-ctx.js';

/**
 * @param {{ status?: number|null, stdout?: string, stderr?: string }} result
 */
function makeFakeSpawn(result) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      status: result.status ?? 0,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  fn.calls = calls;
  return fn;
}

describe('protection-ctx — makeGhRunner', () => {
  it('returns stdout on a zero exit status', () => {
    const spawn = makeFakeSpawn({ status: 0, stdout: 'ok-output' });
    const run = makeGhRunner('/repo', spawn);

    const out = run(['pr', 'view', '7']);

    assert.equal(out, 'ok-output');
  });

  it('invokes the injected spawn with `gh`, the args, and a shell-free opts bag', () => {
    const spawn = makeFakeSpawn({ status: 0, stdout: '' });
    const run = makeGhRunner('/repo', spawn);

    run(['issue', 'view', '4073']);

    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].cmd, 'gh');
    assert.deepEqual(spawn.calls[0].args, ['issue', 'view', '4073']);
    assert.equal(spawn.calls[0].opts.shell, false);
    assert.equal(spawn.calls[0].opts.encoding, 'utf-8');
  });

  it('defaults the spawn cwd to the runner cwd', () => {
    const spawn = makeFakeSpawn({ status: 0, stdout: '' });
    const run = makeGhRunner('/repo-root', spawn);

    run(['pr', 'list']);

    assert.equal(spawn.calls[0].opts.cwd, '/repo-root');
  });

  it('honours a per-call cwd override', () => {
    const spawn = makeFakeSpawn({ status: 0, stdout: '' });
    const run = makeGhRunner('/repo-root', spawn);

    run(['pr', 'list'], { cwd: '/elsewhere' });

    assert.equal(spawn.calls[0].opts.cwd, '/elsewhere');
  });

  it('returns an empty string when stdout is undefined on success', () => {
    const spawn = makeFakeSpawn({ status: 0, stdout: undefined });
    const run = makeGhRunner('/repo', spawn);

    const out = run(['pr', 'list']);

    assert.equal(out, '');
  });

  it('throws with the args, exit code, and stderr on a non-zero status', () => {
    const spawn = makeFakeSpawn({ status: 1, stderr: 'boom' });
    const run = makeGhRunner('/repo', spawn);

    assert.throws(() => run(['pr', 'view', '7']), /gh pr view 7 exit 1: boom/);
  });

  it('tolerates a missing stderr on the error path', () => {
    const spawn = makeFakeSpawn({ status: 2, stderr: undefined });
    const run = makeGhRunner('/repo', spawn);

    assert.throws(() => run(['repo', 'view']), /gh repo view exit 2: /);
  });
});
