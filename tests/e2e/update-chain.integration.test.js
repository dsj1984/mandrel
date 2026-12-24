import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
/**
 * End-to-end (real-binary) coverage of the `mandrel update` upgrade chain.
 *
 * Unlike the seam-driven unit tests in `lib/cli/__tests__/update*.test.js`
 * (which inject fakes into `runUpdate`), this suite drives the **real** binary —
 * `node node_modules/mandrel/bin/mandrel.js update` — through its full
 * production chain against a real temp consumer:
 *
 *   resolve newest (`npm view`) → install the new version (real `npm install`) →
 *   re-exec `mandrel sync` / `doctor` from the **newly-installed** binary →
 *   surface the changelog.
 *
 * It is the only test that proves the `mandrel update` cycle end-to-end over a
 * genuine argv → dispatch → package-resolution → install → child-process
 * re-exec → disk round trip, asserting the headline contract: after an update,
 * **`.agents/` re-materializes** and **`mandrel doctor` reports ready**.
 *
 * ## Deterministic + offline (no live registry)
 *
 * Two boundaries in `mandrel update` would otherwise hit the network; both are
 * pinned to local sources so the test is hermetic:
 *
 *   1. The `npm view mandrel version` target probe is pointed at a **loopback
 *      registry** ({@link module:tests/e2e/helpers/local-registry}) that
 *      advertises a tarball THIS repo packed — so "newest" is a fixed, local
 *      value, never whatever is live on npmjs.com.
 *   2. The install step is driven via `--install-cmd "npm install --offline
 *      … <tarball>"`, so the dependency tree resolves from the local npm cache
 *      with zero network.
 *
 * ## Warm-cache precondition (graceful skip on a cold runner)
 *
 * That `--offline` install assumes the local npm cache is **warm** — on a dev
 * machine it is, from the repo's own install. A lockfile-less `--offline`
 * resolve needs the consumer deps' package-*metadata* (e.g.
 * `registry.npmjs.org/ajv`, to resolve `ajv@^8.20.0`), not just their tarballs.
 * A fresh CI runner's `npm ci --ignore-scripts` caches the lockfile-pinned
 * tarballs but NOT that metadata, so the resolve fails with `ENOTCACHED`. The
 * suite therefore **probes** the cache once at module load (see `setup()` /
 * COLD_CACHE_SKIP) and skips cleanly with a clear reason when it is cold,
 * instead of adding a costly/flaky online install. The update chain stays
 * covered on a cold runner by the activated `lib/cli/__tests__/update*.test.js`
 * unit suites and the Install Matrix workflow's real published-package install.
 *
 * The "current" (pre-update) version is seeded **below** the packed version by
 * rewriting the seeded `node_modules/mandrel/package.json`, so `update` has a
 * real upgrade to perform (current `X` → newest `Y`) rather than short-circuiting
 * on the up-to-date / drift-heal path.
 *
 * ## Why the `update` run is driven async (load-bearing)
 *
 * The loopback registry runs on **this test process's event loop**. `mandrel
 * update`'s first step shells `npm view`, which blocks on a registry response.
 * Driving the child with a synchronous `spawnSync` would freeze this event loop
 * for the whole run, so the in-process registry could never answer `npm view`
 * and the chain would deadlock. The update run therefore uses an **async**
 * `spawn` ({@link runBinary}) so the event loop keeps serving the registry.
 * (The seed `npm install` / `--version` probes stay synchronous — no in-process
 * server has to respond during them.)
 *
 * ## Hermetic doctor verdict
 *
 * `mandrel doctor`'s `github-token` / `gh-auth` checks consult the environment
 * (and `gh auth token`) for a token. To keep the ready verdict independent of
 * the running machine's GitHub-auth state, the child env carries a **dummy**
 * `GITHUB_TOKEN`/`GH_TOKEN`: `github-token` passes on the env token and `gh-auth`
 * degrades to warn-and-skip (the documented behaviour when a token is present
 * but `gh auth status` cannot validate it). This mirrors how the Install Matrix
 * workflow exports a token so doctor is honestly green. The `gh` CLI must be on
 * PATH (the `gh-available` check) — the same precondition the Install Matrix
 * gate already relies on.
 *
 * ## Tier and install budget
 *
 * This file lives in the dedicated **`e2e` tier** (`tests/e2e/**`, see
 * `listTestFilesForTier` in `.agents/scripts/lib/test-tiers.js`): `npm test`,
 * `test:quick` and `test:integration` all exclude it, `npm run test:e2e` runs
 * it, and CI runs that tier as its own per-PR job. It is a real `npm pack` +
 * real `npm install`, so it is slow by construction and does not belong in the
 * loop a pre-push hook pays for.
 *
 * Within the tier it issues **one** `npm install` per run. The consumer is
 * seeded once at module load (that install doubles as the warm-cache probe)
 * and each `it` receives a recursive copy — see `setup()` and `seedConsumer()`.
 * Every temp dir and the loopback server are torn down in `after`.
 *
 * Security (security-baseline § Secrets Management / Transport): the only token
 * placed in any env is a non-secret literal dummy used solely to exercise the
 * doctor degrade path; the registry binds to 127.0.0.1; no real credentials or
 * network egress are involved.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { after, before, describe, it } from 'node:test';

import { REPO_ROOT } from './helpers/cli-harness.js';
import { startLocalRegistry } from './helpers/local-registry.js';

const PACKAGE_NAME = 'mandrel';

/**
 * Hard ceiling for a single `mandrel update` run. Generous (real `npm install`
 * + two child-process re-exec phases) but bounded, so a regression that
 * deadlocks the chain fails the test fast instead of hanging CI.
 */
