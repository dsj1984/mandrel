// Real-git acceptance leg for `readBaseFromGit`.
//
// This file is tagged `test:integration` (via the `*.integration.test.js`
// glob in INTEGRATION_INCLUDE) so the fixture-setup cost does not tax the
// quick-feedback loop. The unit-level mock tests live in git-base.test.js.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runCheckBaselines } from '../../.agents/scripts/check-baselines.js';

import {
  __cacheSize,
  __resetForTests,
  readBaseFromGit,
} from '../../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  copyGitRepo,
  makeGitRepo,
  makeGitTemplate,
  runGit,
  seedGitIdentity,
  writeFiles,
} from '../fixtures/git-fixture.js';

describe('readBaseFromGit — real git repo (integration)', () => {
  afterEach(() => {
    __resetForTests();
  });

  it('reads from a real temp git repo (acceptance: exits 0 on fixture)', () => {
    const dir = makeGitRepo();
    try {
      __resetForTests(); // restore real spawnSync
      const got = readBaseFromGit('HEAD', 'baseline.json', { cwd: dir });
      assert.ok(got !== null, 'HEAD:baseline.json should exist');
      assert.match(got, /"floor":\s*40/);
      // Second call exercises the real-spawn → cache transition.
      const sizeBefore = __cacheSize();
      const got2 = readBaseFromGit('HEAD', 'baseline.json', { cwd: dir });
      assert.equal(got2, got);
      assert.equal(
        __cacheSize(),
        sizeBefore,
        'second read must not grow cache',
      );

      const missing = readBaseFromGit('HEAD', 'no-such-file.json', {
        cwd: dir,
      });
      assert.equal(missing, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The leg that would have caught the defect
  // originally. Every mock in the unit suite reports whatever shape it is
  // told to; only a real `git show` through a real pipe exercises the
  // spawnSync stdout ceiling. Pre-fix this read died with
  // `status: null / SIGTERM / ENOBUFS` at ~1,064,960 bytes.
  it('reads a baseline larger than the 1 MB spawnSync default in full', () => {
    // Comfortably past the 1 MB default, and JSON so the shape matches a
    // real baseline envelope rather than an opaque blob.
    const rows = Array.from({ length: 26000 }, (_, i) => ({
      path: `src/generated/module-${String(i).padStart(6, '0')}.js`,
      score: 80,
      killed: 1,
      survived: 0,
    }));
    const fileContent = JSON.stringify({ kernelVersion: '0.1.0', rows });
    assert.ok(
      fileContent.length > 1024 * 1024,
      `fixture must exceed the 1 MB default to be a witness; got ${fileContent.length}`,
    );

    const dir = makeGitRepo({
      prefix: 'git-fixture-oversize-',
      fileName: 'big-baseline.json',
      fileContent,
    });
    try {
      __resetForTests(); // restore real spawnSync
      const got = readBaseFromGit('HEAD', 'big-baseline.json', { cwd: dir });
      assert.ok(got !== null, 'oversize baseline must not read as absent');
      assert.equal(
        got.length,
        fileContent.length,
        'the full byte length must come back — a truncated read is the defect',
      );
      assert.equal(JSON.parse(got).rows.length, rows.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const CLI = fileURLToPath(
  new URL('../../.agents/scripts/check-baselines.js', import.meta.url),
);
const COVERAGE = 'baselines/coverage.json';
const MUTATION = 'baselines/mutation.json';

const baselineText = (kind, rows) =>
  JSON.stringify({
    $schema: `${kind}.schema.json`,
    kernelVersion: currentKernelVersion(kind),
    rows,
  });
const covRow = (file, pct) => ({
  path: file,
  lines: pct,
  branches: pct,
  functions: pct,
});
const coverage = (a, b = 100) =>
  baselineText('coverage', [covRow('src/a.js', a), covRow('src/b.js', b)]);
const mutation = (score) =>
  baselineText('mutation', [
    { path: 'src/a.js', score: score, killed: 1, survived: 0 },
  ]);

const AGENTRC = JSON.stringify({
  project: {
    baseBranch: 'main',
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
  delivery: {
    quality: {
      gates: {
        coverage: {
          floors: { '*': { lines: 1, branches: 1, functions: 1 } },
          tolerance: { kind: 'absolute', value: 6 },
        },
        mutation: {
          floors: { '*': { score: 1 } },
          tolerance: { kind: 'absolute', value: 0.5 },
        },
        'bundle-size': { enabled: true },
      },
    },
  },
});

const run = (cwd, env = {}, ...argv) =>
  runCheckBaselines({ argv: ['--no-friction', ...argv], cwd, env });
const gateOf = (res, kind) => res.report.gates.find((g) => g.kind === kind);

describe('check-baselines — the base a checkout resolves (integration)', () => {
  let origin;
  const clones = [];

  /** `origin`: `main` holds the base rows, `feature` commits `files` on top. */
  before(() => {
    origin = makeGitTemplate({
      prefix: 'base-origin-',
      files: {
        '.agentrc.json': AGENTRC,
        [COVERAGE]: coverage(98),
        [MUTATION]: mutation(90),
      },
    });
  });

  after(() => {
    for (const dir of [origin, ...clones]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    __resetForTests();
  });

  function originWithFeature(files) {
    const dir = copyGitRepo(origin);
    clones.push(dir);
    runGit(dir, 'checkout', '-q', '-b', 'feature');
    writeFiles(dir, files);
    runGit(dir, 'add', '-A');
    runGit(dir, 'commit', '-q', '-m', 'feature');
    return dir;
  }

  function clone(from, ...args) {
    const dir = makeTempDir('base-clone-');
    clones.push(dir);
    runGit(dir, 'clone', '-q', ...args, pathToFileURL(from).href, '.');
    seedGitIdentity(dir);
    __resetForTests();
    return dir;
  }

  /** What actions/checkout leaves for a pull request: no local base branch. */
  function pullRequestCheckout(from) {
    const dir = clone(from, '--branch', 'feature');
    runGit(dir, 'checkout', '-q', '--detach');
    runGit(dir, 'branch', '-q', '--delete', '--force', 'feature');
    assert.equal(runGit(dir, 'branch', '--list', 'main'), '');
    return dir;
  }

  it('compares every enabled gate with origin/main when only that ref exists', async () => {
    const dir = pullRequestCheckout(
      originWithFeature({ [COVERAGE]: coverage(80), [MUTATION]: mutation(60) }),
    );
    const res = await run(dir, {}, '--gate', 'coverage,mutation');
    assert.equal(res.exitCode, 4);
    for (const kind of ['coverage', 'mutation']) {
      assert.equal(gateOf(res, kind).baseRead, true, kind);
      assert.equal(gateOf(res, kind).regressionCount, 1, kind);
      assert.equal(
        gateOf(res, kind).baseRef,
        runGit(dir, 'rev-parse', 'origin/main'),
      );
    }
  });

  it('passes the same checkout when the drop is inside the tolerance', async () => {
    const dir = pullRequestCheckout(
      originWithFeature({ [COVERAGE]: coverage(93) }),
    );
    const res = await run(dir, {}, '--gate', 'coverage');
    assert.equal(res.exitCode, 0);
    assert.equal(gateOf(res, 'coverage').baseRead, true);
  });

  it('falls back to the local base branch without a remote', async () => {
    const dir = originWithFeature({ [COVERAGE]: coverage(80) });
    const res = await run(dir, {}, '--gate', 'coverage');
    assert.equal(res.exitCode, 4);
  });

  it('does not blame a branch that is behind for rows the base improved since', async () => {
    const from = originWithFeature({ 'src/new.js': 'export const x = 1;\n' });
    runGit(from, 'checkout', '-q', 'main');
    writeFiles(from, { [COVERAGE]: coverage(98), [MUTATION]: mutation(99) });
    runGit(from, 'commit', '-q', '-am', 'improve main');
    const dir = pullRequestCheckout(from);

    const res = await run(dir, {}, '--gate', 'coverage,mutation');
    assert.equal(res.exitCode, 0);
    assert.equal(gateOf(res, 'mutation').baseRead, true);

    const tip = await run(
      dir,
      { BASELINE_REF: 'origin/main' },
      '--gate',
      'mutation',
    );
    assert.equal(tip.exitCode, 4, 'BASELINE_REF is used as given');
    assert.equal(gateOf(tip, 'mutation').baseRef, 'origin/main');
  });

  it('checks floors only under BASELINE_SCOPE=full', async () => {
    const dir = pullRequestCheckout(
      originWithFeature({ [COVERAGE]: coverage(80) }),
    );
    const res = await run(
      dir,
      { BASELINE_SCOPE: 'full', BASELINE_REF: 'no-such-ref' },
      '--gate',
      'coverage',
    );
    assert.equal(res.exitCode, 0);
    assert.equal(gateOf(res, 'coverage').baseRead, false);
    assert.equal(gateOf(res, 'coverage').baseRef, null);
  });

  it('exits 3 in a single-commit checkout and prints the fetch that fixes it', async () => {
    const dir = clone(
      originWithFeature({ [COVERAGE]: coverage(80) }),
      '--depth',
      '1',
      '--branch',
      'feature',
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !k.startsWith('GIT_') && !k.startsWith('BASELINE_'),
      ),
    );
    const cli = () =>
      spawnSync(
        process.execPath,
        [CLI, '--no-friction', '--gate', 'coverage'],
        { cwd: dir, encoding: 'utf8', env },
      );
    const shallow = cli();
    assert.equal(shallow.status, 3, shallow.stdout + shallow.stderr);
    const { error } = JSON.parse(shallow.stdout);
    assert.match(error, /base ref origin\/main does not resolve/);
    assert.match(error, /fetch-depth: 0/);

    const [, fetchArgs] = /`git (fetch [^`]+)`/.exec(error);
    runGit(dir, ...fetchArgs.split(' '));
    assert.equal(cli().status, 4, 'the printed fetch makes the compare run');
  });

  it('exits 3 when the base branch is there but shares no history', async () => {
    const dir = clone(
      originWithFeature({ [COVERAGE]: coverage(80) }),
      '--depth',
      '1',
      '--no-single-branch',
      '--branch',
      'feature',
    );
    await assert.rejects(run(dir), (err) => {
      assert.equal(err.exitCode, 3);
      assert.match(err.message, /HEAD and origin\/main have no merge base/);
      assert.match(err.message, /git fetch --unshallow origin /);
      return true;
    });
  });

  it('exits 3 on a mistyped BASELINE_REF, naming it', async () => {
    const dir = pullRequestCheckout(
      originWithFeature({ [COVERAGE]: coverage(80) }),
    );
    await assert.rejects(run(dir, { BASELINE_REF: 'origin/mian' }), (err) => {
      assert.equal(err.exitCode, 3);
      assert.match(err.message, /base ref origin\/mian does not resolve/);
      assert.match(err.message, /git fetch origin \+refs\/heads\/mian:/);
      return true;
    });
  });

  it('passes and reports a baseline file the resolved base does not have', async () => {
    const dir = pullRequestCheckout(
      originWithFeature({
        'baselines/bundle-size.json': baselineText('bundle-size', []),
      }),
    );
    const res = await run(dir, {}, '--gate', 'bundle-size', '--format', 'text');
    assert.equal(res.exitCode, 0);
    assert.equal(gateOf(res, 'bundle-size').baseRead, false);
    assert.match(res.output, /baseRead=false — compare skipped/);
  });
});
