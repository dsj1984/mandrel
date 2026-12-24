import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getKindModule } from '../../.agents/scripts/lib/baselines/kernel.js';
import { applyTolerance } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';

// A tolerance must measure only the axes a kind reports as
// worsened: an improved axis never keeps a sub-tolerance drop.

function tolerate(kind, base, head, value, toleranceKind = 'absolute') {
  const mod = getKindModule(kind);
  const raw = mod.compare({ rows: [head] }, { rows: [base] }, {});
  return applyTolerance(
    {
      regressions: raw.regressions ?? [],
      improvements: raw.improvements ?? [],
      unchanged: raw.unchanged ?? [],
      additions: raw.additions ?? [],
    },
    { kind: toleranceKind, value },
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

describe('applyTolerance: percent of the base value', () => {
  const bundle = (rawKb, gzippedKb = 30) => ({
    bundle: 'main',
    rawKb,
    gzippedKb,
  });
  const fails = (kind, base, head, value) =>
    tolerate(kind, base, head, value, 'percent').regressions.length === 1;

  it('passes a bundle that grew 1.9% and fails one that grew 2.1%', () => {
    assert.equal(fails('bundle-size', bundle(500), bundle(509.5), 2), false);
    assert.equal(fails('bundle-size', bundle(500), bundle(510.5), 2), true);
  });

  it('measures each axis against its own base', () => {
    // gzipped grew 1 KB: nothing beside rawKb 500, but 3.3% of its own 30.
    assert.equal(fails('bundle-size', bundle(500), bundle(500, 31), 2), true);
  });

  it('fails a move of exactly the percentage, and any rise at 0 percent', () => {
    assert.equal(fails('bundle-size', bundle(100), bundle(102), 2), true);
    assert.equal(fails('bundle-size', bundle(100), bundle(100.01), 0), true);
  });

  it('fails any rise from a base value of 0', () => {
    const row = (duplicatedLines) => ({ path: 'src/a.js', duplicatedLines });
    assert.equal(fails('duplication', row(0), row(1), 50), true);
    assert.equal(fails('duplication', row(10), row(14), 50), false);
  });

  it('reads a drop on a higher-is-better kind against its base', () => {
    assert.equal(fails('coverage', cov(80, 80, 80), cov(77, 80, 80), 5), false);
    assert.equal(fails('coverage', cov(80, 80, 80), cov(75, 80, 80), 5), true);
  });
});

describe('applyTolerance: fails closed', () => {
  it('fails a drop of exactly the tolerance despite float rounding', () => {
    // 8.2 - 2.2 is 5.999999999999999 in floats.
    const drop = tolerate(
      'coverage',
      cov(8.2, 100, 100),
      cov(2.2, 100, 100),
      6,
    );
    assert.equal(drop.regressions.length, 1);
  });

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