const UPDATE_TIMEOUT_MS = 180_000;

/** A payload file guaranteed to ship in the `.agents/` tree — proves materialization. */
const KNOWN_PAYLOAD_FILE = path.join('.agents', 'instructions.md');

/**
 * A config valid before 2.148.0, which retired both keys, plus the disabled
 * lint gate, a valid value every migration run must leave alone.
 */
const OLD_CONFIG = {
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    commands: { lint: null },
  },
  delivery: {
    acceptanceEval: { maxRounds: 3 },
    routing: { ceremonyProfile: 'strict' },
  },
};

const MIGRATED_CONFIG = {
  project: OLD_CONFIG.project,
  delivery: { codeReview: { maxRounds: 3 } },
};

/** The doctor "ready" verdict line (lib/cli/doctor.js). */
const DOCTOR_READY_RE = /✅\s+Ready \(\d+\/\d+ checks passed\)/;

/**
 * A non-secret literal token. Present only so doctor's `github-token` check
 * passes (env token) and `gh-auth` degrades to its documented warn-and-skip
 * path. Never a real credential.
 */
const DUMMY_TOKEN = 'mandrel-e2e-dummy-token';

/**
 * Cold-cache skip guard.
 *
 * Set at **module load** (in the top-level `setup()` below), NOT in a `before`
 * hook — `it(..., { skip })` snapshots its options when `describe` runs its
 * body, which is *before* any `before` hook fires, so a hook-set value would
 * always read stale `false`. The same load-time timing is why the PTY guard
 * runs at module scope. A string reason means "skip"; `false` means "cache is
 * warm, run normally".
 *
 * @type {string | false}
 */
let COLD_CACHE_SKIP = false;

/**
 * Decrement a semver to the nearest lower valid version, so the seeded
 * "current" install sits below the packed "newest" and `update` has work to do.
 *
 * @param {string} version - e.g. "1.64.0".
 * @returns {string} a strictly-lower semver, e.g. "1.63.0".
 */
function previousVersion(version) {
  const [maj, min, pat] = version.split('.').map((n) => Number.parseInt(n, 10));
  if (pat > 0) return `${maj}.${min}.${pat - 1}`;
  if (min > 0) return `${maj}.${min - 1}.0`;
  return `${Math.max(0, maj - 1)}.0.0`;
}

const createdDirs = [];

/** Make a tracked temp dir (realpath'd for macOS /var symlink parity). */
function mkTempDir(prefix) {
  const dir = fs.realpathSync(makeTempDir(prefix));
  createdDirs.push(dir);
  return dir;
}

/**
 * Build a child env that is offline + hermetic:
 *   - `npm_config_registry` → the loopback registry (steers `npm view`).
 *   - `NODE_ENV=test` and no `NOTIFICATION_WEBHOOK_URL` (no stray POSTs).
 *   - dummy GitHub token (doctor verdict independent of machine auth state).
 *
 * @param {string} registryUrl
 * @returns {NodeJS.ProcessEnv}
 */
