/**
 * jscpd is an optional peer dependency: a project installs it only when it
 * enables the duplication gate. Pins:
 *
 *   - `package.json` and `runtime-deps.json` declare major 5 as an optional
 *     peer (still a devDependency for this repo's own gate);
 *   - the check exits 3 with the install command when jscpd does not resolve,
 *     or resolves to the major that has no `runJscpd`;
 *   - a run without the duplication gate never loads it.
 *
 * "Unresolvable" is simulated with a `--require` preload that refuses the
 * `jscpd` specifier: removing the package is not enough here, because a
 * worktree nested in the main checkout resolves through to the parent's
 * `node_modules`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDuplication } from '../../.agents/scripts/lib/baselines/duplication-scanner.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'check-baselines.js');

const BLOCK_JSCPD = `
const Module = require('node:module');
const original = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'jscpd' || request.startsWith('jscpd/')) {
    const err = new Error("Cannot find module '" + request + "'");
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  return original.call(this, request, ...rest);
};
`;

const INSTALL = /npm i -D jscpd@\^5/;

const scanWith = (requireFn) =>
  scanDuplication({ targetDirs: ['src'], cwd: REPO_ROOT, requireFn });

describe('scanDuplication — jscpd that cannot scan', () => {
  it('names the install step when jscpd does not resolve', () => {
    const missing = () => {
      const err = new Error("Cannot find module 'jscpd'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    };
    assert.throws(
      () => scanWith(missing),
      (err) => /it is not installed/.test(err.message) && INSTALL.test(err),
    );
  });

  it('names the installed version and the install step for jscpd 4', () => {
    const dir = makeTempDir('jscpd-v4-');
    const manifest = path.join(dir, 'package.json');
    writeFileSync(
      manifest,
      JSON.stringify({ name: 'jscpd', version: '4.0.5' }),
    );
    const jscpd4 = Object.assign(() => ({ detectClones: async () => [] }), {
      resolve: () => manifest,
    });
    assert.throws(
      () => scanWith(jscpd4),
      (err) =>
        /jscpd 4\.0\.5 is installed/.test(err.message) && INSTALL.test(err),
    );
  });

  it('propagates any other load failure unchanged', () => {
    const boom = new Error('broken transitive import');
    assert.throws(
      () =>
        scanWith(() => {
          throw boom;
        }),
      (err) => err === boom,
    );
  });
});

describe('package.json — jscpd is an optional peer', () => {
  it('declares jscpd ^5 as an optional peer dependency, in both manifests', () => {
    const read = (rel) =>
      JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    const pkg = read('package.json');
    assert.equal(pkg.peerDependencies.jscpd, '^5.0.0');
    assert.deepEqual(pkg.peerDependenciesMeta.jscpd, { optional: true });
    assert.equal(
      read('.agents/runtime-deps.json').optionalDependencies.jscpd,
      '^5.0.0',
    );
  });
});

describe('check-baselines without jscpd installed (end to end)', () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function run(...args) {
    root = makeTempDir('jscpd-optional-peer-');
    mkdirSync(path.join(root, 'baselines'), { recursive: true });
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'a.js'), 'export const a = 1;\n');
    writeFileSync(path.join(root, 'block-jscpd.cjs'), BLOCK_JSCPD);
    writeFileSync(
      path.join(root, '.agentrc.json'),
      JSON.stringify({
        project: {
          baseBranch: 'main',
          paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        },
        delivery: {
          quality: {
            gates: { duplication: { targetDirs: ['src'] }, mutation: {} },
          },
        },
      }),
    );
    writeFileSync(
      path.join(root, 'baselines', 'mutation.json'),
      JSON.stringify({
        $schema: 'mutation.schema.json',
        kernelVersion: currentKernelVersion('mutation'),
        rows: [],
      }),
    );
    const res = spawnSync(
      process.execPath,
      [
        '--require',
        path.join(root, 'block-jscpd.cjs'),
        CLI,
        '--no-friction',
        ...args,
      ],
      { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
    );
    return { status: res.status, report: JSON.parse(res.stdout) };
  }

  it('exits 3 with the install command when the duplication gate runs', () => {
    for (const args of [[], ['--gate', 'duplication']]) {
      const { status, report } = run(...args);
      assert.equal(status, 3);
      assert.match(report.error, INSTALL);
    }
  });

  it('runs the other gates without it', () => {
    const { status, report } = run('--gate', 'mutation');
    assert.equal(status, 0);
    assert.deepEqual(
      report.gates.map((g) => g.kind),
      ['mutation'],
    );
  });
});
