import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  applyFloors,
  assertFloorAxesExist,
  compareToFloor,
  formatReport,
  parseArgs,
  runCheckBaselines,
  selectEnabledGates,
} from '../../.agents/scripts/check-baselines.js';
import {
  __resetForTests,
  __setSpawnRunner,
} from '../../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { SCORING_SEMANTICS } from '../../.agents/scripts/lib/baselines/kinds/_crap-read.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { answerBaseLookup } from '../fixtures/base-lookup-stub.js';

function writeJson(p, value) {
  writeFileSync(p, JSON.stringify(value, null, 2));
}

// The floor check reads the rollup derived from `rows`; the default single
// row clears the 90/85/90 floors.
const HEALTHY_ROW = {
  path: 'src/a.js',
  lines: 95,
  branches: 92,
  functions: 95,
};

function coverageEnvelope({ rows } = {}) {
  return {
    $schema: 'coverage.schema.json',
    kernelVersion: currentKernelVersion('coverage'),
    rows: rows ?? [HEALTHY_ROW],
  };
}

function setupTmpRepo({ coverageRows } = {}) {
  const root = makeTempDir('check-baselines-pipeline-');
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
          },
        },
      },
    },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  writeJson(
    path.join(root, 'baselines', 'coverage.json'),
    coverageEnvelope({ rows: coverageRows }),
  );
  return root;
}

describe('check-baselines-pipeline — byte-identical surface (Story #2466)', () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('clean PASS fixture: exit code 0, single gate, no breaches', async () => {
    root = setupTmpRepo();
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.gates.length, 1);
    assert.equal(res.report.gates[0].kind, 'coverage');
    assert.equal(res.report.gates[0].breachCount, 0);
    assert.equal(res.report.totalBreaches, 0);
    assert.equal(res.report.schemaErrors.length, 0);
    assert.equal(res.frictionEvents.length, 0);
  });

  it('FAIL (floor breach) fixture: exit code 1, breach surfaced with full tuple', async () => {
    root = setupTmpRepo({
      coverageRows: [
        { path: 'src/a.js', lines: 80, branches: 75, functions: 80 },
      ],
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.report.totalBreaches, 3);
    const gate = res.report.gates[0];
    assert.equal(gate.breachCount, 3);
    const axes = gate.breaches.map((b) => b.axis).sort();
    assert.deepEqual(axes, ['branches', 'functions', 'lines']);
    for (const b of gate.breaches) {
      assert.equal(b.direction, 'gte');
      assert.equal(b.component, '*');
      assert.equal(typeof b.value, 'number');
      assert.equal(typeof b.floor, 'number');
      assert.ok(b.value < b.floor, 'breach must have value < floor');
    }
  });

  it('--help fixture: exit 0, canned text, knownKinds advertised', async () => {
    root = setupTmpRepo();
    const res = await runCheckBaselines({ argv: ['--help'], cwd: root });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.help, true);
    assert.ok(Array.isArray(res.report.knownKinds));
    assert.ok(res.report.knownKinds.includes('coverage'));
    assert.ok(res.report.knownKinds.includes('duplication'));
    assert.equal(res.report.knownKinds.includes('lint'), false);
    assert.match(res.output, /Usage: check-baselines\.js/);
    assert.match(res.output, /Exit codes:/);
  });

  it('JSON output is the formatted report by default', async () => {
    root = setupTmpRepo();
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
    });
    // Default format is `json`; the output must round-trip back into the
    // structured report verbatim (byte-identical contract for CI parsers).
    const reparsed = JSON.parse(res.output);
    assert.equal(reparsed.schemaVersion, '1');
    assert.equal(reparsed.gates.length, 1);
    assert.equal(reparsed.totalBreaches, 0);
  });

  it('text format emits the legacy header + per-gate lines', async () => {
    root = setupTmpRepo();
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--format', 'text'],
      cwd: root,
    });
    const lines = res.output.split('\n');
    assert.match(lines[0], /^\[check-baselines\] 1 gate\(s\) — /);
    assert.match(lines[0], /breaches=0, regressions=0/);
    assert.ok(
      lines.some((l) => l.startsWith('  - coverage: PASS')),
      'text output must list per-gate status lines',
    );
  });
});

