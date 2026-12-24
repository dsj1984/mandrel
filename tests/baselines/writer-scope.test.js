import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { write } from '../../.agents/scripts/lib/baselines/writer.js';

const PRIOR_MI_ROWS = [
  { path: 'src/a.js', score: 70, killed: 1, survived: 0 },
  { path: 'src/b.js', score: 80, killed: 1, survived: 0 },
  { path: 'src/c.js', score: 65, killed: 1, survived: 0 },
];

describe('writer.write — scope parameter (Story #1974)', () => {
  it('AC: preserves rows whose path !== scope.files entry verbatim', () => {
    const regen = [
      { path: 'src/a.js', score: 90, killed: 1, survived: 0 },
      { path: 'src/b.js', score: 10, killed: 1, survived: 0 },
      { path: 'src/c.js', score: 10, killed: 1, survived: 0 }, // out-of-scope: prior preserved
    ];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      scope: { mode: 'diff', files: new Set(['src/a.js']) },
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 90, 'in-scope row should be regenerated');
    assert.equal(
      byPath['src/b.js'],
      80,
      'out-of-scope row preserved from prior',
    );
    assert.equal(
      byPath['src/c.js'],
      65,
      'out-of-scope row preserved from prior',
    );
  });

  it('AC: omitting scope preserves current behaviour (regression-fail-safe)', () => {
    const regen = [
      { path: 'src/a.js', score: 90, killed: 1, survived: 0 },
      { path: 'src/b.js', score: 10, killed: 1, survived: 0 },
      { path: 'src/c.js', score: 10, killed: 1, survived: 0 },
    ];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_MI_ROWS,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 90);
    assert.equal(byPath['src/b.js'], 10);
    assert.equal(byPath['src/c.js'], 10);
  });

  it('full-mode scope: regen wins everywhere (same as no scope)', () => {
    const regen = [
      { path: 'src/a.js', score: 90, killed: 1, survived: 0 },
      { path: 'src/b.js', score: 10, killed: 1, survived: 0 },
    ];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      scope: { mode: 'full', files: new Set() },
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 90);
    assert.equal(byPath['src/b.js'], 10);
  });

  it('AC: two concurrent stories on disjoint files produce non-overlapping baseline diffs', () => {
    // Both stories see PRIOR_MI_ROWS as their baseline starting point.
    // Story A touches src/a.js only; Story B touches src/b.js only.
    // The resulting envelopes must each preserve the OTHER story's rows
    // verbatim — this is the in-process moral equivalent of "git merge
    // --no-ff with zero conflicts on baselines/mutation.json".
    const storyARegen = [
      { path: 'src/a.js', score: 90, killed: 1, survived: 0 },
      // Story A's regen path may include rows from outside its scope (the
      // regen helper rewrites the whole file). The writer is responsible
      // for filtering them out via mergeRows.
      { path: 'src/b.js', score: 100, killed: 1, survived: 0 },
      { path: 'src/c.js', score: 100, killed: 1, survived: 0 },
    ];
    const storyBRegen = [
      { path: 'src/a.js', score: 100, killed: 1, survived: 0 },
      { path: 'src/b.js', score: 95, killed: 1, survived: 0 },
      { path: 'src/c.js', score: 100, killed: 1, survived: 0 },
    ];
    const envA = write({
      kind: 'mutation',
      rows: storyARegen,
      prior: PRIOR_MI_ROWS,
      scope: { mode: 'diff', files: new Set(['src/a.js']) },
    });
    const envB = write({
      kind: 'mutation',
      rows: storyBRegen,
      prior: PRIOR_MI_ROWS,
      scope: { mode: 'diff', files: new Set(['src/b.js']) },
    });

    const aByPath = Object.fromEntries(envA.rows.map((r) => [r.path, r.score]));
    const bByPath = Object.fromEntries(envB.rows.map((r) => [r.path, r.score]));

    assert.equal(aByPath['src/a.js'], 90);
    assert.equal(aByPath['src/b.js'], 80);
    assert.equal(aByPath['src/c.js'], 65);

    assert.equal(bByPath['src/a.js'], 70);
    assert.equal(bByPath['src/b.js'], 95);
    assert.equal(bByPath['src/c.js'], 65);

    // The "diffs" against PRIOR are non-overlapping by row identity:
    //   Story A's drifted set: { src/a.js }
    //   Story B's drifted set: { src/b.js }
    // No row identity appears in both drifted sets → a textual three-way
    // merge of the two envelopes against PRIOR collides on zero rows.
    const driftedA = envA.rows
      .filter((r) => {
        const prior = PRIOR_MI_ROWS.find((p) => p.path === r.path);
        return !prior || prior.score !== r.score;
      })
      .map((r) => r.path);
    const driftedB = envB.rows
      .filter((r) => {
        const prior = PRIOR_MI_ROWS.find((p) => p.path === r.path);
        return !prior || prior.score !== r.score;
      })
      .map((r) => r.path);
    assert.deepEqual(driftedA, ['src/a.js']);
    assert.deepEqual(driftedB, ['src/b.js']);
    const overlap = driftedA.filter((p) => driftedB.includes(p));
    assert.deepEqual(overlap, [], 'drifted row sets must be disjoint');
  });

  it('scope is composed BEFORE epsilon: out-of-scope rows ignore epsilon entirely', () => {
    // Story scope is { src/a.js }. The regenerated value for src/b.js is
    // 100 — far over any reasonable epsilon. Without scope+merge, epsilon
    // would not save us. With scope-merge first, src/b.js never reaches
    // applyEpsilon — the prior row (score=80) lands verbatim.
    const regen = [
      { path: 'src/a.js', score: 70.3, killed: 1, survived: 0 }, // in-scope, sub-epsilon vs prior
      { path: 'src/b.js', score: 100, killed: 1, survived: 0 }, // out-of-scope, would-be regression
    ];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      scope: { mode: 'diff', files: new Set(['src/a.js']) },
      epsilon: 0.5,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 70);
    assert.equal(byPath['src/b.js'], 80);
    // src/c.js: prior preserved (regen omitted it; the merge backfills).
    assert.equal(byPath['src/c.js'], 65);
  });

  it('null scope: behaves identically to omitted scope', () => {
    const regen = [{ path: 'src/a.js', score: 90, killed: 1, survived: 0 }];
    const env = write({
      kind: 'mutation',
      rows: regen,
      prior: PRIOR_MI_ROWS,
      scope: null,
    });
    const byPath = Object.fromEntries(env.rows.map((r) => [r.path, r.score]));
    assert.equal(byPath['src/a.js'], 90);
    // Without scope, the merger does not run — out-of-scope prior rows are
    // NOT backfilled.
    assert.equal(byPath['src/b.js'], undefined);
  });
});
