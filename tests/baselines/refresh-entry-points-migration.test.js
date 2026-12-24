import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertEnvelope } from '../../.agents/scripts/lib/baselines/envelope.js';
import { writeBaseline } from '../../.agents/scripts/lib/coverage-baseline.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

describe('coverage-baseline.writeBaseline — envelope migration', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-cov-baseline-');
    mkdirSync(path.join(workDir, 'baselines'), { recursive: true });
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('writes an envelope-shape baseline that passes assertEnvelope', () => {
    const baseline = {
      'src/a.js': {
        lines: 90,
        branches: 80,
        functions: 100,
        denominators: { lines: 10, branches: 5, functions: 2 },
      },
      'src/b.js': { lines: 50, branches: 50, functions: 50 },
    };
    writeBaseline(workDir, baseline);
    const parsed = JSON.parse(
      readFileSync(path.join(workDir, 'baselines', 'coverage.json'), 'utf8'),
    );
    assert.equal(
      parsed.$schema,
      '.agents/schemas/baselines/coverage.schema.json',
    );
    assert.equal(typeof parsed.kernelVersion, 'string');
    assert.equal(Object.hasOwn(parsed, 'generatedAt'), false);
    assert.equal(Object.hasOwn(parsed, 'rollup'), false);
    assert.doesNotThrow(() => assertEnvelope(parsed));
  });

  it('strips the runtime-only denominators field from rows', () => {
    const baseline = {
      'src/a.js': {
        lines: 90,
        branches: 80,
        functions: 100,
        denominators: { lines: 10, branches: 5, functions: 2 },
      },
    };
    writeBaseline(workDir, baseline);
    const parsed = JSON.parse(
      readFileSync(path.join(workDir, 'baselines', 'coverage.json'), 'utf8'),
    );
    for (const row of parsed.rows) {
      assert.equal('denominators' in row, false);
    }
  });

  it('sorts rows alphabetically by path', () => {
    const baseline = {
      'src/z.js': { lines: 90, branches: 80, functions: 100 },
      'src/a.js': { lines: 50, branches: 50, functions: 50 },
    };
    writeBaseline(workDir, baseline);
    const parsed = JSON.parse(
      readFileSync(path.join(workDir, 'baselines', 'coverage.json'), 'utf8'),
    );
    assert.deepEqual(
      parsed.rows.map((r) => r.path),
      ['src/a.js', 'src/z.js'],
    );
  });

  it('canonicalises worktree-prefixed paths', () => {
    const baseline = {
      '.worktrees/story-1/src/a.js': {
        lines: 90,
        branches: 80,
        functions: 100,
      },
    };
    writeBaseline(workDir, baseline);
    const parsed = JSON.parse(
      readFileSync(path.join(workDir, 'baselines', 'coverage.json'), 'utf8'),
    );
    assert.equal(parsed.rows[0].path, 'src/a.js');
  });
});
