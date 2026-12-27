// The checks that would have caught two silent harness gaps.
//
//   1. Divergent runner flags. `run-tests.js` passed
//      `--experimental-test-module-mocks`; the coverage runner had to be kept
//      in step by hand. A flag that decides whether `t.mock.module` works
//      decides whether a test can execute at all, so a divergence makes a
//      suite pass under `npm test` and fail under `npm run test:coverage` —
//      the *required* CI job — with no source defect anywhere.
//
//   2. Inert preflight hooks. `.npmrc` sets `ignore-scripts=true` as
//      supply-chain defence (CWE-1357). That also suppresses npm's `pre*`
//      lifecycle hooks, so `pretest`, `pretest:quick` and `pretest:integration`
//      never fired for any tier. The preflight is invoked by the runners now,
//      and these tests are what prove it executes rather than merely existing.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, test } from 'node:test';

import { gitSync } from '../../.agents/scripts/lib/git-utils.js';
import { Logger } from '../../.agents/scripts/lib/Logger.js';
import {
  resolveTestConcurrency,
  runTierPreflight,
  TEST_CONCURRENCY_MAX,
  TEST_CONCURRENCY_MIN,
  TEST_RUNNER_FLAGS,
} from '../../.agents/scripts/lib/test-runner-contract.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

describe('TEST_RUNNER_FLAGS — the one flag declaration', () => {
  test('carries the module-mock flag every runner needs', () => {
    assert.ok(TEST_RUNNER_FLAGS.includes('--experimental-test-module-mocks'));
    assert.ok(TEST_RUNNER_FLAGS.includes('--test'));
  });

  test('is frozen, so no runner can mutate the shared set at import time', () => {
    assert.ok(Object.isFrozen(TEST_RUNNER_FLAGS));
  });

  test('derives --test-concurrency from the clamped host resolver', () => {
    const flag = TEST_RUNNER_FLAGS.find((f) =>
      f.startsWith('--test-concurrency='),
    );
    assert.ok(flag, 'TEST_RUNNER_FLAGS must carry --test-concurrency=N');
    assert.equal(Number(flag.split('=')[1]), resolveTestConcurrency());
  });

  test('resolveTestConcurrency clamps to the declared bounds', () => {
    assert.equal(resolveTestConcurrency(0), TEST_CONCURRENCY_MIN);
    assert.equal(resolveTestConcurrency(-4), TEST_CONCURRENCY_MIN);
    assert.equal(
      resolveTestConcurrency(TEST_CONCURRENCY_MAX + 10),
      TEST_CONCURRENCY_MAX,
    );
    const mid = Math.floor((TEST_CONCURRENCY_MIN + TEST_CONCURRENCY_MAX) / 2);
    assert.equal(resolveTestConcurrency(mid), mid);
  });
});

/** A git runner answering every call with one result, and its recorded calls. */
function gitAnswering(result) {
  const calls = [];
  const git = (cwd, ...args) => {
    calls.push({ cwd, args });
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  return { git, calls };
}

describe('runTierPreflight — core.bare', () => {
  let printed;
  beforeEach((t) => {
    printed = [];
    t.mock.method(Logger, 'error', (msg) => printed.push(msg));
  });

  test('a bare checkout is refused with exit 2 and the printed fix', () => {
    const { git, calls } = gitAnswering({ stdout: 'true' });
    assert.equal(runTierPreflight({ repoRoot: '/repo', git }), 2);
    assert.deepEqual(calls, [
      { cwd: '/repo', args: ['config', '--get', 'core.bare'] },
    ]);
    assert.match(printed.join('\n'), /git config --unset core\.bare/);
  });

  for (const [name, answer] of [
    ['unset', { status: 1 }],
    ['false', { stdout: 'false' }],
    ['unreadable', { status: 128, stderr: 'fatal: bad config line 1' }],
    // Output beside a failed read is not an answer.
    ['a failed read that printed true', { status: 128, stdout: 'true' }],
  ]) {
    test(`the tier starts when core.bare is ${name}`, () => {
      const { git } = gitAnswering(answer);
      assert.equal(runTierPreflight({ repoRoot: '/repo', git }), 0);
      assert.deepEqual(printed, []);
    });
  }

  test('reads a real repository, and the printed command clears the refusal', () => {
    const repoRoot = makeTempDir('tier-preflight-');
    const preflight = () => runTierPreflight({ repoRoot });
    assert.equal(preflight(), 0, 'no repository is an unreadable answer');
    gitSync(repoRoot, 'init', '-q');
    assert.equal(preflight(), 0);
    gitSync(repoRoot, 'config', 'core.bare', 'true');
    assert.equal(preflight(), 2);
    const [, command] = /\$ git (.+)/.exec(printed.join('\n'));
    gitSync(repoRoot, ...command.trim().split(' '));
    assert.equal(preflight(), 0);
  });
});

test('package.json declares no pretest* script that could never fire', () => {
  // `ignore-scripts=true` suppresses npm's `pre*` hooks, so such a script
  // looks like a gate and never runs.
  const pkg = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(
    Object.keys(pkg.scripts).filter((name) => name.startsWith('pretest')),
    [],
    'invoke the preflight from lib/test-runner-contract.js instead',
  );
});
