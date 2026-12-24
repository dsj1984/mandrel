// What the dead-export and cyclomatic baselines may move to, read off each
// check's own report: a shrink drops rows or lowers values, a restore puts back
// what the branch needs again, and neither goes above the base branch.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  BANKED_RATCHETS,
  isBelowBase,
  planRatchetRestore,
  planRatchetShrink,
  rescoreReport,
} from '../../../../.agents/scripts/lib/orchestration/story-close/ratchet-shrink-writeback.js';

const [DEAD, PRODUCTION, CYCLOMATIC] = BANKED_RATCHETS;

const DEAD_ROWS = [
  { file: 'a.js', symbol: 'one' },
  { file: 'a.js', symbol: 'two' },
  { file: 'b.js', symbol: '*' },
];
const row = (file, methodsAboveCeiling, maxCyclomatic) => ({
  file,
  methodsAboveCeiling,
  maxCyclomatic,
});
const CYC_ROWS = [row('x.js', 2, 20), row('y.js', 1, 14)];

const dead = (rows) => ({ kernelVersion: '6.0.0', mode: 'production', rows });
const cyc = (rows, ceiling = 12) => ({ ceiling, rows });

const deadReport = (currentRows, extra = {}) => ({
  kind: 'dead-exports-report',
  knipError: null,
  knipReportUsable: true,
  currentRows,
  ...extra,
});
const cycReport = (currentRows, extra = {}) => ({
  kind: 'cyclomatic-report',
  ceiling: 12,
  scannedFiles: 10,
  parseErrors: 0,
  currentRows,
  ...extra,
});

const shrinkDead = (report, committed = DEAD_ROWS, base = committed) =>
  planRatchetShrink(PRODUCTION, {
    committed: dead(committed),
    base: dead(base),
    report,
  });
const shrinkCyc = (report, committed = CYC_ROWS, base = committed) =>
  planRatchetShrink(CYCLOMATIC, {
    committed: cyc(committed),
    base: cyc(base),
    report,
  });

test('the banked ratchets are both dead-export passes and the cyclomatic one', () => {
  assert.deepEqual(
    BANKED_RATCHETS.map((r) => r.baseline),
    [
      'baselines/dead-exports.json',
      'baselines/dead-exports-production.json',
      'baselines/cyclomatic.json',
    ],
  );
});

describe('planRatchetShrink — a shrink is planned (AC-3)', () => {
  test('drops vanished dead-export pairs and keeps the envelope fields', () => {
    const plan = shrinkDead(deadReport([DEAD_ROWS[0]]));
    assert.equal(plan.relPath, 'baselines/dead-exports-production.json');
    assert.deepEqual(plan.envelope, dead([DEAD_ROWS[0]]));
    assert.deepEqual(plan.lines, ['- a.js: two', '- b.js: *']);
  });

  test('drops burnt-down cyclomatic rows and lowers improved ones', () => {
    const plan = shrinkCyc(cycReport([row('x.js', 1, 15)]));
    assert.deepEqual(plan.envelope, cyc([row('x.js', 1, 15)]));
    assert.deepEqual(plan.lines, ['- y.js: removed', '- x.js: 2/20 -> 1/15']);
  });

  test('a lowered count with an unchanged max keeps the max', () => {
    const plan = shrinkCyc(cycReport([row('x.js', 1, 20), CYC_ROWS[1]]));
    assert.deepEqual(plan.envelope.rows, [row('x.js', 1, 20), CYC_ROWS[1]]);
  });

  test('nothing to shrink is a named no-op', () => {
    assert.equal(shrinkDead(deadReport(DEAD_ROWS)).reason, 'no-shrink');
    assert.equal(shrinkCyc(cycReport(CYC_ROWS)).reason, 'no-shrink');
  });
});

describe('planRatchetShrink — never adds or raises (AC-3)', () => {
  test('a dead-export addition leaves that baseline for the check to fail on', () => {
    const plan = shrinkDead(
      deadReport([DEAD_ROWS[0], { file: 'new.js', symbol: 'fresh' }]),
    );
    assert.equal(plan.reason, 'not-a-shrink');
    assert.equal(plan.envelope, undefined);
  });

  test('a cyclomatic addition or worsening is never planned, even beside a removal', () => {
    const added = shrinkCyc(cycReport([CYC_ROWS[0], row('z.js', 1, 13)]));
    assert.equal(added.reason, 'not-a-shrink');
    const worse = shrinkCyc(cycReport([row('x.js', 1, 25)]));
    assert.equal(worse.reason, 'not-a-shrink');
  });

  test('a lower value still above the base branch, or on a row it lacks, stays', () => {
    const committed = [row('x.js', 3, 30), row('n.js', 2, 18), CYC_ROWS[1]];
    const now = cycReport([row('x.js', 3, 25), row('n.js', 1, 13)]);
    const plan = shrinkCyc(now, committed, CYC_ROWS);
    assert.deepEqual(plan.envelope.rows, [committed[0], committed[1]]);
    assert.deepEqual(plan.lines, ['- y.js: removed']);
  });
});

