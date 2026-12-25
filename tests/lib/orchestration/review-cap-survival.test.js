/**
 * What counts as a surviving CRITICAL for the held-review cap: a re-raise at
 * an overlapping location the verifier confirmed (or no verifier checked) or
 * a confirmed recheck, counted per location and restarted after the entry
 * settled; and which rounds stalled.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { measureSurvival } from '../../../.agents/scripts/lib/orchestration/review-survival.js';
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
  const result = criticalStop(ctx, { evidencePath: null });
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

test('a CRITICAL carried unresolved stays fix-required until the 4 × maxRounds hard stop', () => {
  const carried = at(10, { carried: 'no answer', recheck: 'errored' });
  const runs = (n) => [
    runOf([at(10)]),
    ...Array.from({ length: n - 1 }, () => runOf([carried])),
  ];
  const below = stop(runs(7));
  assert.equal(below.result.cause, 'review-critical');
  assert.equal(below.round.stalled, 0, 'an unconfirmed carry is no stall');
  const { result, round } = stop(runs(8));
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.round, 8);
  assert.equal(round.hardStop, 8);
  assert.equal(round.persistent, 1);
  assert.match(result.detail, /hard stop 8 = 4 × /);
});

for (const verified of ['unconfirmed', undefined]) {
  const label = verified
    ? 'the verifier left unconfirmed'
    : 'no verifier checked';
  test(`a first raise ${label} counts one`, () => {
    const { round } = stop([runOf([at(10, { verified })])]);
    assert.equal(round.persistent, 1);
  });
}

test('AC-4: a re-raise whose votes were uncertain or errored stays fix-required without counting', () => {
  const { result, round } = stop([
    runOf([at(10, { verified: 'confirmed' })]),
    runOf([at(12, { verified: 'unconfirmed' })]),
  ]);
  assert.equal(result.stop, 'fix-required');
  assert.equal(result.cause, 'review-critical');
  assert.equal(round.persistent, 1);
  assert.equal(round.stalled, 0);
});

test('AC-4: a re-raise a verifier confirmed at its head counts', () => {
  const { result, round } = stop([
    runOf([at(10, { verified: 'unconfirmed' })]),
    runOf([at(12, { verified: 'confirmed' })]),
  ]);
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.persistent, 2);
  assert.equal(round.stalled, 1);
});

test('AC-5: a re-raise the verifier refuted restarts the count and leaves the open list', () => {
  const refuted = {
    ...at(12, { severity: 'suggestion', unverified: 'guarded' }),
  };
  const { result, round } = stop([
    runOf([at(10), { ...at(10), id: 'c2', title: 'other' }]),
    runOf(
      [
        refuted,
        { ...at(10), id: 'c2', title: 'other', verified: 'unconfirmed' },
      ],
      [{ id: 'c1', status: 'refuted', reason: 'guarded' }],
    ),
    runOf([at(11)]),
  ]);
  assert.equal(result.cause, 'review-critical');
  assert.equal(round.persistent, 1, 'c1 counts again from its re-opening');
  const open = stop([
    runOf([at(10), { ...at(10), id: 'c2', title: 'other' }]),
    runOf(
      [
        refuted,
        { ...at(10), id: 'c2', title: 'other', verified: 'unconfirmed' },
      ],
      [{ id: 'c1', status: 'refuted', reason: 'guarded' }],
    ),
  ]);
  assert.doesNotMatch(open.result.detail, /null deref/);
  assert.match(open.result.detail, /- other/);
});

test('AC-6: with no verifier a re-raise at an overlapping location counts as before', () => {
  const { result, round } = stop([runOf([at(10)]), runOf([at(14)])]);
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.persistent, 2);
});

/** One distinct CRITICAL per run, each earlier one settled fixed. */
const distinct = (n) =>
  Array.from({ length: n }, (_, i) =>
    runOf(
      [{ ...at(10), id: `d${i}`, title: `bug ${i}` }],
      i > 0 ? [{ id: `d${i - 1}`, status: 'fixed' }] : undefined,
    ),
  );

