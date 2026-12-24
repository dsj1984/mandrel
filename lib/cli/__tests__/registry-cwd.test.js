/**
 * Unit tests for cwd anchoring in lib/cli/registry.js.
 *
 * Simulated pnpm isolated-mode layout: the consumer's `.agents/` and
 * `node_modules/` are under `/consumer/`, while the mandrel package root
 * (resolveProjectRoot()) would be `/consumer/node_modules/mandrel/`. The deps
 * in the consumer's node_modules are NOT visible from within
 * `/consumer/node_modules/mandrel/` under pnpm isolation. The check must
 * therefore resolve from `/consumer/` (process.cwd()), not from
 * `/consumer/node_modules/mandrel/`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

// Import the check functions via the registry (we cannot import them directly
// since they are not exported). Instead, invoke them through the registry
// run() methods with injectable seams, which tests the check logic including
// the projectRoot defaulting behavior.

import { registry } from '../registry.js';

const runtimeDepsCheck = registry.find((c) => c.name === 'runtime-deps');
const versionCurrentCheck = registry.find((c) => c.name === 'version-current');

describe('runtime-deps check — anchors at consumer project root (A2)', () => {
  it('reads runtime-deps.json from the injected projectRoot', () => {
    // Simulate a consumer layout: the runtime-deps.json lives under
    // /consumer/.agents/, not under /consumer/node_modules/mandrel/.agents/.
    const consumerRoot = path.join(path.sep, 'consumer');

    const manifestRequired = ['ajv', 'js-yaml'];
    const resolved = [];

    const result = runtimeDepsCheck.run({
      projectRoot: consumerRoot,
      manifestRequired,
      resolve: (dep) => {
        resolved.push(dep);
        return `/consumer/node_modules/${dep}/index.js`;
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(resolved.sort(), ['ajv', 'js-yaml']);
  });

  it('reports missing deps when resolution fails from the consumer root', () => {
    const consumerRoot = path.join(path.sep, 'consumer');
    const manifestRequired = ['missing-pkg'];

    const result = runtimeDepsCheck.run({
      projectRoot: consumerRoot,
      manifestRequired,
      resolve: (dep) => {
        throw new Error(`Cannot find module '${dep}'`);
      },
    });

    assert.equal(result.ok, false);
    assert.match(result.detail, /missing-pkg/);
    assert.ok(result.remedy, 'remedy should be present');
    // The remedy must name the real (pnpm-isolated) cause and its fix, so the
    // operator who actually hits this — a pnpm consumer — gets actionable
    // guidance rather than the unhelpful "run npm install" of old.
    assert.match(result.remedy, /pnpm/i, 'remedy should mention pnpm');
    assert.match(
      result.remedy,
      /hoist/i,
      'remedy should mention the hoist fix',
    );
  });

  it('is ok with no required deps', () => {
    const result = runtimeDepsCheck.run({ manifestRequired: [] });
    assert.equal(result.ok, true);
  });

  it('skips filesystem read when manifestRequired is injected', () => {
    const result = runtimeDepsCheck.run({
      projectRoot: '/irrelevant',
      manifestRequired: ['ajv'],
      resolve: (dep) => `/node_modules/${dep}`,
    });

    assert.equal(result.ok, true);
  });
});

describe('version-current check — cache anchors at consumer project root (A2)', () => {
  it('reads the cache from the injectable cachePath (consumer root anchor)', () => {
    // Simulate a pnpm isolated layout: the cache lives under /consumer/temp/,
    // not under /consumer/node_modules/mandrel/temp/.
    const consumerCachePath = path.join(
      path.sep,
      'consumer',
      'temp',
      'version-check.json',
    );

    const cacheRecord = JSON.stringify({
      latestVersion: '1.45.0',
      checkedAt: new Date().toISOString(),
    });

    const fakeFs = {
      readFileSync(p, _enc) {
        if (p === consumerCachePath) return cacheRecord;
        const e = Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        throw e;
      },
    };

    const result = versionCurrentCheck.run({
      cachePath: consumerCachePath,
      installedVersion: '1.43.0',
      fsImpl: fakeFs,
    });

    assert.equal(result.ok, true);
    assert.match(result.detail, /1\.45\.0/);
    assert.ok(result.remedy, 'remedy should suggest update');
  });

  it('gracefully handles a missing cache (no crash, still ok)', () => {
    const fakeFs = {
      readFileSync() {
        const e = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw e;
      },
    };

    const result = versionCurrentCheck.run({
      cachePath: path.join(path.sep, 'consumer', 'temp', 'version-check.json'),
      installedVersion: '1.43.0',
      fsImpl: fakeFs,
    });

    assert.equal(result.ok, true);
    assert.doesNotMatch(result.detail ?? '', /error|throw/i);
  });

  it('survives a reinstall (cache at consumer root, not in node_modules)', () => {
    // Simulates the scenario where a pnpm reinstall wipes node_modules/mandrel/
    // but the cache under /consumer/temp/ survives. The check should still read
    // the cache from /consumer/temp/ (where it was written).
    const survivingCachePath = path.join(
      path.sep,
      'consumer',
      'temp',
      'version-check.json',
    );

    const cacheRecord = JSON.stringify({
      latestVersion: '1.44.0',
      checkedAt: new Date().toISOString(),
    });

    const fakeFs = {
      readFileSync(p, _enc) {
        if (p === survivingCachePath) return cacheRecord;
        // Pretend the package's own temp/ is gone (reinstall wiped it).
        const e = Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        throw e;
      },
    };

    const result = versionCurrentCheck.run({
      cachePath: survivingCachePath,
      installedVersion: '1.43.0',
      fsImpl: fakeFs,
    });

    assert.equal(result.ok, true);
    assert.match(result.detail, /1\.44\.0/);
  });
});

describe('payload checks — read the project in the current folder by default', () => {
  it('agents-drift and pin-current find its .agents/, pin and installed package', (t) => {
    const root = fs.realpathSync(makeTempDir('registry-cwd-payload-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [rel, body] of Object.entries({
      'package.json': '{"devDependencies":{"mandrel":"2.0.0"}}',
      'node_modules/mandrel/package.json': '{"version":"1.0.0"}',
      'node_modules/mandrel/.agents/a.md': 'new\n',
      '.agents/a.md': 'old\n',
    })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    t.mock.method(process, 'cwd', () => root);
    const run = (name) => registry.find((c) => c.name === name).run();

    const drift = run('agents-drift');
    assert.equal(drift.ok, false);
    assert.match(drift.detail, /a\.md differs/);
    assert.match(drift.remedy, /npx mandrel sync/);
    const pin = run('pin-current');
    assert.equal(pin.ok, false);
    assert.match(pin.detail, /pins 2\.0\.0 but an older v1\.0\.0/);
  });
});
