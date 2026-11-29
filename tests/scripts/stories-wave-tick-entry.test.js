/** stories-wave-tick CLI wiring: flag dispatch, the failure line, exit codes. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { failureReason } from '../../.agents/scripts/lib/wave-runner/tick-reports.js';
import { runBeat } from '../../.agents/scripts/stories-wave-tick.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'stories-wave-tick.js');

describe('runBeat', () => {
  it('refuses a probe-mode run that also supplies flag-mode state', async () => {
    const { envelope, exitCode } = await runBeat({
      'probe-live': true,
      stories: '1',
      dag: '[]',
    });
    assert.equal(exitCode, 1);
    assert.match(envelope.inputError, /mutually exclusive with --dag/);
  });

  it('routes --probe-live to the probed beat', async () => {
    const { envelope, exitCode } = await runBeat({
      'probe-live': true,
      stories: 'not-an-id',
    });
    assert.equal(exitCode, 1);
    assert.ok(envelope.inputError);
  });

  it('routes the flag-mode graph to the flag beat', async () => {
    const { envelope, exitCode } = await runBeat({
      dag: JSON.stringify([{ id: 7, dependsOn: [] }]),
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.ready, [7]);
  });
});

describe('failureReason', () => {
  it('names the most fundamental failure first', () => {
    assert.equal(
      failureReason({ inputError: 'bad', cycleError: 'cycle' }),
      'bad',
    );
    assert.equal(failureReason({ cycleError: 'cycle' }), 'cycle');
    assert.equal(failureReason({ blockedReason: 'held' }), 'held');
    assert.equal(failureReason({ wedged: { reason: 'stuck' } }), 'stuck');
    assert.equal(failureReason({}), 'error');
  });
});

describe('CLI exit path', () => {
  it('logs the failure and exits with the beat code (real spawn)', () => {
    const dag = JSON.stringify([
      { id: 1, dependsOn: [2] },
      { id: 2, dependsOn: [1] },
    ]);
    const result = spawnSync(process.execPath, [CLI, '--dag', dag], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /stories-wave-tick: Dependency cycle detected/);
    assert.ok(JSON.parse(result.stdout).cycleError);
  });
});