describe('check-baselines-pipeline — public exports (Story #2466)', () => {
  it('re-exports the named surface the legacy module published', () => {
    // Pin: removing any of these breaks downstream tests + scripts.
    assert.equal(typeof runCheckBaselines, 'function');
    assert.equal(typeof parseArgs, 'function');
    assert.equal(typeof selectEnabledGates, 'function');
    assert.equal(typeof formatReport, 'function');
    assert.equal(typeof applyFloors, 'function');
    assert.equal(typeof compareToFloor, 'function');
    assert.equal(typeof assertFloorAxesExist, 'function');
  });

  it('parseArgs round-trips every supported flag', () => {
    const parsed = parseArgs([
      '--config',
      '/tmp/x.json',
      '--gate',
      'coverage,crap',
      '--format',
      'text',
      '--no-friction',
      '--story',
      '42',
      '--epic',
      '99',
    ]);
    assert.equal(parsed.configPath, '/tmp/x.json');
    assert.deepEqual(parsed.gates, ['coverage', 'crap']);
    assert.equal(parsed.format, 'text');
    assert.equal(parsed.friction, false);
    assert.equal(parsed.storyId, 42);
    assert.equal(parsed.epicId, 99);
  });

  it('parseArgs rejects unknown flags with a descriptive message', () => {
    assert.throws(() => parseArgs(['--bogus']), /unknown flag "--bogus"/);
  });
});

// Every gate below is declared with no `tolerance` key at all.
describe('check-baselines-pipeline — a gate with no tolerance', () => {
  let root;
  afterEach(() => {
    __resetForTests();
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  async function judge(kind, floor, baseRow, headRow) {
    root = makeTempDir('check-baselines-default-tolerance-');
    mkdirSync(path.join(root, 'baselines'), { recursive: true });
    const envelope = (row) => ({
      $schema: `${kind}.schema.json`,
      kernelVersion: currentKernelVersion(kind),
      ...(kind === 'crap' ? { scoringSemantics: SCORING_SEMANTICS } : {}),
      rows: [row],
    });
    writeJson(path.join(root, '.agentrc.json'), {
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
      delivery: {
        quality: {
          gates: { [kind]: { enabled: true, floors: { '*': floor } } },
        },
      },
    });
    writeJson(path.join(root, 'baselines', `${kind}.json`), envelope(headRow));
    __setSpawnRunner({
      spawn: (_cmd, args) =>
        answerBaseLookup(args) ??
        (args[0] === 'show'
          ? { status: 0, stdout: JSON.stringify(envelope(baseRow)), stderr: '' }
          : { status: 0, stdout: '', stderr: '' }),
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--format', 'text'],
      cwd: root,
      env: {},
    });
    assert.equal(
      /: FAIL \(/.test(res.output),
      res.exitCode !== 0,
      `a FAIL line and the exit code disagree:\n${res.output}`,
    );
    return res.exitCode;
  }

  const at = (file, row) => ({ path: file, ...row });
  const cov = (pct) =>
    at('src/a.js', { lines: pct, branches: pct, functions: pct });
  const dup = (duplicatedLines) =>
    at('src/a.js', { duplicatedLines, totalLines: 1000, percentage: 1 });
  const bundle = (kb) => ({ bundle: 'main', rawKb: kb, gzippedKb: 1 });

  for (const [name, kind, floor, base, head, exitCode] of [
    ['coverage 0', 'coverage', { lines: 1 }, cov(90), cov(89.99), 4],
    [
      'crap 0.05',
      'crap',
      { max: 30 },
      at('src/a.js', { method: 'f', crap: 5 }),
      at('src/a.js', { method: 'f', crap: 5.04 }),
      0,
    ],
    [
      'crap past 0.05',
      'crap',
      { max: 30 },
      at('src/a.js', { method: 'f', crap: 5 }),
      at('src/a.js', { method: 'f', crap: 5.06 }),
      4,
    ],
    ['duplication 1', 'duplication', { percentage: 50 }, dup(5), dup(6), 4],
    ['bundle-size 0 percent', 'bundle-size', {}, bundle(100), bundle(101), 4],
    ['an unchanged bundle', 'bundle-size', {}, bundle(100), bundle(100), 0],
  ]) {
    it(`is judged by its published default: ${name}`, async () => {
      assert.equal(await judge(kind, floor, base, head), exitCode);
    });
  }
});
