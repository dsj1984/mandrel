import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadRuntimeDepsManifest } from '../../.agents/scripts/lib/runtime-deps/manifest.js';
import { scanThirdPartyImports } from '../../.agents/scripts/lib/runtime-deps/scan-imports.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, '.agents', 'scripts');

const REQUIRED_NAMED = [
  '@babel/parser',
  'ajv',
  'babel-runtime',
  'escomplex-plugin-metrics-module',
  'escomplex-plugin-syntax-babylon',
  'js-yaml',
  'minimatch',
  'typhonjs-ast-walker',
  'typhonjs-escomplex-commons',
];

describe('runtime-deps drift', () => {
  it('declares every third-party import under .agents/scripts/**', () => {
    const { declared } = loadRuntimeDepsManifest();
    const { packages, byPackage } = scanThirdPartyImports(SCRIPTS_DIR);

    const undeclared = [...packages]
      .filter((pkg) => !declared.has(pkg))
      .map((pkg) => `${pkg} (imported by ${byPackage.get(pkg).join(', ')})`);

    assert.deepEqual(
      undeclared,
      [],
      `Undeclared third-party imports found. Add them to .agents/runtime-deps.json:\n${undeclared.join('\n')}`,
    );
  });

  it('covers the required runtime packages, including the glob engine', () => {
    const { dependencies } = loadRuntimeDepsManifest();
    for (const pkg of REQUIRED_NAMED) {
      assert.ok(
        Object.hasOwn(dependencies, pkg),
        `expected ${pkg} in runtime-deps.json "dependencies"`,
      );
    }
    assert.ok(dependencies.minimatch, 'minimatch must be declared');
  });

  it('declares typescript as an optional dependency (graceful-degradation path)', () => {
    // typescript is imported behind a try/catch in transpile.js — it must be
    // declared as optional, not required.
    const { optionalDependencies } = loadRuntimeDepsManifest();
    assert.ok(
      Object.hasOwn(optionalDependencies, 'typescript'),
      'typescript must be in optionalDependencies (not dependencies)',
    );
  });

  it('declares knip as an optional dependency (the entry gate degrades without it)', () => {
    // `check-knip-entries.js` imports `knip/session` behind a try/catch and
    // skips cleanly when it does not resolve. Promoting it to
    // `dependencies` would make the preflight guard fail-fast, forcing every
    // consumer — including those that do not run knip at all — to install it
    // just to have `.agents/` materialized.
    const { optionalDependencies, dependencies } = loadRuntimeDepsManifest();
    assert.ok(
      Object.hasOwn(optionalDependencies, 'knip'),
      'knip must be in optionalDependencies (not dependencies)',
    );
    assert.ok(
      !Object.hasOwn(dependencies, 'knip'),
      'knip must never be preflight-blocked — the gate is opt-in by absence',
    );
  });

  it('fails the drift check when a declaration is removed (negative control)', () => {
    const { packages } = scanThirdPartyImports(SCRIPTS_DIR);
    assert.ok(packages.has('minimatch'), 'precondition: minimatch is imported');

    const { declared } = loadRuntimeDepsManifest();
    const declaredWithoutPicomatch = new Set(
      [...declared].filter((pkg) => pkg !== 'minimatch'),
    );
    const undeclared = [...packages].filter(
      (pkg) => !declaredWithoutPicomatch.has(pkg),
    );

    assert.deepEqual(
      undeclared,
      ['minimatch'],
      'drift comparison must flag an imported-but-undeclared package',
    );
  });
});
