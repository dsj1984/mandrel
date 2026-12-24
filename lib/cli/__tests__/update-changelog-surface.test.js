/**
 * The changelog surface, driven through the `run` default export so the full
 * wiring from `deps` through to output is verified. The npm and child-process
 * boundaries are injected; the pnpm cases use a real temp tree, because the
 * point is which folder on disk the updater reads.
 */

import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import run from '../update.js';

const CURRENT_VERSION = '1.58.0';
const TARGET_VERSION = '1.59.0';
const CACHE_PATH = '/virtual/temp/version-check.json';
const PACKAGE_ROOT = '/virtual/package';
const CHANGELOG_PATH = path.join(PACKAGE_ROOT, 'docs', 'CHANGELOG.md');

const CHANGELOG_CONTENT = `# Changelog

## [1.59.0](https://github.com/dsj1984/mandrel/compare/mandrel-v1.58.0...mandrel-v1.59.0) (2026-06-11)

### Added

* **cli:** add mandrel init one-command cold start

## [1.58.0](https://github.com/dsj1984/mandrel/compare/mandrel-v1.57.0...mandrel-v1.58.0) (2026-05-30)

### Fixed

* an older fix from 1.58
`;

/**
 * Minimal in-memory fs fake. When `changelogContent` is provided, the
 * changelog path resolves; otherwise it throws ENOENT (a package without the
 * file).
 *
 * @param {{ changelogContent?: string }} [opts]
 */
function makeFs({ changelogContent } = {}) {
  const files = new Map([
    [
      CACHE_PATH,
      JSON.stringify({
        latestVersion: TARGET_VERSION,
        checkedAt: '2026-06-11T00:00:00.000Z',
      }),
    ],
    ...(changelogContent ? [[CHANGELOG_PATH, changelogContent]] : []),
  ]);
  return {
    readFileSync(p, _enc) {
      if (path.basename(p) === 'package.json') {
        return JSON.stringify({ devDependencies: { mandrel: '^1.58.0' } });
      }
      if (!files.has(p)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      }
      return files.get(p);
    },
    writeFileSync() {},
    mkdirSync() {},
    existsSync(p) {
      return files.has(p);
    },
  };
}

function makeCapture() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: () => {},
  };
}

/**
 * The stubbed `deps` for `run`: every post-install phase exits 0 without a
 * real child process, so the boundary under test is the changelog surface.
 *
 * @param {ReturnType<typeof makeFs>} fs
 * @param {ReturnType<typeof makeCapture>} cap
 */
function makeDeps(fs, cap) {
  return {
    currentVersion: CURRENT_VERSION,
    cachePath: CACHE_PATH,
    resolvePackageRoot: () => PACKAGE_ROOT,
    fs,
    now: new Date('2026-06-11T00:30:00.000Z'),
    versionRunner: () => TARGET_VERSION,
    runInstall: () => ({ status: 0, stderr: '' }),
    spawnFn: () => ({ status: 0, stdout: '', stderr: '' }),
    resolveBinScript: () =>
      '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
    write: cap.write,
    writeErr: cap.writeErr,
    exit: cap.exit,
  };
}

describe('changelog surface — the installed package carries the file', () => {
  it('prints the sections in range, and nothing older', async () => {
    const cap = makeCapture();

    await run(
      [],
      makeDeps(makeFs({ changelogContent: CHANGELOG_CONTENT }), cap),
    );

    const joined = cap.out.join('');
    assert.match(joined, /Changelog for v1\.59\.0/);
    assert.match(joined, /mandrel init one-command cold start/);
    assert.doesNotMatch(joined, /an older fix from 1\.58/);
  });
});

describe('changelog surface — pnpm keeps the old version on disk', () => {
  const OLD_ONLY = CHANGELOG_CONTENT.slice(
    CHANGELOG_CONTENT.indexOf('## [1.58.0]'),
  );

  /** A consumer whose `node_modules/mandrel` links into a `.pnpm` store. */
  function pnpmConsumer(pin) {
    const root = nodeFs.realpathSync(makeTempDir('mandrel-changelog-pnpm-'));
    const storeDir = (version) =>
      path.join(root, 'node_modules', '.pnpm', `mandrel@${version}`);
    const addVersion = (version, changelog) => {
      const dir = path.join(storeDir(version), 'node_modules', 'mandrel');
      nodeFs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      nodeFs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'mandrel', version }),
      );
      nodeFs.writeFileSync(path.join(dir, 'docs', 'CHANGELOG.md'), changelog);
      const link = path.join(root, 'node_modules', 'mandrel');
      nodeFs.rmSync(link, { force: true });
      nodeFs.symlinkSync(dir, link, 'junction');
      return dir;
    };
    nodeFs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { mandrel: pin } }),
    );
    addVersion(CURRENT_VERSION, OLD_ONLY);
    return { root, addVersion };
  }

  for (const [name, pin] of [
    ['a plain version pin', `^${CURRENT_VERSION}`],
    [
      'a pin the updater cannot parse, so it resolved the old folder first',
      'catalog:',
    ],
  ]) {
    it(`reads the new release's changelog, with no network request — ${name}`, async (t) => {
      const { root, addVersion } = pnpmConsumer(pin);
      const requests = [];
      const refuse = (url) => {
        requests.push(String(url));
        throw new Error('no network in this test');
      };
      t.mock.method(https, 'get', refuse);
      t.mock.method(https, 'request', refuse);
      t.mock.method(globalThis, 'fetch', refuse);
      const cap = makeCapture();
      const binPaths = [];
      let installed;

      await run([], {
        cwd: () => root,
        cachePath: path.join(root, 'temp', 'version-check.json'),
        versionRunner: () => TARGET_VERSION,
        runInstall: () => {
          installed = addVersion(TARGET_VERSION, CHANGELOG_CONTENT);
          return { status: 0, stderr: '' };
        },
        spawnFn: (_node, [binPath]) => {
          binPaths.push(binPath);
          return { status: 0, stdout: '', stderr: '' };
        },
        readTree: () => null,
        write: cap.write,
        writeErr: cap.writeErr,
        exit: cap.exit,
      });

      assert.match(cap.out.join(''), /mandrel init one-command cold start/);
      assert.deepEqual(cap.err, []);
      assert.deepEqual(requests, []);
      assert.deepEqual(
        [...new Set(binPaths)],
        [path.join(installed, 'bin', 'mandrel.js')],
        'the phases run from the new version too',
      );
      nodeFs.rmSync(root, { recursive: true, force: true });
    });
  }
});

describe('changelog surface — degradation', () => {
  it('links the releases page when the file cannot be read, and never throws', async () => {
    const cap = makeCapture();

    await assert.doesNotReject(() => run([], makeDeps(makeFs(), cap)));

    const errJoined = cap.err.join('');
    assert.match(errJoined, /changelog not available for v1\.59\.0/);
    assert.match(errJoined, /github\.com\/dsj1984\/mandrel\/releases/);
  });

  it('emits an actionable message when the changelog has no matching section', async () => {
    const sparseChangelog = `# Changelog\n\n## [1.57.0](https://example.test) (2026-04-01)\n\n### Fixed\n\n* old fix\n`;
    const fs = makeFs({ changelogContent: sparseChangelog });
    const cap = makeCapture();

    await run([], makeDeps(fs, cap));

    const errJoined = cap.err.join('');
    assert.match(errJoined, /v1\.59\.0/);
    assert.match(errJoined, /github\.com\/dsj1984\/mandrel\/releases/);
    assert.doesNotMatch(errJoined, /skipping changelog surface/);
  });
});
