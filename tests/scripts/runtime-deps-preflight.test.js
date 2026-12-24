import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkRuntimeDeps,
  formatMismatchedDepsMessage,
  isResolvable,
} from '../../.agents/scripts/lib/runtime-deps/dep-resolution.js';
import { ensureRuntimeDepsInstalled } from '../../.agents/scripts/lib/runtime-deps/ensure-installed.js';
import { loadRuntimeDepsManifest } from '../../.agents/scripts/lib/runtime-deps/manifest.js';
import {
  detectPackageManager,
  formatMissingDepsMessage,
} from '../../.agents/scripts/lib/runtime-deps/preflight.js';
import {
  extractThirdPartyImports,
  isValidPackageName,
  toTopLevelPackage,
} from '../../.agents/scripts/lib/runtime-deps/scan-imports.js';
import { stripJsComments } from '../../.agents/scripts/lib/source-text/strip-js-comments.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function tmpFile(name, body) {
  const dir = makeTempDir('mandrel-rtdeps-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

describe('loadRuntimeDepsManifest', () => {
  it('parses the vendored manifest with required + optional sets', () => {
    const m = loadRuntimeDepsManifest();
    assert.ok(m.required.includes('ajv'));
    assert.ok(m.required.includes('minimatch'));
    assert.ok(m.declared.has('ajv'));
    assert.ok(m.optional.includes('typescript'));
    assert.ok(!m.required.includes('typescript'));
    assert.ok(m.declared.has('typescript'));
  });

  it('throws when the manifest file is missing', () => {
    assert.throws(
      () => loadRuntimeDepsManifest('/no/such/runtime-deps.json'),
      /not found/,
    );
  });

  it('throws when the manifest JSON is malformed', () => {
    const file = tmpFile('runtime-deps.json', '{ not json');
    assert.throws(() => loadRuntimeDepsManifest(file), /not valid JSON/);
  });

  it('throws when the dependencies object is absent', () => {
    const file = tmpFile('runtime-deps.json', '{"optionalDependencies":{}}');
    assert.throws(
      () => loadRuntimeDepsManifest(file),
      /missing a "dependencies"/,
    );
  });
});

describe('checkRuntimeDeps', () => {
  it('is ok when every required package resolves', () => {
    const result = checkRuntimeDeps({
      required: ['ajv', 'minimatch'],
      resolve: (s) => `/resolved/${s}`,
    });
    assert.deepEqual(result, { ok: true, missing: [], mismatched: [] });
  });

  it('collects the packages that fail to resolve', () => {
    // An absent package resolves by neither its bare name nor its manifest
    // subpath, which is what a real `require.resolve` does — the presence
    // probe tries both, so a fake that throws on only one is not "absent".
    const result = checkRuntimeDeps({
      required: ['ajv', 'minimatch', 'js-yaml'],
      resolve: (s) => {
        if (s.startsWith('minimatch')) throw new Error('MODULE_NOT_FOUND');
        return `/resolved/${s}`;
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, ['minimatch']);
  });

  it('treats a package resolvable only by its manifest subpath as present', () => {
    // `typhonjs-escomplex-commons` and `babel-runtime` ship no `main` and no
    // `exports`, so the bare specifier does not resolve at all. Reporting
    // those as missing would exit the process over an installed package.
    const result = checkRuntimeDeps({
      required: ['babel-runtime'],
      resolve: (s) => {
        if (s === 'babel-runtime') throw new Error('MODULE_NOT_FOUND');
        return `/resolved/${s}`;
      },
    });
    assert.deepEqual(result, { ok: true, missing: [], mismatched: [] });
  });

  it('reports a resolved package whose major is outside the declared range', () => {
    const result = checkRuntimeDeps({
      required: ['@babel/parser'],
      resolve: (s) => `/resolved/${s}`,
      ranges: { '@babel/parser': '^7.29.3' },
      readVersion: () => '8.0.5',
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.mismatched, [
      { name: '@babel/parser', required: '^7.29.3', resolved: '8.0.5' },
    ]);
  });

  it('stays silent when the range or the resolved version is unreadable', () => {
    // A conservative miss is a no-op; a false positive blocks a working
    // install, so an unparseable range and an unreadable version both pass.
    // Driven through checkRuntimeDeps because the comparison is module-local.
    const probe = (range, resolved) =>
      checkRuntimeDeps({
        required: ['p'],
        resolve: (s) => `/resolved/${s}`,
        ranges: { p: range },
        readVersion: () => resolved,
      }).mismatched.length;

    assert.equal(probe('*', '8.0.5'), 0, 'unparseable range');
    assert.equal(probe('^7.0.0', null), 0, 'unreadable version');
    assert.equal(probe('^7.0.0', '7.29.3'), 0, 'in-range');
    assert.equal(probe('^7.0.0', '8.0.0'), 1, 'out-of-range major');
  });

  it('admits a resolved major matching any alternative of a || range', () => {
    // js-yaml accepts both majors: a consumer's own tooling can keep 4.x at
    // its root, and the guard must not exit over it.
    const probe = (range, resolved) =>
      checkRuntimeDeps({
        required: ['js-yaml'],
        resolve: (s) => `/resolved/${s}`,
        ranges: { 'js-yaml': range },
        readVersion: () => resolved,
      }).mismatched;

    const range = '^4.3.2 || ^5.4.3';
    assert.deepEqual(probe(range, '4.3.2'), [], 'first alternative');
    assert.deepEqual(probe(range, '5.5.0'), [], 'second alternative');
    assert.deepEqual(probe(range, '3.14.1'), [
      { name: 'js-yaml', required: range, resolved: '3.14.1' },
    ]);
    assert.equal(probe(range, '6.0.0').length, 1, 'major above every one');
    assert.deepEqual(probe('* || ^5.4.3', '4.3.2'), [], 'one unreadable');
    assert.deepEqual(probe('* || latest', '4.3.2'), [], 'none readable');
    assert.deepEqual(probe(undefined, '4.3.2'), [], 'no declared range');
  });

  it('ships a js-yaml range that admits a consumer root still on 4.x', () => {
    const { dependencies } = loadRuntimeDepsManifest();
    const { mismatched } = checkRuntimeDeps({
      required: ['js-yaml'],
      resolve: (s) => `/resolved/${s}`,
      ranges: dependencies,
      readVersion: () => '4.3.2',
    });
    assert.deepEqual(mismatched, []);
  });

  describe('0.x ranges', () => {
    const probe = (range, resolved) =>
      checkRuntimeDeps({
        required: ['p'],
        resolve: (s) => `/resolved/${s}`,
        ranges: { p: range },
        readVersion: () => resolved,
      }).mismatched;

    it('reports a resolved version on another 0.y line', () => {
      assert.deepEqual(probe('^0.1.0', '0.2.3'), [
        { name: 'p', required: '^0.1.0', resolved: '0.2.3' },
      ]);
      assert.deepEqual(probe('^0.2.1', '0.1.1'), [
        { name: 'p', required: '^0.2.1', resolved: '0.1.1' },
      ]);
      assert.equal(probe('^0.1.0', '1.0.0').length, 1, '0.x against a major');
      assert.equal(
        probe('^0.1.0', '0.10.0').length,
        1,
        'minor is not a prefix',
      );
    });

    it('admits a resolved version on the declared line', () => {
      assert.deepEqual(probe('^0.1.0', '0.1.9'), [], 'above the patch');
      assert.deepEqual(probe('^0.2.1', '0.2.0'), [], 'below the patch');
      assert.deepEqual(probe('~0.2.1', '0.2.5'), [], 'tilde');
      assert.deepEqual(probe('0.2.1', '0.2.5'), [], 'bare exact');
      assert.deepEqual(probe('^0.2', '0.2.5'), [], 'no patch');
      assert.deepEqual(probe('^0.0.3', '0.0.9'), [], '0.0 line');
    });

    it('stays silent on a 0 major whose minor is not numeric', () => {
      for (const range of ['0.x', '^0.x', '0.*', '^0.1.0 || 0.x']) {
        assert.deepEqual(probe(range, '0.5.0'), [], `range ${range}`);
      }
      assert.deepEqual(probe('^0.1.0', '0.x'), [], 'resolved 0.x');
      assert.deepEqual(probe('^0.1.0', '0.'), [], 'resolved 0.');
    });

    it('admits either line of a union mixing 0.x with a major', () => {
      const range = '^0.2.1 || ^1.0.0';
      assert.deepEqual(probe(range, '0.2.4'), [], '0.x alternative');
      assert.deepEqual(probe(range, '1.3.0'), [], 'major alternative');
      assert.equal(probe(range, '0.1.1').length, 1, 'other 0.y line');
      assert.equal(probe(range, '0.3.0').length, 1, 'between the two');
      assert.equal(probe(range, '2.0.0').length, 1, 'major above');
    });

    it('enforces the shipped 0.x ranges at the minor line', () => {
      const { dependencies } = loadRuntimeDepsManifest();
      // Each package: the version its range declares, then an older published
      // release on another 0.y line.
      const shipped = {
        'escomplex-plugin-metrics-module': ['0.1.0', '0.0.13'],
        'escomplex-plugin-syntax-babylon': ['0.1.0', '0.0.13'],
        'typhonjs-ast-walker': ['0.2.1', '0.1.1'],
        'typhonjs-escomplex-commons': ['0.1.1', '0.0.16'],
      };
      assert.deepEqual(
        Object.keys(dependencies).filter((d) =>
          dependencies[d].startsWith('^0.'),
        ),
        Object.keys(shipped),
        'every shipped 0.x range is covered',
      );
      const run = (pick) =>
        checkRuntimeDeps({
          required: Object.keys(shipped),
          resolve: (s) => `/resolved/${s}`,
          ranges: dependencies,
          readVersion: (dep) => shipped[dep][pick],
        }).mismatched;

      assert.deepEqual(run(0), [], 'declared versions');
      assert.deepEqual(
        run(1),
        Object.entries(shipped).map(([name, [, resolved]]) => ({
          name,
          required: dependencies[name],
          resolved,
        })),
      );
    });
  });

  it('probes the bare specifier before the manifest subpath', () => {
    const seen = [];
    isResolvable('some-pkg', (s) => {
      seen.push(s);
      throw new Error('MODULE_NOT_FOUND');
    });
    assert.deepEqual(seen, ['some-pkg', 'some-pkg/package.json']);
  });
});

describe('formatMismatchedDepsMessage', () => {
  it('names the package, both versions, and why pinning is the remedy', () => {
    const msg = formatMismatchedDepsMessage(
      [{ name: '@babel/parser', required: '^7.29.3', resolved: '8.0.5' }],
      { root: '/consumer' },
    );
    assert.match(msg, /version mismatch/);
    assert.match(msg, /@babel\/parser: need \^7\.29\.3, resolved 8\.0\.5/);
    assert.match(msg, /\/consumer/);
    // The remedy is a pin, not an install — the package is already there.
    assert.match(msg, /Pin a\s+compatible version/);
    assert.doesNotMatch(msg, /\bmajor\b/i);
    assert.doesNotMatch(msg, /npm install/);
  });
});

describe('detectPackageManager', () => {
  it('prefers pnpm, then yarn, then npm', () => {
    assert.equal(
      detectPackageManager('/r', (p) => p.endsWith('pnpm-lock.yaml')),
      'pnpm',
    );
    assert.equal(
      detectPackageManager('/r', (p) => p.endsWith('yarn.lock')),
      'yarn',
    );
    assert.equal(
      detectPackageManager('/r', () => false),
      'npm',
    );
  });
});

describe('formatMissingDepsMessage', () => {
  it('names the missing packages, root, and install command', () => {
    const msg = formatMissingDepsMessage(['ajv', 'minimatch'], {
      root: '/consumer',
      packageManager: 'pnpm',
    });
    assert.match(msg, /not installed/);
    assert.match(msg, /ajv, minimatch/);
    assert.match(msg, /pnpm install/);
    assert.match(
      formatMissingDepsMessage(['ajv'], { root: '/c', packageManager: 'yarn' }),
      /yarn install/,
    );
    assert.match(
      formatMissingDepsMessage(['ajv'], { root: '/c', packageManager: 'npm' }),
      /npm install/,
    );
    assert.match(msg, /\/consumer/);
    assert.match(msg, /runtime-deps\.json/);
  });
});

describe('ensureRuntimeDepsInstalled', () => {
  it('no-ops when all required deps resolve', () => {
    let exited = null;
    let written = '';
    const result = ensureRuntimeDepsInstalled({
      requireResolve: (s) => `/resolved/${s}`,
      cwd: '/consumer',
      stderr: { write: (s) => (written += s) },
      exit: (c) => (exited = c),
      manifest: { required: ['ajv', 'minimatch'] },
    });
    assert.deepEqual(result, { ok: true, missing: [], mismatched: [] });
    assert.equal(exited, null);
    assert.equal(written, '');
  });

  it('writes a remediation message and exits 1 on a missing dep', () => {
    let exited = null;
    let written = '';
    ensureRuntimeDepsInstalled({
      requireResolve: (s) => {
        // Absent by every specifier, bare name and manifest subpath alike —
        // the presence probe tries both.
        if (s.startsWith('ajv')) throw new Error('MODULE_NOT_FOUND');
        return `/resolved/${s}`;
      },
      cwd: '/consumer',
      stderr: { write: (s) => (written += s) },
      exit: (c) => (exited = c),
      manifest: { required: ['ajv', 'minimatch'] },
    });
    assert.equal(exited, 1);
    assert.match(written, /Framework runtime dependencies are not installed/);
    assert.match(written, /ajv/);
  });

  it('reads the resolved version through its own resolver when none is injected', () => {
    // Exercises the default readVersion path — the real resolver against the
    // real tree — which every other case bypasses by injecting one. The tree
    // is healthy here, so the assertion is that it resolves and stays silent.
    let written = '';
    let exited = null;
    const result = ensureRuntimeDepsInstalled({
      cwd: process.cwd(),
      stderr: { write: (s) => (written += s) },
      exit: (c) => (exited = c),
    });
    assert.equal(result.ok, true, written);
    assert.deepEqual(result.mismatched, []);
    assert.equal(exited, null);
    assert.equal(written, '');
  });

  it('reports a version mismatch, not an install, when nothing is missing', () => {
    // The mismatched-only failure path: every package resolves, so re-running
    // the installer changes nothing and the remedy has to be a pin.
    let written = '';
    let exited = null;
    ensureRuntimeDepsInstalled({
      requireResolve: (s) => `/resolved/${s}`,
      cwd: '/consumer',
      stderr: { write: (s) => (written += s) },
      exit: (c) => (exited = c),
      manifest: {
        required: ['@babel/parser'],
        dependencies: { '@babel/parser': '^7.29.3' },
      },
      readVersion: () => '8.0.5',
    });
    assert.equal(exited, 1);
    assert.match(written, /version mismatch/);
    assert.match(written, /need \^7\.29\.3, resolved 8\.0\.5/);
    assert.doesNotMatch(written, /not installed/);
  });

  it('stays inert (ok, no exit) when the manifest cannot be loaded', () => {
    let exited = null;
    const result = ensureRuntimeDepsInstalled({
      requireResolve: () => {
        throw new Error('should not be called');
      },
      exit: (c) => (exited = c),
      manifest: null,
    });
    assert.deepEqual(result, { ok: true, missing: [] });
    assert.equal(exited, null);
  });
});

describe('scan-imports extraction', () => {
  it('detects static, side-effect, require, and dynamic-import forms', () => {
    const src = [
      "import ajv from 'ajv';",
      "export { x } from 'ajv-formats';",
      "import 'string-argv';",
      "const y = require('js-yaml');",
      "const z = await import('minimatch');",
    ].join('\n');
    const found = extractThirdPartyImports(src);
    assert.deepEqual([...found].sort(), [
      'ajv',
      'ajv-formats',
      'js-yaml',
      'minimatch',
      'string-argv',
    ]);
  });

  it('ignores builtins, relative, and subpath-imports collapse to top-level', () => {
    const src = [
      "import fs from 'node:fs';",
      "import path from 'path';",
      "import local from './local.js';",
      "import sub from 'ajv/dist/2020.js';",
      "import scoped from '@commitlint/load';",
    ].join('\n');
    const found = extractThirdPartyImports(src);
    assert.deepEqual([...found].sort(), ['@commitlint/load', 'ajv']);
  });

  it('does not register import syntax that appears inside comments', () => {
    const src = [
      "// require('phantom-pkg') is just an example in a comment",
      "/* import x from 'another-phantom'; */",
      "import real from 'minimatch';",
    ].join('\n');
    const found = extractThirdPartyImports(src);
    assert.deepEqual([...found], ['minimatch']);
  });

  it('preserves string literals (URLs with //) while stripping comments', () => {
    const src = "const url = 'https://example.com'; // trailing comment";
    assert.match(stripJsComments(src), /https:\/\/example\.com/);
    assert.doesNotMatch(stripJsComments(src), /trailing comment/);
  });

  it('rejects invalid package names and collapses scopes', () => {
    assert.equal(isValidPackageName('ajv'), true);
    assert.equal(isValidPackageName('@scope/pkg'), true);
    assert.equal(isValidPackageName('Not A Package'), false);
    assert.equal(toTopLevelPackage('ajv/dist/2020.js'), 'ajv');
    assert.equal(toTopLevelPackage('@scope/pkg/sub'), '@scope/pkg');
  });
});
