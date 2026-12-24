/**
 * The coverage-capture gate spawns `npm run test:coverage`, so registering it
 * for a consumer that has no such script is a guaranteed first-try close
 * failure — and because CRAP mode drops the plain `test` gate, that consumer
 * would have NO working test gate at all. `buildDefaultGates` now probes the
 * consumer's `package.json` (injected here via `packageScripts`) and:
 *   - registers coverage-capture ONLY when the coverage or CRAP gate is on
 *     AND the capture script (`coverage.captureScript`) exists;
 *   - restores the plain `test` gate whenever coverage-capture is not the
 *     active test runner, so there is always a working test gate.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { runCoverageCapture } from '../../../.agents/scripts/coverage-capture.js';
import { resolveCrapPreviewIncremental } from '../../../.agents/scripts/lib/baselines/crap-preview-incremental.js';
import { resolveCaptureBaseRef } from '../../../.agents/scripts/lib/changed-files.js';
import { buildDefaultGates } from '../../../.agents/scripts/lib/close-validation/gates.js';
import {
  computeContentDigest,
  computeTreeDigest,
  isCoverageFresh,
  writeCaptureStamp,
} from '../../../.agents/scripts/lib/coverage-capture.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const names = (gates) => gates.map((g) => g.name);

describe('buildDefaultGates — registration keys on the capture script (Stories #5717, #5737)', () => {
  const gatesWith = (gates) => ({ delivery: { quality: { gates } } });
  const OWN_CRAP = {
    enabled: true,
    coveragePath: 'coverage-py/coverage-final.json',
    captureScript: 'test:coverage:py',
  };

  it('registers on an own CRAP source when its captureScript is the only coverage script', () => {
    const gates = buildDefaultGates({
      config: gatesWith({ crap: OWN_CRAP }),
      packageScripts: { 'test:coverage:py': 'pytest --cov' },
    });
    assert.ok(names(gates).includes('coverage-capture'));
    assert.ok(!names(gates).includes('test'));
  });

  it('does not register on test:coverage when an own CRAP captureScript is absent', () => {
    const gates = buildDefaultGates({
      config: gatesWith({ crap: OWN_CRAP }),
      packageScripts: { 'test:coverage': 'c8 node --test' },
    });
    assert.ok(!names(gates).includes('coverage-capture'));
    assert.ok(names(gates).includes('test'));
  });

  it('a crap.captureScript without an own coveragePath refuses at resolution', () => {
    assert.throws(
      () =>
        buildDefaultGates({
          config: gatesWith({ crap: { captureScript: 'test:coverage:py' } }),
          packageScripts: { 'test:coverage:py': 'pytest --cov' },
        }),
      /crap\.captureScript.*crap\.coveragePath/,
    );
  });

  it('AC-5: registers on the coverage gate captureScript with the CRAP gate disabled', () => {
    const gates = buildDefaultGates({
      config: gatesWith({
        crap: { enabled: false },
        coverage: { captureScript: 'coverage:ci' },
      }),
      packageScripts: { 'coverage:ci': 'vitest --coverage' },
    });
    assert.ok(names(gates).includes('coverage-capture'));
    assert.ok(!names(gates).includes('test'));
  });
});

describe('buildDefaultGates — coverage-capture registration (Story #4473)', () => {
  it('CRAP on + test:coverage present → coverage-capture runs, no separate test gate', () => {
    const gates = buildDefaultGates({
      config: { delivery: { quality: { gates: { crap: { enabled: true } } } } },
      packageScripts: { 'test:coverage': 'c8 node --test' },
    });
    assert.ok(names(gates).includes('coverage-capture'));
    assert.ok(!names(gates).includes('test'));
  });

  it('CRAP on + test:coverage ABSENT → coverage-capture dropped, plain test gate restored', () => {
    const gates = buildDefaultGates({
      config: { delivery: { quality: { gates: { crap: { enabled: true } } } } },
      packageScripts: { test: 'node --test' },
    });
    assert.ok(
      !names(gates).includes('coverage-capture'),
      'coverage-capture must not be registered without test:coverage',
    );
    assert.ok(
      names(gates).includes('test'),
      'the plain test gate is the degraded test runner',
    );
    const testGate = gates.find((g) => g.name === 'test');
    assert.deepEqual([testGate.cmd, ...testGate.args], ['npm', 'test']);
  });

  it('CRAP and coverage off → plain test gate present, coverage-capture absent (regardless of script)', () => {
    const gates = buildDefaultGates({
      config: {
        delivery: {
          quality: {
            gates: { crap: { enabled: false }, coverage: { enabled: false } },
          },
        },
      },
      packageScripts: { 'test:coverage': 'c8 node --test' },
    });
    assert.ok(names(gates).includes('test'));
    assert.ok(!names(gates).includes('coverage-capture'));
  });

  it('no config (CRAP defaults on) + no coverage script → degraded test gate, no coverage-capture', () => {
    const gates = buildDefaultGates({ packageScripts: {} });
    assert.ok(names(gates).includes('test'));
    assert.ok(!names(gates).includes('coverage-capture'));
  });
});

describe('buildDefaultGates — the test gate never vanishes (Story #5278)', () => {
  const CRAP_ON = {
    delivery: {
      quality: {
        gates: {
          crap: {
            enabled: true,
            targetDirs: ['.agents/scripts', 'lib'],
            incrementalCoverage: { skipWhenUnchanged: true },
          },
        },
      },
    },
  };
  const SCRIPTS = { 'test:coverage': 'c8 node --test' };

  // The probe of origin/<base> is stubbed: '/repo' is not a real clone.
  const remoteResolves = (o) =>
    resolveCaptureBaseRef({ ...o, gitSpawnFn: () => ({ status: 0 }) });
  const build = (changed, config = CRAP_ON, seen = []) =>
    buildDefaultGates({
      config,
      packageScripts: SCRIPTS,
      cwd: '/repo',
      baseBranch: 'main',
      resolveBaseRefImpl: remoteResolves,
      getChangedFilesImpl: ({ ref }) => {
        seen.push(ref);
        if (changed === 'throw') throw new Error('bad ref');
        return changed;
      },
    });

  it('AC-6: the skip prediction, the capture and the CRAP preview join resolve the same origin/<baseBranch>', async () => {
    const predicted = [];
    build(['tests/a.test.js'], CRAP_ON, predicted);
    assert.deepEqual(predicted, ['origin/main']);

    const captured = [];
    await runCoverageCapture(
      ['node', 'coverage-capture.js', '--cwd', '/repo'],
      {
        resolveConfigImpl: () => ({
          ...CRAP_ON,
          project: { baseBranch: 'main' },
        }),
        resolveBaseRefImpl: remoteResolves,
        readPackageScriptsImpl: () => SCRIPTS,
        runCaptureImpl: () => {
          throw new Error('a tests-only diff must take the incremental skip');
        },
        getChangedFilesImpl: ({ ref }) => {
          captured.push(ref);
          return ['tests/a.test.js'];
        },
        logger: { info() {}, warn() {}, error() {} },
      },
    );
    assert.deepEqual(captured, ['origin/main']);

    const joined = [];
    resolveCrapPreviewIncremental({
      crap: { incrementalCoverage: { baselineJoin: true } },
      diffRef: null,
      baseBranch: 'main',
      cwd: '/repo',
      getChangedFilesImpl: ({ ref }) => {
        joined.push(ref);
        return [];
      },
    });
    assert.deepEqual(joined, ['origin/main']);
  });

  // AC-2 — the defect. A tests-only branch takes coverage-capture's own
  // incremental skip, and because CRAP mode had already dropped the plain
  // `test` gate the close then ran NO test gate and recorded a suite it never
  // executed as `passed`.
  it('AC-2: a tests-only diff registers a real `test` gate beside a skipped capture', () => {
    const gates = build(['tests/a.test.js', 'docs/x.md']);
    assert.ok(
      names(gates).includes('test'),
      'the suite must still run for a tests-only Story',
    );
    const capture = gates.find((g) => g.name === 'coverage-capture');
    assert.ok(capture, 'the capture gate is still reported, not omitted');
    assert.deepEqual(capture.skip, { reason: 'incremental-no-crap-changes' });
  });

  it('AC-2: a diff touching the CRAP scan scope keeps the pre-#5278 shape', () => {
    const gates = build(['.agents/scripts/lib/x.js']);
    assert.ok(!names(gates).includes('test'), 'no double full-suite spend');
    assert.equal(
      gates.find((g) => g.name === 'coverage-capture').skip,
      undefined,
    );
  });

  it('every uncertainty resolves to the pre-#5278 shape, never to a double spend', () => {
    for (const changed of ['throw', null]) {
      const gates = build(changed);
      assert.ok(
        !names(gates).includes('test'),
        `an unresolvable change set (${changed}) must not register both`,
      );
    }
    // Incremental mode off: coverage-capture always captures, so it is the
    // test runner exactly as before.
    const off = build([], {
      delivery: {
        quality: {
          gates: {
            crap: {
              enabled: true,
              incrementalCoverage: { skipWhenUnchanged: false },
            },
          },
        },
      },
    });
    assert.ok(!names(off).includes('test'));
  });

  it('reads no change set without a cwd', () => {
    let spawned = false;
    const gates = buildDefaultGates({
      config: CRAP_ON,
      packageScripts: SCRIPTS,
      getChangedFilesImpl: () => {
        spawned = true;
        return [];
      },
    });
    assert.equal(spawned, false);
    assert.ok(!names(gates).includes('test'));
  });
});

describe('buildDefaultGates — the pre-push quality preview runs behind the capture (Stories #5378, #5471)', () => {
  const CRAP_ON = {
    delivery: {
      quality: {
        gates: {
          crap: {
            enabled: true,
            targetDirs: ['.agents/scripts'],
            incrementalCoverage: { skipWhenUnchanged: true },
          },
        },
      },
    },
  };
  const SCRIPTS = { 'test:coverage': 'c8 node --test' };
  const CRAP = 'quality-preview-crap';
  const find = (gates, name) => gates.find((g) => g.name === name);
  const gatesFor = (overrides = {}) =>
    buildDefaultGates({
      config: CRAP_ON,
      packageScripts: SCRIPTS,
      baseBranch: 'main',
      presentBaselines: ['crap'],
      ...overrides,
    });

  it('#5471 AC-2: the CRAP preview comes after coverage-capture and before the coverage-consuming baselines gate', () => {
    const gates = gatesFor();
    const order = names(gates);
    const at = order.indexOf(CRAP);
    assert.ok(at > order.indexOf('coverage-capture'), order.join(','));
    assert.ok(at < order.indexOf('check-baselines-coverage'), order.join(','));
    const gate = find(gates, CRAP);
    assert.deepEqual(gate.args.slice(1, 3), ['--only', 'crap']);
    for (const retired of ['quality-preview', 'quality-preview-mi']) {
      assert.equal(find(gates, retired), undefined);
    }
  });

  it('scopes the preview to the base branch', () => {
    const gates = gatesFor({ baseBranch: 'develop' });
    assert.equal(find(gates, CRAP).args.at(-1), 'origin/develop');
  });

  it('the preview stays registered, unskipped, when the capture takes its incremental skip', () => {
    const gates = gatesFor({
      cwd: '/repo',
      getChangedFilesImpl: () => ['tests/a.test.js'],
    });
    assert.ok(find(gates, 'coverage-capture').skip);
    assert.equal(find(gates, CRAP).skip, undefined);
  });

  it('absent when coverage-capture is not registered', () => {
    const crapOff = buildDefaultGates({
      config: {
        delivery: {
          quality: {
            gates: { crap: { enabled: false }, coverage: { enabled: false } },
          },
        },
      },
      packageScripts: SCRIPTS,
    });
    const noScript = buildDefaultGates({
      config: CRAP_ON,
      packageScripts: { test: 'node --test' },
    });
    for (const gates of [crapOff, noScript]) {
      assert.ok(!names(gates).includes('coverage-capture'));
      assert.equal(find(gates, CRAP), undefined);
    }
  });
});

// The handoff's one credited run is the coverage capture on a capture-active
// project. A re-run pays off only if the capture finds its own stamp fresh and
// skips the suite. This drives the real capture CLI over a real git worktree,
// so the stamp digest is the one `computeContentDigest` computes for the tree —
// only the `test:coverage` spawn itself is a spy.
describe('the capture honours its own fresh stamp (Story #5477)', () => {
  const COVERAGE_PATH = 'coverage/coverage-final.json';
  const TARGET_DIRS = ['lib'];
  const SCRIPTS = { 'test:coverage': 'c8 node --test' };

  /** A git worktree with one tracked source under the CRAP target dirs. */
  const makeWorktree = () => {
    const cwd = makeTempDir('story-5477-');
    const git = (...args) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
    };
    git('init', '-q');
    mkdirSync(path.join(cwd, 'lib'));
    writeFileSync(path.join(cwd, 'lib', 'a.js'), 'export const a = 1;\n');
    git('add', 'lib/a.js');
    mkdirSync(path.join(cwd, 'coverage'));
    writeFileSync(path.join(cwd, COVERAGE_PATH), '{}\n');
    return cwd;
  };

  /** What the worker's credited `coverage-capture.js --cwd` run leaves. */
  const writeWorkerStamp = (cwd, extra = {}) => {
    const digest = computeContentDigest(cwd, TARGET_DIRS);
    assert.equal(typeof digest, 'string');
    const treeDigest = computeTreeDigest(cwd, COVERAGE_PATH);
    assert.equal(typeof treeDigest, 'string');
    assert.ok(
      writeCaptureStamp({
        cwd,
        coveragePath: COVERAGE_PATH,
        digest,
        treeDigest,
        ...extra,
      }),
    );
  };

  const captureOver = async (cwd, { incremental = false } = {}) => {
    const crap = {
      enabled: true,
      coveragePath: COVERAGE_PATH,
      targetDirs: TARGET_DIRS,
      incrementalCoverage: { skipWhenUnchanged: incremental },
    };
    const config = { delivery: { quality: { gates: { crap } } } };
    const spawned = [];
    const logs = [];
    const log = (m) => logs.push(m);
    const status = await runCoverageCapture(
      ['node', 'coverage-capture.js', '--cwd', cwd],
      {
        resolveConfigImpl: () => config,
        getQualityImpl: () => ({
          crap,
          coverage: {
            coveragePath: COVERAGE_PATH,
            captureScript: 'test:coverage',
          },
        }),
        readPackageScriptsImpl: () => SCRIPTS,
        getChangedFilesImpl: () => ['lib/a.js'],
        isCoverageFreshImpl: isCoverageFresh,
        computeContentDigestImpl: computeContentDigest,
        runCaptureImpl: async () => {
          spawned.push('npm run test:coverage');
          return 0;
        },
        logger: { info: log, warn: log, error: log },
      },
    );
    return { status, spawned, logs };
  };

  for (const incremental of [false, true]) {
    const mode = incremental ? 'incremental' : 'full';
    const stampScope = incremental ? { scope: 'incremental' } : {};

    it(`AC-3 (${mode}): a stamp matching the tree skips the capture without spawning test:coverage`, async () => {
      const cwd = makeWorktree();
      try {
        writeWorkerStamp(cwd, stampScope);
        const { status, spawned, logs } = await captureOver(cwd, {
          incremental,
        });
        assert.equal(status, 0);
        assert.deepEqual(spawned, [], 'the credited suite ran again');
        assert.ok(
          logs.some((l) => /is fresh.* — skipping capture/.test(l)),
          JSON.stringify(logs),
        );
        assert.ok(
          !logs.some((l) => /no credited capture stamp/.test(l)),
          'a credited capture must not announce an uncredited run',
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it(`AC-3 (${mode}): a stamp that no longer matches the tree still spawns test:coverage`, async () => {
      const cwd = makeWorktree();
      try {
        writeWorkerStamp(cwd, stampScope);
        // A commit after the credited run (or a base-sync merge under the
        // target dirs) moves the digest and spends the stamp.
        writeFileSync(path.join(cwd, 'lib', 'a.js'), 'export const a = 2;\n');
        const { status, spawned, logs } = await captureOver(cwd, {
          incremental,
        });
        assert.equal(status, 0);
        assert.deepEqual(spawned, ['npm run test:coverage']);
        assert.ok(
          logs.some((l) => /no credited capture stamp/.test(l)),
          JSON.stringify(logs),
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
});
