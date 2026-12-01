import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isTransientFailure,
  retryTransient,
} from '../../../.agents/scripts/lib/util/retry-transient.js';

/** An operation answering `answers` in order, the last one repeating. */
function sequenced(answers) {
  const attempts = [];
  const operation = (attempt) => {
    attempts.push(attempt);
    const answer = answers[Math.min(attempts.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { operation, attempts };
}

const failureOf = (res) => (res.status === 0 ? null : res.stderr);
const fail = (stderr) => ({ status: 1, stderr });
const OK = { status: 0, stderr: '' };

function recordSleeps() {
  const sleeps = [];
  return { sleeps, sleepFn: async (ms) => sleeps.push(ms) };
}

describe('isTransientFailure', () => {
  const transient = [
    'fatal: unable to access: Could not resolve host: github.com',
    'Connection reset by peer',
    'getaddrinfo EAI_AGAIN api.github.com',
    'HTTP 502: Bad Gateway (https://api.github.com/graphql)',
    'The requested URL returned error: 503',
    'You have exceeded a secondary rate limit',
    'HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
    'Base branch was modified. Review and try the merge again',
    'ssh: connect to host github.com port 22: Operation timed out',
  ];
  for (const text of transient) {
    it(`retries: ${text}`, () => assert.equal(isTransientFailure(text), true));
  }

  const permanent = [
    'HTTP 401: Bad credentials',
    'remote: Permission to o/r.git denied to someone.',
    'The requested URL returned error: 403',
    'GraphQL: Pull request Approving review required',
    'protected branch hook declined',
    'HTTP 404: Not Found',
    'API rate limit exceeded for user',
    'Pull request not in a state allowing auto-merge.',
    'connect: operation not permitted',
    '',
  ];
  for (const text of permanent) {
    it(`never retries: ${text || '(empty)'}`, () =>
      assert.equal(isTransientFailure(text), false));
  }

  it('reads a timed-out spawn and a gh timeout error by shape', () => {
    assert.equal(isTransientFailure({ timedOut: true }), true);
    assert.equal(isTransientFailure({ code: 'ETIMEDOUT' }), true);
    assert.equal(
      isTransientFailure({ name: 'GhExecTimeoutError', message: 'x' }),
      true,
    );
  });

  it('lets a refusal win over a transport-shaped error name', () => {
    assert.equal(
      isTransientFailure({
        name: 'GhTransportError',
        stderr: 'open /etc/gh: permission denied',
      }),
      false,
    );
  });

  it('treats null and undefined as not transient', () => {
    assert.equal(isTransientFailure(null), false);
    assert.equal(isTransientFailure(undefined), false);
  });
});

describe('retryTransient', () => {
  it('AC-1: retries a transport-class failure and returns the first success', async () => {
    const { operation, attempts } = sequenced([
      fail('Connection reset by peer'),
      fail('HTTP 502: Bad Gateway'),
      OK,
    ]);
    const { sleeps, sleepFn } = recordSleeps();
    const result = await retryTransient(operation, { failureOf, sleepFn });
    assert.deepEqual(result, OK);
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.deepEqual(sleeps, [2000, 6000]);
  });

  it('AC-1: stops at three attempts and hands back the last failure', async () => {
    const { operation, attempts } = sequenced([fail('Connection reset')]);
    const { sleepFn } = recordSleeps();
    const result = await retryTransient(operation, { failureOf, sleepFn });
    assert.equal(result.status, 1);
    assert.equal(attempts.length, 3);
  });

  for (const stderr of [
    'HTTP 401: Bad credentials',
    'remote: Permission to o/r.git denied',
    'GraphQL: Approving review required',
  ]) {
    it(`AC-1: makes exactly one attempt for: ${stderr}`, async () => {
      const { operation, attempts } = sequenced([fail(stderr), OK]);
      const result = await retryTransient(operation, {
        failureOf,
        sleepFn: async () => assert.fail('never sleeps'),
      });
      assert.equal(result.status, 1);
      assert.deepEqual(attempts, [1]);
    });
  }

  it('returns a first success without sleeping', async () => {
    const { operation, attempts } = sequenced([OK]);
    const result = await retryTransient(operation, {
      failureOf,
      sleepFn: async () => assert.fail('never sleeps'),
    });
    assert.deepEqual(result, OK);
    assert.deepEqual(attempts, [1]);
  });

  it('retries a transient throw and rethrows a permanent one at once', async () => {
    const transient = sequenced([new Error('read ECONNRESET'), OK]);
    const { sleepFn } = recordSleeps();
    assert.deepEqual(
      await retryTransient(transient.operation, { sleepFn }),
      OK,
    );
    assert.deepEqual(transient.attempts, [1, 2]);

    const permanent = sequenced([new Error('HTTP 401: Bad credentials')]);
    await assert.rejects(
      retryTransient(permanent.operation, { sleepFn }),
      /Bad credentials/,
    );
    assert.deepEqual(permanent.attempts, [1]);
  });

  it('rethrows the last transient throw once the attempts run out', async () => {
    const { operation, attempts } = sequenced([new Error('read ECONNRESET')]);
    const { sleepFn } = recordSleeps();
    await assert.rejects(retryTransient(operation, { sleepFn }), /ECONNRESET/);
    assert.equal(attempts.length, 3);
  });

  it('counts only a throw as a failure without failureOf', async () => {
    const { operation, attempts } = sequenced([fail('Connection reset')]);
    const result = await retryTransient(operation, {
      sleepFn: async () => assert.fail('never sleeps'),
    });
    assert.equal(result.status, 1);
    assert.deepEqual(attempts, [1]);
  });
});
