import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getKindModule } from '../../.agents/scripts/lib/baselines/kernel.js';
import { applyTolerance } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';

// The absolute tolerance must measure only the axes a kind reports as
// worsened: an improved axis never keeps a sub-tolerance drop.

function tolerate(kind, base, head, value) {
  const mod = getKindModule(kind);
  const raw = mod.compare({ rows: [head] }, { rows: [base] }, {});
  return applyTolerance(
    {
      regressions: raw.regressions ?? [],
      improvements: raw.improvements ?? [],
      unchanged: raw.unchanged ?? [],
      additions: raw.additions ?? [],
    },
    { kind: 'absolute', value },
    mod,
  );
}

const cov = (lines, branches, functions) => ({
  path: 'src/x.ts',
  lines,
  branches,
  functions,
});

describe('applyTolerance: coverage, absolute 6', () => {
  const cases = [
    [
      'A: small drops, branches +8.99',
      cov(99.31, 79.75, 98.04),
      cov(98.16, 88.74, 96.67),
      0,
    ],
    [
      'B: functions -5, branches +25',
      cov(86.67, 75, 80),
      cov(90.91, 100, 75),
      0,
    ],
    [
      'C: same drops as A, no gain',
      cov(99.31, 79.75, 98.04),
      cov(98.16, 79.75, 96.67),
      0,
    ],
    ['D: lines -6.5', cov(99.31, 79.75, 98.04), cov(92.81, 79.75, 98.04), 1],
    [
      'E: lines -6.5 while branches +10',
      cov(99.31, 79.75, 98.04),
      cov(92.81, 89.75, 98.04),
      1,
    ],
  ];
  for (const [name, base, head, expected] of cases) {
    it(name, () => {
      const out = tolerate('coverage', base, head, 6);
      assert.equal(out.regressions.length, expected);
      assert.equal(out.unchanged.length, 1 - expected);
    });
  }
});

describe('applyTolerance: lower-is-better kinds', () => {
  it('duplication: an increase is the worsening tolerance measures', () => {
    const row = (duplicatedLines) => ({ path: 'src/a.js', duplicatedLines });
    assert.equal(
      tolerate('duplication', row(2), row(4), 3).regressions.length,
      0,
    );
    assert.equal(
      tolerate('duplication', row(2), row(5), 3).regressions.length,
      1,
    );
  });

  it('crap: only the crap axis counts, not incidental numeric fields', () => {
    const row = (crap, startLine) => ({
      path: 'src/a.js',
      method: 'run',
      crap,
      startLine,
    });
    // startLine moved by 40, crap rose by 1: under tolerance.
    assert.equal(
      tolerate('crap', row(10, 5), row(11, 45), 5).regressions.length,
      0,
    );
    assert.equal(
      tolerate('crap', row(10, 5), row(16, 5), 5).regressions.length,
      1,
    );
  });

  it('bundle-size: a shrink on one axis never keeps a small growth on the other', () => {
    const row = (rawKb, gzippedKb) => ({ bundle: 'main', rawKb, gzippedKb });
    assert.equal(
      tolerate('bundle-size', row(100, 30), row(80, 31), 5).regressions.length,
      0,
    );
    assert.equal(
      tolerate('bundle-size', row(100, 30), row(80, 36), 5).regressions.length,
      1,
    );
  });
});

describe('applyTolerance: fails closed', () => {
  const reg = { key: 'main', head: { bundle: 'main', rawKb: 1 }, base: null };
  const output = () => ({
    regressions: [reg],
    improvements: [],
    unchanged: [],
    additions: [],
  });

  it('keeps a regression the kind reports no worsened magnitude for', () => {
    const out = applyTolerance(
      output(),
      { kind: 'absolute', value: 5 },
      getKindModule('bundle-size'),
    );
    assert.deepEqual(out.regressions, [reg]);
  });

  it('keeps every regression when no kind module is supplied', () => {
    const out = applyTolerance(output(), { kind: 'absolute', value: 5 });
    assert.deepEqual(out.regressions, [reg]);
  });
});