test('AC-7: four rounds of all-different CRITICALs, each earlier one fixed, stay fix-required', () => {
  const { result, round } = stop(distinct(4));
  assert.equal(result.stop, 'fix-required');
  assert.equal(round.round, 4);
  assert.equal(round.stalled, 0);
});

test('AC-7: four stalled rounds block at the ceiling, naming it', () => {
  const runs = [10, 100, 200, 300, 400].map((line) => runOf([at(line)]));
  const below = stop(runs.slice(0, 4));
  assert.equal(below.result.cause, 'review-critical');
  assert.equal(below.round.stalled, 3);
  const { result, round } = stop(runs);
  assert.equal(result.stop, 'blocked');
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.stalled, 4);
  assert.equal(round.ceiling, 4);
  assert.equal(round.persistent, 1);
  assert.match(result.detail, /no progress in 4 rounds/);
  assert.match(result.detail, /ceiling 4 = 2 × /);
});

test('AC-7: eight CRITICAL rounds of any kind block at the hard stop', () => {
  const { result, round } = stop(distinct(8));
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.hardStop, 8);
  assert.match(
    result.detail,
    /after 8 rounds \(hard stop 8 = 4 × delivery\.codeReview\.maxRounds\)/,
  );
  assert.equal(stop(distinct(7)).result.cause, 'review-critical');
});

test('one run counts a location once, however many overlapping instances it raises', () => {
  const history = { runs: [runOf([at(10), at(12)]), runOf([at(11)])] };
  const top = measureSurvival(history, (run) => run.findings, new Set(['c1']));
  assert.deepEqual(top, { count: 2, id: 'c1', stalled: 1 });
});

/** An unmet criterion raised at `place`, `[]` when the reviewer named none. */
const unmet = (...place) => ({
  id: 'ac1',
  severity: 'critical',
  category: 'acceptance',
  title: 'Acceptance criterion not met: x',
  instances: place,
});
const A = { file: 'src/a.js', line: 10 };
const B = { file: 'src/b.js', line: 10 };

for (const [name, first, second, count] of [
  ['at two files', unmet(A), unmet(B), 1],
  ['far apart in one file', unmet(A), unmet({ ...A, line: 200 }), 1],
  ['at the same place', unmet(A), unmet({ ...A, line: 14 }), 2],
  [
    'in one file, one of them with no line',
    unmet(A),
    unmet({ file: A.file }),
    2,
  ],
  ['with only the first naming a place', unmet(A), unmet(), 2],
  ['with only the second naming a place', unmet(), unmet(A), 2],
  ['with neither naming a place', unmet(), unmet(), 2],
]) {
  test(`AC-10: a criterion raised twice ${name} has a survival count of ${count}`, () => {
    const { round } = stop([runOf([first]), runOf([second])]);
    assert.equal(round.persistent, count);
  });
}

const withdrawn = (id) => [{ id, status: 'withdrawn', reason: 'reworded' }];

test('rounds whose only surviving CRITICALs were on withdrawn wordings count towards no limit', () => {
  const now = { ...unmet(), id: 'ac2', title: 'the new wording' };
  const old = Array.from({ length: 8 }, () => runOf([unmet()]));
  assert.equal(stop(old).result.cause, 'review-cap');
  const { result, round } = stop([...old, runOf([now], withdrawn('ac1'))]);
  assert.equal(result.cause, 'review-critical');
  assert.deepEqual([round.round, round.persistent, round.stalled], [1, 1, 0]);
  assert.match(result.detail, /- the new wording$/);
});

test('a round that also held another CRITICAL still counts, and a returned wording starts a new count', () => {
  const other = at(10);
  const mixed = stop([
    runOf([unmet(), other]),
    runOf([other], withdrawn('ac1')),
  ]);
  assert.equal(mixed.round.round, 2);
  assert.equal(mixed.round.persistent, 2);
  const back = stop([
    runOf([unmet()]),
    runOf([], withdrawn('ac1')),
    runOf([unmet()]),
  ]);
  assert.equal(back.result.cause, 'review-critical');
  assert.equal(back.round.persistent, 1);
});
