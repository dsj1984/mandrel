/**
 * Contract-tier test for the REAL `mandrel update` entrypoint — the default
 * export `run(argv)` consumed by `bin/mandrel.js`.
 *
 * The sibling unit tests (`lib/cli/__tests__/update*.test.js`) drive the
 * `runUpdate` engine through hand-built seams; the golden-path test
 * (`update-golden-path.test.js`) drives the ordered cycle against a stateful
 * fixture. NONE of them exercise the production wiring inside the default
 * export.
 *
 * The npm
 * boundary (`npm view`, `npm install`) is stubbed via injected runners and the
 * filesystem is an in-memory fake, so NO real network call, npm process, or
 * disk write occurs.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import run from '../../lib/cli/update.js';

const CURRENT_VERSION = '1.43.0';
const TARGET_VERSION = '1.44.0';
const CACHE_PATH = '/virtual/temp/version-check.json';
const CHANGELOG_PATH = '/virtual/docs/CHANGELOG.md';

const CHANGELOG_CONTENT = `# Changelog

## [1.44.0](https://example.test/compare/v1.43.0...v1.44.0) (2026-06-03)

### Added

* the headline auto-update feature

## [1.43.0](https://example.test/compare/v1.42.0...v1.43.0) (2026-06-02)

### Fixed

* an older fix
`;

/**
 * Minimal in-memory `node:fs` fake exposing exactly the surface the production
 * defaults reach: `readFileSync`, `writeFileSync`, `mkdirSync`. Records every
 * write so a test can prove the cache write path fired (or, under --dry-run,
 * never did).
 *
 * @param {Record<string,string>} seed
 */
function makeFs(seed = {}) {
  const files = new Map(Object.entries(seed));
  const writes = [];
  const mkdirs = [];
  return {
    files,
    writes,
    mkdirs,
    readFileSync(p, _enc) {
      if (!files.has(p)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      }
      return files.get(p);
    },
    writeFileSync(p, content, _enc) {
      files.set(p, content);
      writes.push({ path: p, content });
    },
    mkdirSync(p, _opts) {
      mkdirs.push(p);
    },
    existsSync(p) {
      return files.has(p);
    },
  };
}

function makeCapture() {
  const out = [];
  const err = [];
  let exitCode = null;
  return {
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: (code) => {
      exitCode = code;
    },
  };
}

/**
 * Build the stubbed process/filesystem boundary `deps` for `run`. `npm view`
 * and `npm install` are fakes that record their invocation; the freshness
 * cache and changelog live in the in-memory fs. A fixed `currentVersion` keeps
 * the entrypoint off this repo's real manifest.
 */
function makeDeps(fsFake, cap, { onNpmView, onNpmInstall } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      currentVersion: CURRENT_VERSION,
      cachePath: CACHE_PATH,
      changelogPath: CHANGELOG_PATH,
      fs: fsFake,
      now: new Date('2026-06-03T00:00:00.000Z'),
      versionRunner: () => {
        calls.push('npm-view');
        if (onNpmView) onNpmView();
        return TARGET_VERSION;
      },
      runInstall: (installCmd, cwd) => {
        calls.push(installCmd);
        if (onNpmInstall) onNpmInstall(installCmd, cwd);
        return { status: 0, stderr: '' };
      },
      // The re-exec resolves the bin *script* from the consumer
      // root; stub it so this test needs no real `mandrel` resolution (absent
      // in this dev repo).
      resolveBinScript: () =>
        '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
      // The staging report's read-only git probe. Stubbed to a
      // fixed "nothing staged" index so the entrypoint's success line is
      // deterministic rather than a reading of whatever this dev checkout
      // happens to have staged. The lockfile name still resolves through the
      // production `detectLockfile` path against the fake fs (no lockfile in
      // the fixture ⇒ the npm default, `package-lock.json`).
      gitStatus: () => ({
        ok: true,
        stagedManifest: false,
        stagedLockfile: false,
        stagedPayload: false,
        tracksAgents: false,
      }),
      // The boundary under
      // test is the entrypoint ↔ npm/network/fs wiring, not sync.js's real
      // mandrel resolution (absent in this dev repo), so spawnFn is stubbed:
      // each phase records its name and exits 0 (doctor passes). The phase is argv[1] (argv[0]
      // is the resolved bin script), and the stub's first arg is
      // `process.execPath`.
      spawnFn: (_nodeExec, argv) => {
        const phase = argv[1];
        if (phase === 'migrate') {
          const from = argv[argv.indexOf('--from') + 1];
          const to = argv[argv.indexOf('--to') + 1];
          calls.push(`migrate:${from}->${to}`);
        } else {
          calls.push(`spawn:${phase}`);
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    },
  };
}

