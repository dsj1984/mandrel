import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveCrapEnvOverrides } from '../../../.agents/scripts/lib/baselines/env-overrides.js';
import {
  compareCrap,
  compare as compareCrapKind,
  worsening,
} from '../../../.agents/scripts/lib/baselines/kinds/crap.js';
import { resolveQuality } from '../../../.agents/scripts/lib/config/quality.js';
import { applyTolerance } from '../../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';

// The quality-preview CRAP regression compare
// (`compareCrap`, fed the configured crap tolerance by `runCrapPreview`)
// must honor that tolerance rather than failing on any positive delta: a
// positive delta at or under tolerance yields no violation, an over-tolerance
// delta still fails.
function crapRow(overrides = {}) {
  return {
    file: 'lib/a.js',
    method: 'doWork',
    startLine: 10,
    // cyclomatic > 1 so the c=1 flap-exemption does not swallow the row.
    cyclomatic: 5,
    coverage: 0.5,
    crap: 10,
    ...overrides,
  };
}

test('compareCrap: a positive delta at or under the configured tolerance is not a regression', () => {
  const tolerance = 0.5;
  // Delta = +0.5, exactly at tolerance → demoted (crap <= baseline + tolerance).
  const atTolerance = compareCrap({
    currentRows: [crapRow({ crap: 10.5 })],
    baselineRows: [
      { file: 'lib/a.js', method: 'doWork', startLine: 10, crap: 10 },
    ],
    newMethodCeiling: 30,
    tolerance,
  });
  assert.equal(
    atTolerance.regressions,
    0,
    'at-tolerance delta yields no violation',
  );
  assert.equal(atTolerance.violations.length, 0);

  const underTolerance = compareCrap({
    currentRows: [crapRow({ crap: 10.3 })],
    baselineRows: [
      { file: 'lib/a.js', method: 'doWork', startLine: 10, crap: 10 },
    ],
    newMethodCeiling: 30,
    tolerance,
  });
  assert.equal(
    underTolerance.regressions,
    0,
    'under-tolerance delta yields no violation',
  );
});

test('compareCrap: a positive delta over the configured tolerance still fails', () => {
  const tolerance = 0.5;
  const overTolerance = compareCrap({
    currentRows: [crapRow({ crap: 10.6 })],
    baselineRows: [
      { file: 'lib/a.js', method: 'doWork', startLine: 10, crap: 10 },
    ],
    newMethodCeiling: 30,
    tolerance,
  });
  assert.equal(
    overTolerance.regressions,
    1,
    'over-tolerance delta still fails',
  );
  assert.equal(overTolerance.violations[0].kind, 'regression');
});

// One percent setting, one verdict: the preview reads the flat projection
// (a bare number and its kind), check-baselines the declared gate block.
const PERCENT_10 = { kind: 'percent', value: 10 };

/** What the CRAP preview and check-baselines each say about one move. */
function bothVerdicts(base, head, tolerance = PERCENT_10, env = {}) {
  const quality = resolveQuality({ gates: { crap: { tolerance } } });
  const { newMethodCeiling, ...read } = resolveCrapEnvOverrides(
    quality.crap,
    env,
  );
  const preview = compareCrap({
    currentRows: [crapRow({ crap: head })],
    baselineRows: [{ file: 'lib/a.js', method: 'doWork', crap: base }],
    newMethodCeiling,
    tolerance: read.tolerance,
    toleranceKind: read.toleranceKind,
  });
  const row = (crap) => ({ path: 'lib/a.js', method: 'doWork', crap });
  const check = applyTolerance(
    compareCrapKind({ rows: [row(head)] }, { rows: [row(base)] }),
    quality.gates.crap.tolerance,
    { worsening },
  );
  return {
    preview: preview.regressions > 0,
    check: check.regressions.length > 0,
  };
}

for (const [name, base, head, fails] of [
  ['under the percentage', 20, 21.9, false],
  ['at the percentage', 20, 22, true],
  ['over the percentage', 20, 22.1, true],
  ['a rise of points a percentage of a small base refuses', 5, 5.6, true],
  ['any rise from 0', 0, 0.1, true],
  ['no move', 20, 20, false],
  ['an improvement', 20, 10, false],
]) {
  test(`percent tolerance: the CRAP preview and check-baselines agree on ${name}`, () => {
    assert.deepEqual(bothVerdicts(base, head), {
      preview: fails,
      check: fails,
    });
  });
}

test('CRAP_TOLERANCE is points even when the config says percent', () => {
  const env = { CRAP_TOLERANCE: '3' };
  assert.equal(bothVerdicts(20, 22.5, PERCENT_10, env).preview, false);
  assert.equal(bothVerdicts(20, 23.5, PERCENT_10, env).preview, true);
});

test('a percent tolerance never softens the new-method ceiling', () => {
  const run = (toleranceKind) =>
    compareCrap({
      currentRows: [crapRow({ crap: 31 })],
      baselineRows: [],
      newMethodCeiling: 30,
      tolerance: 10,
      toleranceKind,
    }).newViolations;
  assert.equal(run('percent'), 1);
  assert.equal(run('absolute'), 0);
});
