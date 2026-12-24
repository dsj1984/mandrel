import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { write } from '../../.agents/scripts/lib/baselines/writer.js';

const PRIOR_ROWS = [
  { path: 'src/a.js', score: 72, killed: 1, survived: 0 },
  { path: 'src/b.js', score: 88, killed: 1, survived: 0 },
  { path: 'src/c.js', score: 65.5, killed: 1, survived: 0 },
];

function perturbScore(rows, deltas) {
  return rows.map((r, i) => ({
    ...r,
    score: r.score + deltas[i],
  }));
}

describe('writer.write — epsilon parameter (Story #1964)', () => {
  it('AC: omitting epsilon preserves current behaviour (regression-fail-safe)', () => {
    const regen = perturbScore(PRIOR_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'mutation',
      rows: regen,
    });
    assert.equal(env.rows.length, 3);
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 72.3);
    assert.equal(byPath['src/b.js'], 87.7);
    assert.equal(byPath['src/c.js'], 65.8);
  });

  it('AC: ±0.3 perturbation with epsilon=0.5 produces zero-row diff vs prior', () => {
    const regen = perturbScore(PRIOR_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_ROWS,
      epsilon: 0.5,
    });
    const sortedPrior = [...PRIOR_ROWS].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    assert.deepEqual(env.rows, sortedPrior);
  });

  it('over-epsilon perturbation surfaces regenerated rows', () => {
    const regen = perturbScore(PRIOR_ROWS, [2.0, -0.3, 0.3]);
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_ROWS,
      epsilon: 0.5,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 74);
    assert.equal(byPath['src/b.js'], 88);
    assert.equal(byPath['src/c.js'], 65.5);
  });

  it('missing-prior rows fall through to the regenerated row', () => {
    const regen = [
      ...perturbScore(PRIOR_ROWS, [0.3, -0.3, 0.3]),
      { path: 'src/new.js', score: 95, killed: 1, survived: 0 },
    ];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_ROWS,
      epsilon: 0.5,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/new.js'], 95);
    assert.equal(byPath['src/a.js'], 72);
  });

  it('rejects non-numeric epsilon', () => {
    assert.throws(
      () =>
        write({
          kind: 'mutation',
          rows: PRIOR_ROWS,
          prior: PRIOR_ROWS,
          epsilon: 'oops',
        }),
      /epsilon must be a non-negative finite number/,
    );
  });

  it('rejects negative epsilon', () => {
    assert.throws(
      () =>
        write({
          kind: 'mutation',
          rows: PRIOR_ROWS,
          prior: PRIOR_ROWS,
          epsilon: -0.1,
        }),
      /epsilon must be a non-negative finite number/,
    );
  });

  it('rejects non-array prior', () => {
    assert.throws(
      () =>
        write({
          kind: 'mutation',
          rows: PRIOR_ROWS,
          prior: 'not-an-array',
          epsilon: 0.5,
        }),
      /prior must be an array/,
    );
  });

  it('passing only prior (no epsilon) is a no-op — regenerated rows pass through', () => {
    const regen = perturbScore(PRIOR_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_ROWS,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 72.3);
  });

  it('cross-kind smoke: coverage with epsilon stabilises sub-epsilon delta', () => {
    const prior = [
      { path: 'src/a.js', lines: 90, branches: 80, functions: 100 },
    ];
    const regen = [
      { path: 'src/a.js', lines: 90.05, branches: 80, functions: 100 },
    ];
    const env = write({
      kind: 'coverage',
      rows: regen,
      prior,
      epsilon: 0.1,
    });
    assert.deepEqual(env.rows, prior);
  });
});