describe('mandrel update entrypoint — production wiring', () => {
  it('does not throw "seam is required" when driven through the real default export', async () => {
    const fsFake = makeFs({ [CHANGELOG_PATH]: CHANGELOG_CONTENT });
    const cap = makeCapture();
    const { deps } = makeDeps(fsFake, cap);

    await assert.doesNotReject(() => run([], deps));
  });

  it('runs the ordered cycle: npm view → npm install → changelog, and reports success', async () => {
    const fsFake = makeFs({ [CHANGELOG_PATH]: CHANGELOG_CONTENT });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);

    await run([], deps);

    assert.deepEqual(calls, [
      'npm-view',
      `npm install mandrel@${TARGET_VERSION}`,
      'spawn:sync',
      'spawn:sync-commands',
      'spawn:sync-agents',
      `migrate:${CURRENT_VERSION}->${TARGET_VERSION}`,
      'spawn:doctor',
    ]);
    // The stubbed probe
    // reports an unstaged index, so the entrypoint must print the honest
    // "NOT staged" line with the exact `git add` remedy.
    const joined = cap.out.join('');
    assert.match(joined, /Updated to v1\.44\.0/);
    assert.match(
      joined,
      /The dependency bump is NOT staged\. Review and stage it: git add package\.json package-lock\.json/,
    );
    assert.doesNotMatch(joined, /staged for review/);
    assert.match(joined, /Changelog for v1\.44\.0/);
    assert.match(joined, /headline auto-update feature/);
    assert.doesNotMatch(joined, /an older fix/);
    assert.equal(cap.exitCode, null);
  });
});

describe('mandrel update entrypoint — freshness-cache population', () => {
  it('writes temp/version-check.json when resolving the target through a stale/absent cache', async () => {
    // No cache seeded → isStale treats it as absent → one network probe +
    // refreshCache write. This is exactly what keeps the version-current
    // doctor advisory non-empty.
    const fsFake = makeFs({ [CHANGELOG_PATH]: CHANGELOG_CONTENT });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);

    await run([], deps);

    assert.ok(calls.includes('npm-view'), 'expected one npm view probe');
    const cacheWrite = fsFake.writes.find((w) => w.path === CACHE_PATH);
    assert.ok(cacheWrite, 'expected the freshness cache to be written');
    const record = JSON.parse(cacheWrite.content);
    assert.equal(record.latestVersion, TARGET_VERSION);
    assert.equal(typeof record.checkedAt, 'string');
  });

  it('always probes the registry on explicit update even when cache is fresh (A1b)', async () => {
    // An explicit `mandrel update` bypasses the 24h cache so
    // the resolved target is always fresh from the registry. A fresh cache must
    // NOT suppress the probe on an explicit update call.
    const freshCache = `${JSON.stringify(
      { latestVersion: TARGET_VERSION, checkedAt: '2026-06-02T23:30:00.000Z' },
      null,
      2,
    )}\n`;
    const fsFake = makeFs({
      [CACHE_PATH]: freshCache,
      [CHANGELOG_PATH]: CHANGELOG_CONTENT,
    });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);

    await run([], deps);

    assert.ok(
      calls.includes('npm-view'),
      'explicit update must probe registry even with a fresh cache (A1b)',
    );
    assert.ok(
      calls.includes(`npm install mandrel@${TARGET_VERSION}`),
      'expected install at the probed target',
    );
  });
});

