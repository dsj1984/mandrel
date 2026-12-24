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
import path from 'node:path';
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

function recordingSpawn(statuses = []) {
  const calls = [];
  let i = 0;
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const status = statuses[i] ?? 0;
    i += 1;
    return typeof status === 'object' ? status : { status };
  };
  return { spawn, calls };
}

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

const TIERS = ['full', 'quick', 'integration', 'e2e'];

/** A git runner answering every call with one result, and its recorded calls. */
function gitAnswering(result) {
  const calls = [];
  const git = (cwd, ...args) => {
    calls.push({ cwd, args });
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  return { git, calls };
}

const { git: notBare } = gitAnswering({ stdout: 'false' });

describe('runTierPreflight — core.bare', () => {
  let printed;
  beforeEach((t) => {
    printed = [];
    t.mock.method(Logger, 'error', (msg) => printed.push(msg));
  });

  for (const tier of TIERS) {
    test(`the ${tier} tier refuses with exit 2 and prints the fix`, () => {
      const { git, calls } = gitAnswering({ stdout: 'true' });
      const { spawn, calls: spawned } = recordingSpawn();
      assert.equal(
        runTierPreflight({ tier, repoRoot: '/repo', spawn, git }),
        2,
      );
      assert.deepEqual(calls, [
        { cwd: '/repo', args: ['config', '--get', 'core.bare'] },
      ]);
      assert.deepEqual(spawned, [], 'nothing may start after a refusal');
      assert.match(printed.join('\n'), /git config --unset core\.bare/);
    });

    for (const [name, answer] of [
      ['unset', { status: 1 }],
      ['false', { stdout: 'false' }],
      ['unreadable', { status: 128, stderr: 'fatal: bad config line 1' }],
      // Output beside a failed read is not an answer.
      ['a failed read that printed true', { status: 128, stdout: 'true' }],
    ]) {
      test(`the ${tier} tier starts when core.bare is ${name}`, () => {
        const { git } = gitAnswering(answer);
        const { spawn } = recordingSpawn();
        assert.equal(
          runTierPreflight({ tier, repoRoot: '/repo', spawn, git }),
          0,
        );
        assert.deepEqual(printed, []);
      });
    }
  }

  test('reads a real repository, and the printed command clears the refusal', () => {
    const repoRoot = makeTempDir('tier-preflight-');
    const preflight = () => runTierPreflight({ tier: 'quick', repoRoot });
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

describe('runTierPreflight — the skills validator', () => {
  const run = (opts) =>
    runTierPreflight({ repoRoot: '/repo', git: notBare, ...opts });

  test('the full tier runs it with the node binary it was given', () => {
    const { spawn, calls } = recordingSpawn();
    assert.equal(run({ tier: 'full', spawn, execPath: '/usr/bin/node' }), 0);
    assert.deepEqual(calls, [
      {
        cmd: '/usr/bin/node',
        args: [path.join('/repo', '.agents/scripts/validate-skills.js')],
        opts: { cwd: '/repo', stdio: 'inherit' },
      },
    ]);
  });

  test('no other tier runs it', () => {
    for (const tier of TIERS.filter((t) => t !== 'full')) {
      const { spawn, calls } = recordingSpawn();
      assert.equal(run({ tier, spawn }), 0);
      assert.deepEqual(calls, []);
    }
  });

  test('its failure stops the full tier with its exit code', () => {
    const { spawn } = recordingSpawn([3]);
    assert.equal(run({ tier: 'full', spawn }), 3);
  });

  test('a null status is treated as failure, never as success', () => {
    const { spawn } = recordingSpawn([{ status: null }]);
    assert.equal(run({ tier: 'full', spawn }), 1);
  });

  test('a spawn error propagates rather than reading as a passing preflight', () => {
    const { spawn } = recordingSpawn([{ error: new Error('ENOENT') }]);
    assert.throws(() => run({ tier: 'full', spawn }), /ENOENT/);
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
