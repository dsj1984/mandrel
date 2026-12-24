// Locks the 0/1/2/3/4 exit-code contract end-to-end with one fixture per
// code plus a mixed-failure fixture asserting precedence.
//
//   0 EXIT_PASS        — every gate passes (clean fixture).
//   1 EXIT_FLOOR       — at least one floor breach.
//   2 EXIT_SCHEMA      — at least one schema validation error.
//   3 EXIT_CONFIG      — config resolution failure (malformed agentrc).
//   4 EXIT_REGRESSION  — at least one head-vs-base regression.
//
// Mixed-failure (floor + regression) MUST exit 4 per the precedence rule
// in `lib/baselines/exit-codes.js#aggregate` (numeric maximum).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runCheckBaselines } from '../.agents/scripts/check-baselines.js';
import {
  __resetForTests,
  __setSpawnRunner,
} from '../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../.agents/scripts/lib/baselines/kernel.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import { answerBaseLookup } from './fixtures/base-lookup-stub.js';

function writeJson(p, value) {
  writeFileSync(p, JSON.stringify(value, null, 2));
}

function covRow(p, v) {
  return { path: p, lines: v, branches: v, functions: v };
}

// The floor check reads the rollup derived from the rows, so a floor-clean
// default needs rows whose mean clears the 90/85/90 floors.
const HEALTHY_ROWS = [
  { path: 'src/ok.js', lines: 95, branches: 92, functions: 95 },
];

function coverageEnvelope({ rows } = {}) {
  return {
    $schema: 'coverage.schema.json',
    kernelVersion: currentKernelVersion('coverage'),
    rows: rows ?? HEALTHY_ROWS,
  };
}

