import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  assertFloorAxesExist,
  runCheckBaselines,
} from '../../.agents/scripts/check-baselines.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function writeJson(p, value) {
  writeFileSync(p, JSON.stringify(value, null, 2));
}

function coverageEnvelope() {
  return {
    $schema: 'coverage.schema.json',
    kernelVersion: currentKernelVersion('coverage'),
    rows: [{ path: 'src/example.js', lines: 85, branches: 85, functions: 85 }],
  };
}

function setupRepoWithBadFloor() {
  const root = makeTempDir('check-baselines-unknown-');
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
            tolerance: { kind: 'absolute', value: 0.5 },
            // The typo: a rollup that exposes `lines`, not `line`.
            floors: { '*': { line: 70 } },
          },
        },
      },
    },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  writeJson(path.join(root, 'baselines', 'coverage.json'), coverageEnvelope());
  return root;
}

describe('check-baselines — unknown floor axis (Story #2193 AC-6)', () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('throws an actionable error when a configured floor axis is missing from the rollup', async () => {
    root = setupRepoWithBadFloor();
    await assert.rejects(
      () =>
        runCheckBaselines({
          argv: ['--no-friction', '--gate', 'coverage'],
          cwd: root,
        }),
      (err) => {
        assert.equal(err.code, 'EXIT_CONFIG');
        assert.equal(err.exitCode, 3, 'exit code is EXIT_CONFIG (3)');
        assert.equal(err.kind, 'coverage');
        assert.equal(err.axis, 'line');
        assert.equal(err.component, '*');
        assert.deepEqual(
          err.availableKeys,
          ['branches', 'functions', 'lines'],
          'availableKeys lists the rollup axes the operator can choose from',
        );
        return true;
      },
    );
  });

  it('error message names the missing axis, the component, and the available keys', async () => {
    root = setupRepoWithBadFloor();
    let captured;
    try {
      await runCheckBaselines({
        argv: ['--no-friction', '--gate', 'coverage'],
        cwd: root,
      });
    } catch (err) {
      captured = err;
    }
    assert.ok(captured, 'runCheckBaselines threw');
    assert.match(
      captured.message,
      /configured floor 'line' not found/,
      'message names the offending floor axis',
    );
    assert.match(
      captured.message,
      /rollup\['\*'\]/,
      'message identifies the rollup component',
    );
    assert.match(
      captured.message,
      /'lines'/,
      "message lists at least 'lines' among available rollup keys",
    );
    assert.match(
      captured.message,
      /'branches'/,
      "message lists 'branches' among available rollup keys",
    );
    assert.match(
      captured.message,
      /'functions'/,
      "message lists 'functions' among available rollup keys",
    );
    assert.match(
      captured.message,
      /did you mean 'lines'\?/,
      'message offers the closest match as a hint',
    );
  });
});

describe('check-baselines — assertFloorAxesExist (pure helper)', () => {
  it('returns silently when every floor axis is present in the aggregate', () => {
    assert.doesNotThrow(() =>
      assertFloorAxesExist(
        'coverage',
        '*',
        { lines: 85, branches: 90, functions: 95 },
        { lines: 70 },
      ),
    );
  });

  it('throws an EXIT_CONFIG error tagged with kind/component/axis/availableKeys', () => {
    assert.throws(
      () =>
        assertFloorAxesExist(
          'coverage',
          '*',
          { lines: 85, branches: 90, functions: 95 },
          { line: 70 },
        ),
      (err) => {
        assert.equal(err.code, 'EXIT_CONFIG');
        assert.equal(err.exitCode, 3);
        assert.equal(err.kind, 'coverage');
        assert.equal(err.component, '*');
        assert.equal(err.axis, 'line');
        assert.deepEqual(err.availableKeys, ['branches', 'functions', 'lines']);
        return true;
      },
    );
  });

  it('skips non-numeric floor entries (they are inert in the comparator too)', () => {
    assert.doesNotThrow(() =>
      assertFloorAxesExist(
        'coverage',
        '*',
        { lines: 85 },
        { stranger: 'not-a-number', lines: 70 },
      ),
    );
  });

  it('is a no-op when the aggregate or floor is missing', () => {
    assert.doesNotThrow(() =>
      assertFloorAxesExist('coverage', '*', null, { lines: 70 }),
    );
    assert.doesNotThrow(() =>
      assertFloorAxesExist('coverage', '*', { lines: 85 }, null),
    );
  });
});