describe('mandrel update entrypoint — resolves current from the consumer pin', () => {
  it('resolves an updated action from a lagging package.json pin, with no currentVersion override (the #4525 repro)', async () => {
    // No `deps.currentVersion` — this is the production default-resolution
    // path. The pin, not any
    // node_modules resolution, must drive `current`.
    const consumerRoot = '/virtual/consumer';
    const fsFake = makeFs({
      [CHANGELOG_PATH]: CHANGELOG_CONTENT,
      // path.join, not string interpolation: resolveConsumerPinVersion joins
      // with the platform separator (backslash on Windows), so the fake key
      // must match exactly or the read 404s and silently falls through to
      // tier 3 (the real self-read, which then ENOENTs on the injected fake).
      [path.join(consumerRoot, 'package.json')]: JSON.stringify({
        dependencies: { mandrel: '^1.43.0' },
      }),
    });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);
    delete deps.currentVersion;
    deps.cwd = () => consumerRoot;

    await run([], deps);

    // The full 'updated' cycle ran — proving planUpdate saw `updated`, not
    // `resynced` — which is only possible if current (1.43.0, from the pin)
    // compared as behind target (1.44.0).
    assert.deepEqual(calls, [
      'npm-view',
      `npm install mandrel@${TARGET_VERSION}`,
      'spawn:sync',
      'spawn:sync-commands',
      'spawn:sync-agents',
      'migrate:1.43.0->1.44.0',
      'spawn:doctor',
    ]);
    const joined = cap.out.join('');
    assert.match(joined, /Updated to v1\.44\.0/);
    assert.equal(cap.exitCode, null);
  });

  it('resolves up-to-date (no npm-update) when the pin already matches the target', async () => {
    const consumerRoot = '/virtual/consumer2';
    const fsFake = makeFs({
      [CHANGELOG_PATH]: CHANGELOG_CONTENT,
      [path.join(consumerRoot, 'package.json')]: JSON.stringify({
        dependencies: { mandrel: `^${TARGET_VERSION}` },
      }),
    });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);
    delete deps.currentVersion;
    deps.cwd = () => consumerRoot;
    // Pin resolves current===target, so runUpdate probes drift. Stub it false
    // so this test stays hermetic — without this it falls through to the
    // real runAgentsDrift() against process.cwd()'s actual .agents/ state.
    deps.checkDrift = () => false;

    await run([], deps);

    assert.ok(
      !calls.some((c) => c.startsWith('npm install')),
      'pin already matches target — no install should run',
    );
    assert.match(cap.out.join(''), /Already up to date/);
  });
});

describe('mandrel update entrypoint — --dry-run', () => {
  it('never installs and prints the step plan (A1b, A1c)', async () => {
    // The cache is bypassed even on dry-run — the version is
    // resolved fresh from the registry to show the real available version in
    // the plan. However, no npm install, no sync, no migrate, and no doctor
    // run — those effectful seams never fire.
    const freshCache = `${JSON.stringify(
      { latestVersion: TARGET_VERSION, checkedAt: '2026-06-02T23:30:00.000Z' },
      null,
      2,
    )}\n`;
    const fsFake = makeFs({
      [CACHE_PATH]: freshCache,
      [CHANGELOG_PATH]: CHANGELOG_CONTENT,
    });
    const cap = makeCapture();
    const { calls, deps } = makeDeps(fsFake, cap);

    await run(['--dry-run'], deps);

    assert.ok(
      !calls.some((c) => c.startsWith('npm install')),
      'dry-run must not install',
    );
    assert.ok(
      !calls.some((c) => c.startsWith('spawn:')),
      'dry-run must not spawn any post-install phase',
    );
    assert.ok(
      !calls.some((c) => c.startsWith('migrate:')),
      'dry-run must not run migrations',
    );

    const joined = cap.out.join('');
    assert.match(joined, /planned upgrade v1\.43\.0 → v1\.44\.0/);
    assert.match(joined, /Dry run: no files written/);
    assert.match(joined, /sync-commands/);
    assert.equal(cap.exitCode, null);
  });
});
