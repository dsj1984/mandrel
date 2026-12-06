import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { write } from '../../.agents/scripts/lib/baselines/writer.js';

const PRIOR_MI_ROWS = [
  { path: 'src/a.js', mi: 72 },
  { path: 'src/b.js', mi: 88 },
  { path: 'src/c.js', mi: 65.5 },
];

function perturbMi(rows, deltas) {
  return rows.map((r, i) => ({ ...r, mi: r.mi + deltas[i] }));
}

describe('writer.write — epsilon parameter (Story #1964)', () => {
  it('AC: omitting epsilon preserves current behaviour (regression-fail-safe)', () => {
    const regen = perturbMi(PRIOR_MI_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'maintainability',
      rows: regen,
    });
    assert.equal(env.rows.length, 3);
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.mi]));
    assert.equal(byPath['src/a.js'], 72.3);
    assert.equal(byPath['src/b.js'], 87.7);
    assert.equal(byPath['src/c.js'], 65.8);
  });

  it('AC: ±0.3 perturbation with epsilon=0.5 produces zero-row diff vs prior', () => {
    const regen = perturbMi(PRIOR_MI_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'maintainability',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      epsilon: 0.5,
    });
    const sortedPrior = [...PRIOR_MI_ROWS].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    assert.deepEqual(env.rows, sortedPrior);
  });

  it('over-epsilon perturbation surfaces regenerated rows', () => {
    const regen = perturbMi(PRIOR_MI_ROWS, [2.0, -0.3, 0.3]);
    const env = write({
      kind: 'maintainability',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      epsilon: 0.5,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.mi]));
    assert.equal(byPath['src/a.js'], 74);
    assert.equal(byPath['src/b.js'], 88);
    assert.equal(byPath['src/c.js'], 65.5);
  });

  it('missing-prior rows fall through to the regenerated row', () => {
    const regen = [
      ...perturbMi(PRIOR_MI_ROWS, [0.3, -0.3, 0.3]),
      { path: 'src/new.js', mi: 95 },
    ];
    const env = write({
      kind: 'maintainability',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      epsilon: 0.5,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.mi]));
    assert.equal(byPath['src/new.js'], 95);
    assert.equal(byPath['src/a.js'], 72);
  });

  it('rejects non-numeric epsilon', () => {
    assert.throws(
      () =>
        write({
          kind: 'maintainability',
          rows: PRIOR_MI_ROWS,
          prior: PRIOR_MI_ROWS,
          epsilon: 'oops',
        }),
      /epsilon must be a non-negative finite number/,
    );
  });

  it('rejects negative epsilon', () => {
    assert.throws(
      () =>
        write({
          kind: 'maintainability',
          rows: PRIOR_MI_ROWS,
          prior: PRIOR_MI_ROWS,
          epsilon: -0.1,
        }),
      /epsilon must be a non-negative finite number/,
    );
  });

  it('rejects non-array prior', () => {
    assert.throws(
      () =>
        write({
          kind: 'maintainability',
          rows: PRIOR_MI_ROWS,
          prior: 'not-an-array',
          epsilon: 0.5,
        }),
      /prior must be an array/,
    );
  });

  it('passing only prior (no epsilon) is a no-op — regenerated rows pass through', () => {
    const regen = perturbMi(PRIOR_MI_ROWS, [0.3, -0.3, 0.3]);
    const env = write({
      kind: 'maintainability',
      rows: regen,
      prior: PRIOR_MI_ROWS,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.mi]));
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