function updateEnv(registryUrl) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    npm_config_registry: registryUrl,
    GITHUB_TOKEN: DUMMY_TOKEN,
    GH_TOKEN: DUMMY_TOKEN,
  };
  delete env.NOTIFICATION_WEBHOOK_URL;
  return env;
}

/**
 * Run the binary **asynchronously** and resolve once it exits.
 *
 * This MUST be async (not `spawnSync`). The loopback registry runs on **this
 * test process's event loop**; `mandrel update`'s very first step shells
 * `npm view mandrel version`, which blocks on a response from that registry. A
 * synchronous `spawnSync(update)` would freeze this event loop for the whole
 * run — so the in-process registry could never answer the `npm view` request,
 * and `update` → `spawnSync(npm view)` would deadlock forever. Driving the
 * child asynchronously keeps the event loop pumping so the registry responds.
 *
 * A bounded timeout SIGKILLs a wedged child so a regression fails fast.
 *
 * @param {string} binPath - Absolute path to the consumer's `mandrel` binary.
 * @param {string[]} args - Subcommand + flags.
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs?: number }} opts
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runBinary(binPath, args, { cwd, env, timeoutMs = UPDATE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

/**
 * Pack this repo, derive the "current" tarball, and install the one master
 * consumer every test copies — all at **module load** so the results are
 * available when `describe` snapshots the `it(..., { skip })` options (see
 * COLD_CACHE_SKIP). Returns the immutable artifacts the suite consumes; sets
 * the module-scoped COLD_CACHE_SKIP as a side effect when that install fails,
 * which is what a cache too cold to resolve consumer deps offline looks like.
 *
 * @returns {{ newestTarball: string, currentTarball: string, newestVersion: string, manifest: object, currentVersion: string, seedDir: string }}
 */