describe('planRatchetShrink — fail-safe skips', () => {
  test('a failed or unusable knip run never reads as "every row removed"', () => {
    const failed = shrinkDead(deadReport([], { knipError: 'spawn failed' }));
    assert.equal(failed.reason, 'knip failed: spawn failed');
    const odd = shrinkDead(deadReport([], { knipReportUsable: false }));
    assert.equal(odd.reason, 'knip report unusable');
    assert.equal(odd.envelope, undefined);
  });

  test('a parse error, an empty scope or another ceiling never reads as a burnt-down row', () => {
    for (const [extra, reason] of [
      [{ parseErrors: 1 }, 'parse-errors'],
      [{ scannedFiles: 0 }, 'empty-scope'],
      [{ ceiling: 10 }, 'ceiling-mismatch'],
    ]) {
      const plan = shrinkCyc(cycReport([], extra));
      assert.equal(plan.reason, reason);
      assert.equal(plan.envelope, undefined);
    }
  });
});

describe('planRatchetRestore — a dropped row comes back up to the base (AC-4)', () => {
  test('a dead export the base records returns in the committed order', () => {
    const input = {
      committed: dead([DEAD_ROWS[2]]),
      base: dead(DEAD_ROWS),
      report: deadReport([DEAD_ROWS[1], DEAD_ROWS[2]]),
    };
    const plan = planRatchetRestore(DEAD, input);
    assert.deepEqual(plan.envelope.rows, [DEAD_ROWS[1], DEAD_ROWS[2]]);
    assert.deepEqual(plan.lines, ['- a.js: two']);
  });

  test('a dead export the base never recorded does not', () => {
    const plan = planRatchetRestore(DEAD, {
      committed: dead([]),
      base: dead(DEAD_ROWS),
      report: deadReport([{ file: 'new.js', symbol: 'fresh' }]),
    });
    assert.equal(plan.reason, 'nothing-back');
  });

  test('a cyclomatic row returns at the measured value, never above the base', () => {
    const plan = planRatchetRestore(CYCLOMATIC, {
      committed: cyc([row('x.js', 1, 13)]),
      base: cyc(CYC_ROWS),
      report: cycReport([
        row('x.js', 3, 18),
        row('y.js', 1, 14),
        row('z.js', 1, 13),
      ]),
    });
    assert.deepEqual(plan.envelope.rows, [row('x.js', 2, 18), CYC_ROWS[1]]);
    assert.deepEqual(plan.lines, ['- x.js: 2/18', '- y.js: 1/14']);
  });

  test('a row already at the base value is not re-written for being worse', () => {
    const plan = planRatchetRestore(CYCLOMATIC, {
      committed: cyc(CYC_ROWS),
      base: cyc(CYC_ROWS),
      report: cycReport([row('x.js', 2, 25)]),
    });
    assert.equal(plan.reason, 'nothing-back');
  });
});

describe('the reads around a plan', () => {
  test('isBelowBase sees a missing row and a lowered value, not an extra row', () => {
    assert.equal(isBelowBase(DEAD, dead([]), dead(DEAD_ROWS)), true);
    assert.equal(isBelowBase(DEAD, dead(DEAD_ROWS), dead([])), false);
    const lower = cyc([row('x.js', 2, 19), CYC_ROWS[1]]);
    assert.equal(isBelowBase(CYCLOMATIC, lower, cyc(CYC_ROWS)), true);
    assert.equal(isBelowBase(CYCLOMATIC, cyc(CYC_ROWS), lower), false);
  });

  test('rescoreReport judges the same scan by other rows', () => {
    const report = deadReport(DEAD_ROWS);
    assert.equal(rescoreReport(DEAD, report, []).added.length, 3);
    const held = rescoreReport(DEAD, report, DEAD_ROWS);
    assert.deepEqual([held.added, held.removed], [[], []]);
    const worse = rescoreReport(CYCLOMATIC, cycReport([row('x.js', 2, 21)]), [
      CYC_ROWS[0],
    ]);
    assert.equal(worse.worsened.length, 1);
  });
});
