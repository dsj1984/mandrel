import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import {
  __setGitRunners,
  __setSleep,
  gitFetchWithRetry,
} from '../../.agents/scripts/lib/git-utils.js';

const sleepCalls = [];
__setSleep(async (ms) => {
  sleepCalls.push(ms);
});

after(() => {
  __setGitRunners(execFileSync, spawnSync);
  __setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)), {
    jitter: 0.5,
  });
});

function installScriptedSpawn(results) {
  const calls = [];
  __setGitRunners(
    () => '',
    (_cmd, args) => {
      calls.push(args);
      if (calls.length > results.length) {
        throw new Error(`Unexpected extra git call: ${args.join(' ')}`);
      }
      return results[calls.length - 1];
    },
  );
  return calls;
}

const OK = { status: 0, stdout: '', stderr: '' };
const CONTENTION = {
  status: 128,
  stdout: '',
  stderr: "error: Unable to create '/repo/.git/packed-refs.lock': File exists.",
};
const OTHER_FAILURE = {
  status: 1,
  stdout: '',
  stderr: 'fatal: could not read from remote repository',
};

describe('gitFetchWithRetry', () => {
  it('returns on first success without retrying', async () => {
    sleepCalls.length = 0;
    const calls = installScriptedSpawn([OK]);
    const res = await gitFetchWithRetry('/repo', 'origin');
    assert.equal(res.status, 0);
    assert.equal(res.attempts, 1);
    assert.equal(calls.length, 1);
    assert.equal(sleepCalls.length, 0);
  });

  it('retries packed-refs contention up to 3 times, then succeeds', async () => {
    sleepCalls.length = 0;
    const calls = installScriptedSpawn([CONTENTION, CONTENTION, OK]);
    const res = await gitFetchWithRetry('/repo', 'origin');
    assert.equal(res.status, 0);
    assert.equal(res.attempts, 3);
    assert.equal(calls.length, 3);
    assert.deepEqual(sleepCalls, [250, 500]);
  });

  it('gives up after 4 attempts (3 retries) on persistent contention', async () => {
    sleepCalls.length = 0;
    const calls = installScriptedSpawn([
      CONTENTION,
      CONTENTION,
      CONTENTION,
      CONTENTION,
    ]);
    const res = await gitFetchWithRetry('/repo', 'origin');
    assert.equal(res.status, 128);
    assert.equal(res.attempts, 4);
    assert.equal(calls.length, 4);
    assert.deepEqual(sleepCalls, [250, 500, 1000]);
  });

  it('does NOT retry on unrelated failures', async () => {
    sleepCalls.length = 0;
    const calls = installScriptedSpawn([OTHER_FAILURE]);
    const res = await gitFetchWithRetry('/repo', 'origin');
    assert.equal(res.status, 1);
    assert.equal(res.attempts, 1);
    assert.equal(calls.length, 1, 'must not retry unrelated errors');
    assert.equal(sleepCalls.length, 0);
  });

  it('also retries on "cannot lock ref" signature', async () => {
    sleepCalls.length = 0;
    const cannotLock = {
      status: 128,
      stdout: '',
      stderr: "error: cannot lock ref 'refs/remotes/origin/main'",
    };
    installScriptedSpawn([cannotLock, OK]);
    const res = await gitFetchWithRetry('/repo', 'origin');
    assert.equal(res.status, 0);
    assert.equal(res.attempts, 2);
  });
});