function setup() {
  // Pack THIS repo into a tarball — the artifact `npm publish` would ship and
  // the "newest" version `update` resolves to. `--ignore-scripts` skips the
  // `prepare` hook (the repo `.npmrc` also sets ignore-scripts=true); pack
  // honours package.json `files` so `.agents/`, `bin/`, `lib/` are included.
  // Capture stdout (the tarball filename) but DISCARD stderr — `npm pack`
  // streams the full ~855-line "Tarball Contents" notice to stderr.
  const packDir = mkTempDir('mandrel-e2e-pack-');
  const packed = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--pack-destination', packDir],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
    .trim()
    .split('\n')
    .pop()
    .trim();
  const newestTarball = path.join(packDir, packed);
  assert.ok(
    fs.existsSync(newestTarball),
    `npm pack did not produce a tarball at ${newestTarball}`,
  );

  // Read the manifest straight from the tarball so the loopback packument
  // mirrors the real published metadata, and learn the packed version.
  const extractDir = mkTempDir('mandrel-e2e-extract-');
  execFileSync('tar', ['-xzf', newestTarball, '-C', extractDir], {
    encoding: 'utf8',
  });
  const pkgRoot = path.join(extractDir, 'package');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'),
  );
  const newestVersion = String(manifest.version);
  const currentVersion = previousVersion(newestVersion);
  assert.notEqual(
    currentVersion,
    newestVersion,
    'seeded current version must differ from newest',
  );

  // Derive a genuine "current" tarball (one minor below) by rewriting the
  // extracted manifest's version and re-taring. Installing this gives the
  // consumer a real `currentVersion` payload — so the update's install of the
  // newest tarball is a genuine version change npm actually applies (a plain
  // re-install of the SAME version is a no-op npm skips, which would leave the
  // installed version unchanged and break the upgrade assertion).
  fs.writeFileSync(
    path.join(pkgRoot, 'package.json'),
    `${JSON.stringify({ ...manifest, version: currentVersion }, null, 2)}\n`,
  );
  const currentTarball = path.join(packDir, `mandrel-${currentVersion}.tgz`);
  execFileSync('tar', ['-czf', currentTarball, '-C', extractDir, 'package'], {
    encoding: 'utf8',
  });
  assert.ok(
    fs.existsSync(currentTarball),
    `failed to derive the current (${currentVersion}) tarball`,
  );

  // Seed the ONE consumer this suite installs, and let that
  // install double as the cold-cache probe.
  //
  // The install IS
  // the probe: if it exits non-zero, the local npm cache lacks the consumer's
  // dep metadata (ENOTCACHED on a fresh CI runner), so COLD_CACHE_SKIP is set
  // and every `it` skips with a clear reason; if it succeeds, the resulting
  // tree is the master seed every test copies. One spawn, both answers.
  const seedDir = mkTempDir('mandrel-e2e-seed-');
  fs.writeFileSync(
    path.join(seedDir, 'package.json'),
    `${JSON.stringify(
      { name: 'update-e2e-consumer', version: '1.0.0', private: true },
      null,
      2,
    )}\n`,
  );
  const seedInstall = spawnSync(
    'npm',
    [
      'install',
      currentTarball,
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ],
    { cwd: seedDir, encoding: 'utf8' },
  );
  if (seedInstall.status !== 0) {
    COLD_CACHE_SKIP =
      'npm cache cold for consumer deps (e.g. ajv metadata); update-chain ' +
      'e2e requires a warm cache — runs locally / where the cache is warm, ' +
      'skipped here';
    return {
      newestTarball,
      currentTarball,
      newestVersion,
      manifest,
      currentVersion,
      seedDir,
    };
  }

  // Pre-state invariants, asserted once on the artifact every test copies —
  // `--ignore-scripts` means `.agents/` is NOT materialized yet, and the
  // installed binary really is the "current" version (no manifest-rewrite
  // hack: npm installed it for real).
  assert.ok(
    !fs.existsSync(path.join(seedDir, '.agents')),
    'seeded consumer must start with no materialized .agents/',
  );
  const seedVersion = spawnSync(
    process.execPath,
    [
      path.join(seedDir, 'node_modules', PACKAGE_NAME, 'bin', 'mandrel.js'),
      '--version',
    ],
    { cwd: seedDir, encoding: 'utf8' },
  );
  assert.equal(
    seedVersion.stdout.trim(),
    currentVersion,
    'seeded binary must report the current version',
  );

  return {
    newestTarball,
    currentTarball,
    newestVersion,
    manifest,
    currentVersion,
    seedDir,
  };
}

// Run setup at module load (before `describe` snapshots the `it` skip options).
const { newestTarball, newestVersion, manifest, seedDir } = setup();

/**
 * The install `mandrel update` is told to run. Offline against the packed
 * tarball, so the chain's install boundary is real but hermetic.
 */
const INSTALL_CMD = `npm install --offline --ignore-scripts --no-audit --no-fund ${newestTarball}`;

