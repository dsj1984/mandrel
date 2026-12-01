/**
 * What counts as a surviving CRITICAL for the held-review cap: a re-raise at
 * an overlapping location or a confirmed recheck, counted per location and
 * restarted after the entry settled.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { longestSurvivor } from '../../../.agents/scripts/lib/orchestration/review-survival.js';
import { criticalStop } from '../../../.agents/scripts/lib/orchestration/story-handoff/review-cap.js';

const at = (line, flags = {}) => ({
  id: 'c1',
  severity: 'critical',
  class: 'null-deref',
  title: `null deref at ${line}`,
  instances: [{ file: 'src/a.js', line }],
  ...flags,
});
const runOf = (findings, earlierCriticals) => ({
  headSha: 'h',
  findings,
  ...(earlierCriticals ? { earlierCriticals } : {}),
});

/** Settle `runs` through the cap at the default `maxRounds` (2). */
function stop(runs) {
  const ctx = {
    storyId: 1,
    config: {},
    readReviewHistory: () => ({ runs, overridden: [] }),
  };
  const result = criticalStop(ctx, { findings: [] }, { evidencePath: null });
  return { result, round: ctx.reviewRound };
}

test('AC-1: same class and file at non-overlapping locations do not trip review-cap', () => {
  const { result, round } = stop([
    runOf([at(10)]),
    runOf([at(200), at(10, { carried: 'unsure', recheck: 'uncertain' })]),
  ]);
  assert.equal(result.stop, 'fix-required');
  assert.equal(result.cause, 'review-critical');
  assert.equal(round.persistent, 1);
});

test('AC-2: a CRITICAL raised again at an overlapping location for maxRounds runs trips review-cap', () => {
  const { result, round } = stop([runOf([at(10)]), runOf([at(14)])]);
  assert.equal(result.stop, 'blocked');
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.persistent, 2);
});

for (const outcome of ['uncertain', 'errored']) {
  test(`AC-3: a carried CRITICAL whose recheck ended ${outcome} stays fix-required without counting`, () => {
    const { result, round } = stop([
      runOf([at(10)]),
      runOf([at(10, { carried: 'no answer', recheck: outcome })]),
    ]);
    assert.equal(result.stop, 'fix-required');
    assert.equal(result.cause, 'review-critical');
    assert.equal(round.persistent, 1);
    assert.equal(round.round, 2, 'the run still spends a CRITICAL round');
  });
}

test('AC-3: a carried CRITICAL whose recheck confirmed it counts', () => {
  const { result, round } = stop([
    runOf([at(10)]),
    runOf([at(10, { carried: 'still there', recheck: 'confirmed' })]),
  ]);
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.persistent, 2);
});

for (const status of ['fixed', 'refuted']) {
  test(`AC-5: an entry re-opened after settling ${status} counts from the re-opening run`, () => {
    const { result, round } = stop([
      runOf([at(10)]),
      runOf([], [{ id: 'c1', status }]),
      runOf([at(10)]),
    ]);
    assert.equal(result.cause, 'review-critical');
    assert.equal(round.persistent, 1);
  });
}

test('AC-6: a CRITICAL carried unresolved for 2 × maxRounds rounds ends in review-cap at the ceiling', () => {
  const carried = at(10, { carried: 'no answer', recheck: 'errored' });
  const below = stop([runOf([at(10)]), runOf([carried]), runOf([carried])]);
  assert.equal(below.result.cause, 'review-critical');
  const { result, round } = stop([
    runOf([at(10)]),
    runOf([carried]),
    runOf([carried]),
    runOf([carried]),
  ]);
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.round, 4);
  assert.equal(round.ceiling, 4);
  assert.equal(round.persistent, 1);
  assert.match(result.detail, /ceiling 4 = 2 ×/);
});

test('one run counts a location once, however many overlapping instances it raises', () => {
  const history = { runs: [runOf([at(10), at(12)]), runOf([at(11)])] };
  const top = longestSurvivor(history, (run) => run.findings, new Set(['c1']));
  assert.deepEqual(top, { count: 2, id: 'c1' });
});
