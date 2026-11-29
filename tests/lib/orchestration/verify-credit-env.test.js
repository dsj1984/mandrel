/**
 * A verify command comes from a Story body, so it runs through a real shell
 * with every credential-named variable removed from its environment.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runScopedVerifyEntry } from '../../../.agents/scripts/lib/orchestration/verify-credit.js';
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

  it('AC-1: hides every credential-named variable from the command', () => {
    const script = path.join(dir, 'dump-env.cjs');
    const out = path.join(dir, 'env.json');
    fs.writeFileSync(
      script,
      'require("fs").writeFileSync(process.argv[2], JSON.stringify(process.env));\n',
    );

    const result = runScopedVerifyEntry(`node "${script}" "${out}"`, {
      cwd: dir,
    });

    assert.equal(result.outcome, 'pass');
    const seen = Object.keys(JSON.parse(fs.readFileSync(out, 'utf8')));
    for (const name of Object.keys(PLANTED)) {
      assert.ok(!seen.includes(name), `${name} leaked into the verify env`);
    }
    assert.ok(seen.includes(KEPT), 'a non-credential variable is kept');
  });

  it('AC-2: a pipe and `!` negation still run and report their status', {
    skip: process.platform === 'win32' && 'POSIX shell syntax',
  }, () => {
    const pass = runScopedVerifyEntry('echo ok | grep -q ok && ! false', {
      cwd: dir,
    });
    const fail = runScopedVerifyEntry('! echo ok | grep -q ok', {
      cwd: dir,
    });

    assert.deepEqual([pass.exitCode, pass.outcome], [0, 'pass']);
    assert.deepEqual([fail.exitCode, fail.outcome], [1, 'fail']);
  });
});