function setupTmpRepo(coverageGate = {}) {
  const root = makeTempDir('check-baselines-exitcodes-');
  mkdirSync(path.join(root, 'baselines'), { recursive: true });
  const agentrc = {
    project: {
      baseBranch: 'main',
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      docsContextFiles: [],
      commands: { test: 'echo', typecheck: 'echo' },
    },
    github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
    delivery: {
      quality: {
        gates: {
          coverage: {
            enabled: true,
            baselinePath: 'baselines/coverage.json',
            tolerance: { kind: 'absolute', value: 0 },
            floors: { '*': { lines: 90, branches: 85, functions: 90 } },
            ...coverageGate,
          },
        },
      },
    },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  return root;
}

describe('check-baselines — exit-code contract (Task #1975)', () => {
  let root;

  beforeEach(() => {
    __resetForTests();
  });

  afterEach(() => {
    __resetForTests();
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('PASS fixture exits 0', async () => {
    root = setupTmpRepo();
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope(),
    );
    __setSpawnRunner({
      spawn: () => ({ status: 128, stdout: '', stderr: 'no base' }),
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 0);
  });

  it('FLOOR fixture exits 1', async () => {
    root = setupTmpRepo();
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      // Derived rollup 50/50/50 sits below every floor.
      coverageEnvelope({ rows: [covRow('src/a.js', 50)] }),
    );
    __setSpawnRunner({
      spawn: () => ({ status: 128, stdout: '', stderr: 'no base' }),
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 1);
  });

  it('SCHEMA fixture exits 2', async () => {
    root = setupTmpRepo();
    writeJson(path.join(root, 'baselines', 'coverage.json'), {
      $schema: 'coverage.schema.json',
      rows: 'not-an-array',
    });
    __setSpawnRunner({
      spawn: () => ({ status: 128, stdout: '', stderr: 'no base' }),
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 2);
  });

  it('CONFIG fixture rejects (CLI shell maps to exit 3)', async () => {
    const tmp = makeTempDir('check-baselines-badconfig-');
    try {
      writeFileSync(path.join(tmp, '.agentrc.json'), '{ not: valid');
      await assert.rejects(() =>
        runCheckBaselines({ argv: ['--no-friction'], cwd: tmp }),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('REGRESSION fixture exits 4', async () => {
    root = setupTmpRepo();
    // Head: src/a.js regressed vs base, but four healthy rows hold the
    // derived rollup at 92/92/92 — clear of the floors.
    const healthy = ['b', 'c', 'd', 'e'].map((n) => covRow(`src/${n}.js`, 100));
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ rows: [covRow('src/a.js', 60), ...healthy] }),
    );
    const baseCoverage = JSON.stringify(
      coverageEnvelope({ rows: [covRow('src/a.js', 95), ...healthy] }),
    );
    __setSpawnRunner({
      spawn: (_cmd, args) => {
        const lookup = answerBaseLookup(args);
        if (lookup) return lookup;
        const spec = args?.[1] ?? '';
        if (spec.endsWith(':baselines/coverage.json')) {
          return { status: 0, stdout: baseCoverage, stderr: '' };
        }
        return { status: 128, stdout: '', stderr: 'no base' };
      },
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 4);
    assert.equal(res.report.totalBreaches, 0, 'derived rollup clears floors');
    assert.ok(res.report.totalRegressions >= 1);
  });

  it('mixed FLOOR + REGRESSION fixture exits 4 (precedence)', async () => {
    root = setupTmpRepo();
    // Head: regressing row whose derived rollup (60) also breaches floors.
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ rows: [covRow('src/a.js', 60)] }),
    );
    const baseCoverage = JSON.stringify(
      coverageEnvelope({ rows: [covRow('src/a.js', 95)] }),
    );
    __setSpawnRunner({
      spawn: (_cmd, args) => {
        const lookup = answerBaseLookup(args);
        if (lookup) return lookup;
        const spec = args?.[1] ?? '';
        if (spec.endsWith(':baselines/coverage.json')) {
          return { status: 0, stdout: baseCoverage, stderr: '' };
        }
        return { status: 128, stdout: '', stderr: 'no base' };
      },
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    // EXIT_REGRESSION (4) > EXIT_FLOOR (1) — aggregate(...) takes the max.
    assert.equal(res.exitCode, 4);
    assert.ok(res.report.totalBreaches > 0, 'floor breach also recorded');
    assert.ok(res.report.totalRegressions > 0, 'regression also recorded');
  });

  it('AC-2: a new 0/0/0 row among 200 covered rows exits 4', async () => {
    root = setupTmpRepo();
    const covered = Array.from({ length: 200 }, (_, i) =>
      covRow(`src/f${i}.js`, 100),
    );
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ rows: [...covered, covRow('src/new.js', 0)] }),
    );
    const baseCoverage = JSON.stringify(coverageEnvelope({ rows: covered }));
    __setSpawnRunner({
      spawn: (_cmd, args) =>
        answerBaseLookup(args) ??
        (String(args?.[1] ?? '').endsWith(':baselines/coverage.json')
          ? { status: 0, stdout: baseCoverage, stderr: '' }
          : { status: 128, stdout: '', stderr: 'no base' }),
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--format', 'text'],
      cwd: root,
    });
    assert.equal(res.report.totalBreaches, 0, 'the mean still clears floors');
    assert.equal(res.exitCode, 4);
    assert.match(res.output, /src\/new\.js \(new, under the minimum\)/);
  });

  it('holds a new file to its minimum exactly, whatever the tolerance', async () => {
    root = setupTmpRepo({
      tolerance: { kind: 'absolute', value: 6 },
      newFileMinimum: { '*': { lines: 90, branches: 80, functions: 90 } },
    });
    const covered = Array.from({ length: 50 }, (_, i) =>
      covRow(`src/f${i}.js`, 100),
    );
    const baseCoverage = JSON.stringify(coverageEnvelope({ rows: covered }));
    __setSpawnRunner({
      spawn: (_cmd, args) =>
        answerBaseLookup(args) ??
        (String(args?.[1] ?? '').endsWith(':baselines/coverage.json')
          ? { status: 0, stdout: baseCoverage, stderr: '' }
          : { status: 128, stdout: '', stderr: 'no base' }),
    });
    const judge = async (lines) => {
      const added = { path: 'src/new.js', lines, branches: 80, functions: 90 };
      writeJson(
        path.join(root, 'baselines', 'coverage.json'),
        coverageEnvelope({ rows: [...covered, added] }),
      );
      const res = await runCheckBaselines({
        argv: ['--no-friction', '--gate', 'coverage'],
        cwd: root,
        env: {},
      });
      return res.exitCode;
    };
    assert.equal(await judge(90), 0);
    assert.equal(await judge(89.99), 4);
    assert.equal(await judge(85), 4);
  });

  it('AC-3: a git-mv rename whose row drops to 0/0/0 exits 4 under the new path', async () => {
    root = setupTmpRepo();
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        { cwd: root, stdio: 'pipe' },
      );
    const healthy = Array.from({ length: 19 }, (_, i) =>
      covRow(`src/f${i}.js`, 100),
    );
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'old.js'), 'export const x = 1;\n');
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ rows: [covRow('src/old.js', 100), ...healthy] }),
    );
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feature');
    git('mv', 'src/old.js', 'src/new.js');
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ rows: [covRow('src/new.js', 0), ...healthy] }),
    );
    git('commit', '-q', '-am', 'rename');
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'coverage', '--format', 'text'],
      cwd: root,
      env: {},
    });
    assert.equal(res.exitCode, 4);
    assert.equal(res.report.totalBreaches, 0, 'the mean still clears floors');
    const gate = res.report.gates.find((g) => g.kind === 'coverage');
    assert.equal(gate.regressions.length, 1);
    assert.equal(gate.regressions[0].key, 'src/new.js');
    assert.equal(gate.regressions[0].renamedFrom, 'src/old.js');
    assert.match(res.output, /src\/new\.js \(renamed from src\/old\.js\)/);
  });
});
