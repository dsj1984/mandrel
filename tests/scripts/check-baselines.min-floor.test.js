import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { runCheckBaselines } from '../../.agents/scripts/check-baselines.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { SCORING_SEMANTICS } from '../../.agents/scripts/lib/baselines/kinds/_crap-read.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function writeJson(p, value) {
  writeFileSync(p, JSON.stringify(value, null, 2));
}

function coverageEnvelope({ lines }) {
  return {
    $schema: 'coverage.schema.json',
    kernelVersion: currentKernelVersion('coverage'),
    // The reader derives `rollup['*'].lines` from the rows, so the single row's
    // value is the observed one under test.
    rows: [{ path: 'src/example.js', lines, branches: 100, functions: 100 }],
  };
}

function setupRepo({ floors } = {}) {
  const root = makeTempDir('check-baselines-floor-');
  mkdirSync(path.join(root, 'baselines'), { recursive: true });
  const gate = {
    enabled: true,
    baselinePath: 'baselines/coverage.json',
    tolerance: { kind: 'absolute', value: 0.5 },
  };
  // When `floors` is omitted, the consumer is opting into framework
  // defaults — the resolver injects the published coverage floors
  // so the gate enforces the 90% line floor with no consumer override.
  if (floors !== undefined) gate.floors = floors;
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
          coverage: gate,
        },
      },
    },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  return root;
}

describe('check-baselines — default floor (Story #2193 AC-5)', () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('fails closed when rollup["*"].lines drops below the default 90 floor', async () => {
    root = setupRepo({ floors: {} }); // empty → resolver injects defaults
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ lines: 65 }),
    );
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'coverage'],
      cwd: root,
    });
    assert.equal(res.exitCode, 1, 'EXIT_FLOOR (1) on lines < default floor');
    assert.equal(res.report.totalBreaches, 1);
    const gate = res.report.gates[0];
    assert.equal(gate.kind, 'coverage');
    const breach = gate.breaches[0];
    assert.equal(breach.axis, 'lines', 'breach names the `lines` axis');
    assert.equal(breach.value, 65, 'breach carries the observed value');
    assert.equal(breach.floor, 90, 'breach carries the configured floor');
    assert.equal(breach.direction, 'gte');
    assert.equal(breach.component, '*');
  });

  it('passes when rollup["*"].lines clears the default 90 floor', async () => {
    root = setupRepo({ floors: {} });
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ lines: 95 }),
    );
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'coverage'],
      cwd: root,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.totalBreaches, 0);
  });

  it('text output names the breached axis and observed value', async () => {
    root = setupRepo({ floors: {} });
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ lines: 65 }),
    );
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'coverage', '--format', 'text'],
      cwd: root,
    });
    assert.equal(res.exitCode, 1);
    assert.match(
      res.output,
      /\*\.lines: 65 < floor 90/,
      'text output line names the `*` component, `lines` axis, observed 65 and floor 90',
    );
  });

  it('honours an explicit consumer-supplied floor', async () => {
    root = setupRepo({ floors: { '*': { lines: 98 } } });
    writeJson(
      path.join(root, 'baselines', 'coverage.json'),
      coverageEnvelope({ lines: 95 }),
    );
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'coverage'],
      cwd: root,
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.report.gates[0].breaches[0].floor, 98);
    assert.equal(res.report.gates[0].breaches[0].value, 95);
  });
});

// Floor-path defence against an ignoreGlobs-poisoned
// baseline. Even if a baseline (from stale tooling, a hand-edit, or a future
// generation bug) records an `ignoreGlobs`-matched file in its rows, which
// drags the rows-derived `rollup["*"].max` past the ceiling, the floor check
// must recompute the `*` aggregate over non-ignored rows and NOT trip.

function setupRepoWithIgnoreGlobs({ floors, ignoreGlobs } = {}) {
  const root = makeTempDir('check-baselines-crap-ignore-');
  mkdirSync(path.join(root, 'baselines'), { recursive: true });
  const gate = {
    enabled: true,
    baselinePath: 'baselines/crap.json',
    tolerance: { kind: 'absolute', value: 0.5 },
  };
  if (floors !== undefined) gate.floors = floors;
  if (ignoreGlobs !== undefined) gate.ignoreGlobs = ignoreGlobs;
  const agentrc = {
    project: {
      baseBranch: 'main',
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      docsContextFiles: [],
      commands: { test: 'echo', typecheck: 'echo' },
    },
    github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
    delivery: { quality: { gates: { crap: gate } } },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  return root;
}

// A poisoned envelope: an ignored file leaked into rows with an over-ceiling
// CRAP, dragging the derived rollup max to that value; a second, healthy file
// sits at 5. With the ignored row excluded, the effective max is 5 and the gate
// passes.
function poisonedEnvelope() {
  return {
    $schema: 'crap.schema.json',
    kernelVersion: currentKernelVersion('crap'),
    scoringSemantics: SCORING_SEMANTICS,
    rows: [
      {
        path: '.agents/scripts/lib/config-settings-schema.js',
        method: 'huge',
        crap: 48.79,
      },
      { path: '.agents/scripts/lib/healthy.js', method: 'small', crap: 5 },
    ],
  };
}

describe('check-baselines — crap floor ignores ignoreGlobs-matched rows (Epic #4326)', () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('passes: a poisoned baseline clears the floor once the ignored row is excluded', async () => {
    root = setupRepoWithIgnoreGlobs({
      floors: { '*': { max: 30 } },
      ignoreGlobs: ['.agents/scripts/lib/config-settings-schema*.js'],
    });
    writeJson(path.join(root, 'baselines', 'crap.json'), poisonedEnvelope());
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'crap'],
      cwd: root,
    });
    assert.equal(
      res.exitCode,
      0,
      'ignored row excluded → effective max 5 clears the 30 ceiling',
    );
    assert.equal(res.report.totalBreaches, 0);
  });

  it('control: the same poisoned baseline trips the floor when no ignoreGlobs is configured', async () => {
    root = setupRepoWithIgnoreGlobs({ floors: { '*': { max: 30 } } });
    writeJson(path.join(root, 'baselines', 'crap.json'), poisonedEnvelope());
    const res = await runCheckBaselines({
      argv: ['--no-friction', '--gate', 'crap'],
      cwd: root,
    });
    assert.equal(
      res.exitCode,
      1,
      'no ignoreGlobs → derived poisoned max trips',
    );
    assert.equal(res.report.gates[0].breaches[0].value, 48.79);
  });
});
