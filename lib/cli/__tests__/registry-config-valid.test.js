/**
 * The `config-valid` doctor check: does the config the runtime loads pass the
 * installed schema, and does a failure name the key and the command to run?
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { registry } from '../registry.js';

const check = registry.find((c) => c.name === 'config-valid');

const VALID = {
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
};
const RETIRED = { delivery: { routing: { ceremonyProfile: 'strict' } } };

const dirs = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** @param {Record<string, object | string>} files name → config or raw text */
function run(files, opts = {}) {
  const root = makeTempDir('mandrel-doctor-config-');
  dirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(root, name),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return check.run({ cwd: () => root, ...opts });
}

describe('config-valid', () => {
  it('fails the run: it is not an advisory', () => {
    assert.notEqual(check.advisory, true);
  });

  it('passes a valid config, and a project without one', async () => {
    assert.equal((await run({ '.agentrc.json': VALID })).ok, true);
    const none = await run({});
    assert.equal(none.ok, true);
    assert.match(none.detail, /no \.agentrc\.json/);
  });

  it('names the unknown key and the command that removes retired ones', async () => {
    const result = await run({ '.agentrc.json': { ...VALID, ...RETIRED } });
    assert.equal(result.ok, false);
    assert.match(result.detail, /\/delivery\/routing .*"ceremonyProfile"/);
    assert.match(result.remedy, /npx mandrel migrate/);
  });

  it('reads the local overlay, as the runtime does', async () => {
    const result = await run({
      '.agentrc.json': VALID,
      '.agentrc.local.json': RETIRED,
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /"ceremonyProfile"/);
  });

  it('reports malformed JSON in either file', async () => {
    const base = await run({ '.agentrc.json': '{ nope' });
    assert.equal(base.ok, false);
    assert.match(base.detail, /parse \.agentrc\.json/);
    const local = await run({
      '.agentrc.json': VALID,
      '.agentrc.local.json': '{ nope',
    });
    assert.equal(local.ok, false);
    assert.match(local.detail, /parse \.agentrc\.local\.json/);
  });

  it('is skipped, not crashed, when ajv is not installed', async () => {
    for (const [code, message] of [
      ['ERR_MODULE_NOT_FOUND', "Cannot find package 'ajv' imported from x.js"],
      ['MODULE_NOT_FOUND', "Cannot find module 'ajv/dist/runtime/equal'"],
    ]) {
      const load = async () => {
        throw Object.assign(new Error(message), { code });
      };
      const result = await run({ '.agentrc.json': VALID }, { load });
      assert.equal(result.ok, true);
      assert.match(result.detail, /ajv is not installed/);
    }
  });

  it('loads the doctor and the migrations in a process that has no ajv', () => {
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, next) {
          if (/^ajv(\\/|$)/.test(specifier)) {
            throw Object.assign(
              new Error("Cannot find package 'ajv' imported from " + context.parentURL),
              { code: 'ERR_MODULE_NOT_FOUND' },
            );
          }
          return next(specifier, context);
        },
      });
      const { registry } = await import(process.argv[1]);
      await import(process.argv[2]);
      const check = registry.find((c) => c.name === 'config-valid');
      console.log((await check.run({ cwd: () => process.argv[3] })).detail);
    `;
    const root = makeTempDir('mandrel-doctor-no-ajv-');
    dirs.push(root);
    fs.writeFileSync(path.join(root, '.agentrc.json'), JSON.stringify(VALID));
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        script,
        new URL('../registry.js', import.meta.url).href,
        new URL('../../migrations/pending.js', import.meta.url).href,
        root,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /ajv is not installed/);
  });

  it('does not pass off another load failure as a missing ajv', async () => {
    const load = async () => {
      throw Object.assign(
        new Error("Cannot find module './config-schema.js'"),
        {
          code: 'ERR_MODULE_NOT_FOUND',
        },
      );
    };
    await assert.rejects(run({ '.agentrc.json': VALID }, { load }));
  });
});
