/**
 * A verify command comes from a Story body, so it runs through a real shell
 * with every credential-named variable removed from its environment.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { spawnStreamAsync } from '../../../.agents/scripts/lib/child-exec.js';
import {
  runScopedVerifyEntry,
  verifyInvocation,
  withModuleMockFlag,
} from '../../../.agents/scripts/lib/orchestration/verify-credit.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const PLANTED = {
  GITHUB_TOKEN: 'planted',
  GH_TOKEN: 'planted',
  MANDREL_TEST_CLIENT_SECRET: 'planted',
  MANDREL_TEST_DB_PASSWORD: 'planted',
  MANDREL_TEST_API_KEY: 'planted',
  MANDREL_TEST_APIKEY: 'planted',
  MANDREL_TEST_PRIVATE_KEY: 'planted',
  mandrel_test_credential_file: 'planted',
};
const KEPT = 'MANDREL_TEST_PLAIN_VALUE';
// Interpolated so the mock.module ratchet does not count this fixture as a user.
const MOCK_CALL = 'mock.module';

/** The real shell spawn, as the handoff runs it. */
const spawnImpl = async (command, cwd) => {
  const { cmd, args, opts } = verifyInvocation(command, process.env);
  return (await spawnStreamAsync(cmd, args, { ...opts, cwd })).status;
};

describe('runScopedVerifyEntry — child environment', () => {
  const saved = {};
  let dir;

  before(() => {
    dir = makeTempDir('mandrel-verify-env-');
    for (const [name, value] of Object.entries({ ...PLANTED, [KEPT]: 'x' })) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('AC-1: hides every credential-named variable from the command', async () => {
    const script = path.join(dir, 'dump-env.cjs');
    const out = path.join(dir, 'env.json');
    fs.writeFileSync(
      script,
      'require("fs").writeFileSync(process.argv[2], JSON.stringify(process.env));\n',
    );

    const result = await runScopedVerifyEntry(
      `node "${script}" "${out}"`,
      { cwd: dir },
      { spawnImpl },
    );

    assert.equal(result.outcome, 'pass');
    const seen = Object.keys(JSON.parse(fs.readFileSync(out, 'utf8')));
    for (const name of Object.keys(PLANTED)) {
      assert.ok(!seen.includes(name), `${name} leaked into the verify env`);
    }
    assert.ok(seen.includes(KEPT), 'a non-credential variable is kept');
  });

  it('AC-2: a pipe and `!` negation still run and report their status', {
    skip: process.platform === 'win32' && 'POSIX shell syntax',
  }, async () => {
    const pass = await runScopedVerifyEntry(
      'echo ok | grep -q ok && ! false',
      { cwd: dir },
      { spawnImpl },
    );
    const fail = await runScopedVerifyEntry(
      '! echo ok | grep -q ok',
      { cwd: dir },
      { spawnImpl },
    );

    assert.deepEqual([pass.exitCode, pass.outcome], [0, 'pass']);
    assert.deepEqual([fail.exitCode, fail.outcome], [1, 'fail']);
  });
});

describe('runScopedVerifyEntry — module-mocks flag', () => {
  const FLAG = '--experimental-test-module-mocks';
  let dir;

  before(() => {
    dir = makeTempDir('mandrel-verify-mocks-');
    fs.writeFileSync(
      path.join(dir, 'mocks.test.mjs'),
      "import { test } from 'node:test';\n" +
        `test('mocks', (t) => { t.${MOCK_CALL}('node:os', {}); });\n`,
    );
    fs.writeFileSync(path.join(dir, 'plain.test.mjs'), '// no mocks\n');
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('AC-2: spawns a mock.module file with the flag after node and passes', async () => {
    const written = 'node --test mocks.test.mjs';
    const spawned = [];
    const seen = await runScopedVerifyEntry(
      written,
      { cwd: dir },
      {
        spawnImpl: (command) => {
          spawned.push(command);
          return 0;
        },
      },
    );
    assert.deepEqual(spawned, [`node ${FLAG} --test mocks.test.mjs`]);
    assert.equal(seen.command, written, 'the evidence key stays as written');

    const real = await runScopedVerifyEntry(
      written,
      { cwd: dir },
      { spawnImpl },
    );
    assert.deepEqual([real.exitCode, real.outcome], [0, 'pass']);
  });

  it('AC-3: leaves flagged, non-node, mock-free, glob and unreadable commands unchanged', () => {
    for (const command of [
      `node --test ${FLAG} mocks.test.mjs`,
      `node ${FLAG} --test mocks.test.mjs`,
      'npx vitest run mocks.test.mjs',
      'node mocks.test.mjs',
      'node --test plain.test.mjs',
      "node --test 'mocks*.test.mjs'",
      'node --test missing.test.mjs',
    ]) {
      assert.equal(withModuleMockFlag(command, dir), command);
    }
  });
});