describe('mandrel update — real-binary upgrade chain (e2e)', () => {
  let consumerDirs = [];
  /** @type {Awaited<ReturnType<typeof startLocalRegistry>> | null} */
  let registry = null;

  /**
   * The one real upgrade this suite performs, and its result.
   *
   * Both cases need a consumer that has been through the chain once — the
   * first to assert on that run, the second to have something already-current
   * to re-run against.
   *
   * @type {{ dir: string, binPath: string, run: Awaited<ReturnType<typeof runBinary>> } | null}
   */
  let upgraded = null;

  before(async () => {
    if (COLD_CACHE_SKIP) return;
    const { dir, binPath } = seedConsumer();
    writeConfig(dir, OLD_CONFIG);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['commit', '-qm', 'consumer'],
    ]) {
      git(dir, ...args);
    }
    registry = await startLocalRegistry({
      tarballPath: newestTarball,
      version: newestVersion,
      manifest,
    });
    // Drive the REAL update chain ASYNC (see runBinary — the in-process
    // registry must keep answering `npm view` while the child runs). The
    // install uses --install-cmd so it pulls the tarball offline; the
    // `npm view` target probe hits the loopback registry.
    const run = await runBinary(
      binPath,
      ['update', '--install-cmd', INSTALL_CMD],
      {
        cwd: dir,
        env: updateEnv(registry.url),
      },
    );
    upgraded = { dir, binPath, run };
  });

  after(async () => {
    if (registry) {
      await registry.close();
      registry = null;
    }
    for (const dir of consumerDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    consumerDirs = [];
    while (createdDirs.length > 0) {
      fs.rmSync(createdDirs.pop(), { recursive: true, force: true });
    }
  });

  // A git hook's GIT_DIR would point this at the checkout under test.
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const git = (dir, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args],
      { cwd: dir, encoding: 'utf8', env: gitEnv },
    );

  const configPath = (dir) => path.join(dir, '.agentrc.json');
  const writeConfig = (dir, config) =>
    fs.writeFileSync(configPath(dir), JSON.stringify(config));
  const readConfig = (dir) =>
    JSON.parse(fs.readFileSync(configPath(dir), 'utf8'));

  /** A private copy of the consumer that has been through the upgrade. */
  function copyUpgraded(prefix) {
    const dir = mkTempDir(prefix);
    consumerDirs.push(dir);
    fs.cpSync(upgraded.dir, dir, { recursive: true, verbatimSymlinks: true });
    return {
      dir,
      binPath: path.join(
        dir,
        'node_modules',
        PACKAGE_NAME,
        'bin',
        'mandrel.js',
      ),
    };
  }

  /**
   * Hand this `it` its own consumer: a recursive **copy** of the master seed
   * installed once at module load, whose `mandrel` is genuinely at
   * `currentVersion` with NO `.agents/` materialized — the pre-upgrade state.
   *
   * `verbatimSymlinks` keeps
   * `node_modules/.bin/*` as the relative links npm wrote — the default would
   * rewrite them to absolute paths pointing back into the master seed, which
   * is exactly the cross-test coupling a per-test consumer exists to avoid.
   *
   * @returns {{ dir: string, binPath: string }}
   */
  function seedConsumer() {
    const dir = mkTempDir('mandrel-e2e-update-');
    consumerDirs.push(dir);
    fs.cpSync(seedDir, dir, { recursive: true, verbatimSymlinks: true });

    const binPath = path.join(
      dir,
      'node_modules',
      PACKAGE_NAME,
      'bin',
      'mandrel.js',
    );
    // Pre-state invariants for THIS consumer. The version assertion lives on
    // the master seed (see `setup`), which every copy is byte-identical to;
    // what has to be true here is that the copy actually carries the payload
    // and is still pre-materialization.
    assert.ok(
      fs.existsSync(binPath),
      `copied consumer is missing the seeded binary at ${binPath}`,
    );
    assert.ok(
      !fs.existsSync(path.join(dir, '.agents')),
      'consumer must start with no materialized .agents/',
    );

    return { dir, binPath };
  }

  it('upgrades current → newest, re-materializes .agents/, and doctor reports ready', {
    skip: COLD_CACHE_SKIP,
  }, async () => {
    const { dir, binPath, run } = upgraded;

    const detail = `\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`;

    assert.ok(!run.timedOut, `mandrel update timed out${detail}`);

    assert.equal(run.status, 0, `mandrel update exited non-zero${detail}`);
    assert.match(
      run.stdout,
      new RegExp(`Updated to v${newestVersion.replace(/\./g, '\\.')}`),
      `expected the "Updated to v${newestVersion}" success line${detail}`,
    );

    // 2. The `npm view` probe actually hit the loopback registry (proves the
    //    real target-resolution boundary ran, not a short-circuit).
    assert.ok(
      registry.requests.some((u) => u.startsWith(`/${PACKAGE_NAME}`)),
      `the loopback registry should have served the mandrel packument${detail}`,
    );

    // 3. `.agents/` re-materialized from the newly-installed payload (the
    //    headline contract).
    assert.ok(
      fs.statSync(path.join(dir, KNOWN_PAYLOAD_FILE)).isFile(),
      `expected ${KNOWN_PAYLOAD_FILE} to be re-materialized after update${detail}`,
    );

    const verAfter = spawnSync(process.execPath, [binPath, '--version'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(
      verAfter.stdout.trim(),
      newestVersion,
      `installed version should be ${newestVersion} after update${detail}`,
    );

    // 5. doctor reported ready — emitted by the re-exec'd doctor phase, which
    //    runs from the NEW binary (so agents-drift compares against the new
    //    payload). The dummy token keeps the verdict independent of machine auth.
    assert.match(
      run.stdout,
      DOCTOR_READY_RE,
      `expected a "✅ Ready" doctor verdict in update output${detail}`,
    );

    // 6. The keys the new version retired are gone, in the same run.
    assert.deepEqual(readConfig(dir), MIGRATED_CONFIG, detail);
    assert.match(
      run.stdout,
      /moved \.agentrc\.json delivery\.acceptanceEval\.maxRounds = 3 to delivery\.codeReview\.maxRounds/,
    );

    // 7. The closing line names that tracked config beside the bump.
    assert.match(
      run.stdout,
      /git add package\.json package-lock\.json \.agentrc\.json\n/,
      detail,
    );

    // 8. The one sync phase generated both hosts' files.
    for (const rel of [
      '.claude/commands/mandrel-plan.md',
      '.claude/agents/story-worker.md',
      '.agents/skills/workflows/mandrel-plan/SKILL.md',
      '.codex/agents/mandrel-story-worker.toml',
    ]) {
      assert.ok(fs.existsSync(path.join(dir, rel)), `${rel}${detail}`);
    }
  });

  it('lets an updater released earlier finish its phases against this version', {
    skip: COLD_CACHE_SKIP,
  }, async () => {
    const { dir, binPath } = copyUpgraded('mandrel-e2e-old-updater-');
    for (const phase of [
      'sync',
      'sync-commands',
      'sync-agents',
      'migrate',
      'doctor',
    ]) {
      const run = await runBinary(binPath, [phase], {
        cwd: dir,
        env: updateEnv(registry.url),
      });
      assert.equal(run.status, 0, `${phase}\n${run.stdout}\n${run.stderr}`);
    }
  });

  it('frees a consumer already stuck on a retired key, by `sync` or by `update`', {
    skip: COLD_CACHE_SKIP,
  }, async () => {
    for (const args of [['sync'], ['update', '--install-cmd', INSTALL_CMD]]) {
      const { dir, binPath } = copyUpgraded('mandrel-e2e-stuck-');
      writeConfig(dir, OLD_CONFIG);
      // The old updater recorded no migrated version.
      fs.rmSync(path.join(dir, '.agents', '.mandrel-migrated-version'));

      const run = await runBinary(binPath, args, {
        cwd: dir,
        env: updateEnv(registry.url),
      });
      const detail = `\n${args[0]}\n${run.stdout}\n${run.stderr}`;
      assert.equal(run.status, 0, detail);
      assert.deepEqual(readConfig(dir), MIGRATED_CONFIG, detail);
      assert.doesNotMatch(run.stdout, /Already up to date/);
    }
  });

  it('is re-runnable: a second update on the now-current consumer is a no-op (already up to date)', {
    skip: COLD_CACHE_SKIP,
  }, async () => {
    // Start from a COPY of the already-upgraded consumer, not from a second
    // real upgrade of a fresh seed: the first run is setup for this case, and
    // repeating it bought nothing but another `npm install`. A copy also keeps
    // this case independent of whatever the first one did to its own tree.
    const first = upgraded.run;
    assert.ok(!first.timedOut, `first update timed out:\n${first.stderr}`);
    assert.equal(
      first.status,
      0,
      `first update failed:\n${first.stdout}\n${first.stderr}`,
    );

    const { dir, binPath } = copyUpgraded('mandrel-e2e-rerun-');

    // Second update: current === newest AND .agents/ matches the payload, so the
    // drift-aware short-circuit reports "Already up to date" and performs no
    // install (idempotency — instructions.md § 3.4).
    const second = await runBinary(
      binPath,
      ['update', '--install-cmd', INSTALL_CMD],
      { cwd: dir, env: updateEnv(registry.url) },
    );
    const detail = `\n--- stdout ---\n${second.stdout}\n--- stderr ---\n${second.stderr}`;
    assert.ok(!second.timedOut, `second update timed out${detail}`);
    assert.equal(second.status, 0, `second update exited non-zero${detail}`);
    assert.match(
      second.stdout,
      /Already up to date/,
      `second update should short-circuit as up-to-date${detail}`,
    );
    assert.ok(
      fs.existsSync(path.join(dir, KNOWN_PAYLOAD_FILE)),
      `${KNOWN_PAYLOAD_FILE} must remain materialized after a no-op update${detail}`,
    );
  });
});
