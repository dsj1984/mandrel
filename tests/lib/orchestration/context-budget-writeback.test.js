// What baselines/context-budget.json may move to: a tier the branch trimmed is
// recorded at its lower total, a tier that grew is left for its check, and a
// total an earlier round lowered comes back only up to the base branch's.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  planContextBudgetRestore,
  planContextBudgetShrink,
} from '../../../.agents/scripts/lib/orchestration/story-close/context-budget-writeback.js';

const tier = (files) => ({
  totalBytes: Object.values(files).reduce((a, b) => a + b, 0),
  files: Object.entries(files).map(([path, bytes]) => ({ path, bytes })),
});
const baseline = (tiers) => ({
  toleranceBytes: 100,
  tiers: Object.fromEntries(
    Object.entries(tiers).map(([name, files]) => [name, tier(files)]),
  ),
  workflowClosure: { reachableTotalBytes: 7, entryPoints: [] },
});
const mapOf = (tiers) => ({
  tiers: Object.fromEntries(
    Object.entries(tiers).map(([name, files]) => [name, tier(files).files]),
  ),
  workflowClosure: { reachableTotalBytes: 99, entryPoints: [] },
});

const BASE = baseline({ alwaysLoaded: { a: 1000 }, workflow: { w: 500 } });

function shrink(tiers, committed = BASE, base = BASE) {
  return planContextBudgetShrink({ committed, base, tierMap: mapOf(tiers) });
}

function restore(tiers, committed, base = BASE) {
  return planContextBudgetRestore({ committed, base, tierMap: mapOf(tiers) });
}

describe('planContextBudgetShrink', () => {
  test('a trimmed tier is recorded at its measured total', () => {
    const plan = shrink({ alwaysLoaded: { a: 900 }, workflow: { w: 500 } });
    assert.equal(plan.relPath, 'baselines/context-budget.json');
    assert.deepEqual(plan.envelope.tiers.alwaysLoaded, tier({ a: 900 }));
    assert.deepEqual(plan.lines, ['- alwaysLoaded: 1000 -> 900 bytes']);
    assert.equal(plan.envelope.toleranceBytes, 100);
  });

  test('a tier that grew within its tolerance is not raised beside a trimmed one', () => {
    const plan = shrink({ alwaysLoaded: { a: 900 }, workflow: { w: 550 } });
    assert.deepEqual(plan.envelope.tiers.workflow, BASE.tiers.workflow);
    assert.deepEqual(plan.envelope.workflowClosure, BASE.workflowClosure);
  });

  test('a tier past its tolerance neither moves nor holds up a trimmed one', () => {
    const plan = shrink({ alwaysLoaded: { a: 900 }, workflow: { w: 900 } });
    assert.equal(plan.envelope.tiers.alwaysLoaded.totalBytes, 900);
    assert.equal(plan.envelope.tiers.workflow.totalBytes, 500);
  });

  test('nothing trimmed, or only growth, is a named no-op', () => {
    const same = { alwaysLoaded: { a: 1000 }, workflow: { w: 500 } };
    assert.equal(shrink(same).reason, 'no-shrink');
    const grown = { alwaysLoaded: { a: 2000 }, workflow: { w: 500 } };
    assert.equal(shrink(grown).reason, 'no-shrink');
  });

  test('a tier that records a path it lost is left for its check to fail on', () => {
    const committed = baseline({ alwaysLoaded: { a: 600, gone: 400 } });
    const plan = shrink({ alwaysLoaded: { a: 600 } }, committed, committed);
    assert.equal(plan.envelope, undefined);
    assert.equal(plan.reason, 'unbacked-row');
  });

  test('a total still above the base branch is not written', () => {
    const committed = baseline({ alwaysLoaded: { a: 1500 } });
    const now = { alwaysLoaded: { a: 1200 } };
    assert.equal(shrink(now, committed).reason, 'no-shrink');
    const under = shrink({ alwaysLoaded: { a: 1000 } }, committed);
    assert.equal(under.envelope.tiers.alwaysLoaded.totalBytes, 1000);
  });
});

describe('planContextBudgetRestore', () => {
  const BANKED = baseline({ alwaysLoaded: { a: 600 }, workflow: { w: 500 } });

  test('a total that grew back is raised to the measured one', () => {
    const plan = restore({ alwaysLoaded: { a: 800 } }, BANKED);
    assert.deepEqual(plan.envelope.tiers.alwaysLoaded, tier({ a: 800 }));
    assert.deepEqual(plan.envelope.tiers.workflow, BASE.tiers.workflow);
    assert.deepEqual(plan.lines, ['- alwaysLoaded: 600 -> 800 bytes']);
  });

  test('it never rises above the base, over the files the tier still holds', () => {
    const base = baseline({ alwaysLoaded: { a: 700, gone: 300 } });
    const plan = restore({ alwaysLoaded: { a: 1500 } }, BANKED, base);
    assert.deepEqual(plan.envelope.tiers.alwaysLoaded, {
      totalBytes: 1000,
      files: [{ path: 'a', bytes: 700 }],
    });
  });

  test('a total no round lowered, or one still met, does not move', () => {
    const now = { alwaysLoaded: { a: 600 }, workflow: { w: 900 } };
    assert.equal(restore(now, BANKED).reason, 'nothing-back');
  });
});
