/**
 * The ONE check-state classifier every rollup reader shares. The table below
 * enumerates every state GitHub can emit, and pins the pass / fail / pending
 * verdict it maps to, so a new GitHub value fails here.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  checkVerdict,
  classifyRollupEntry,
} from '../../../.agents/scripts/lib/orchestration/check-state.js';
import { deriveChecksStatus } from '../../../.agents/scripts/lib/orchestration/merge-poll.js';

/**
 * `gh pr view --json statusCheckRollup` — the merge wait's source. CheckRuns
 * carry `{ status, conclusion }`; legacy StatusContexts carry `{ state }`.
 */
const ROLLUP_READER_TABLE = [
  // CheckRun, completed.
  [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, 'success', 'pass'],
  [{ status: 'COMPLETED', conclusion: 'FAILURE' }, 'failure', 'fail'],
  [{ status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' }, 'failure', 'fail'],
  [{ status: 'COMPLETED', conclusion: 'TIMED_OUT' }, 'timed_out', 'fail'],
  [{ status: 'COMPLETED', conclusion: 'CANCELLED' }, 'cancelled', 'fail'],
  [
    { status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' },
    'action_required',
    'fail',
  ],
  [{ status: 'COMPLETED', conclusion: 'STALE' }, 'stale', 'fail'],
  [{ status: 'COMPLETED', conclusion: 'NEUTRAL' }, 'neutral', 'pass'],
  [{ status: 'COMPLETED', conclusion: 'SKIPPED' }, 'skipped', 'pass'],
  [{ status: 'COMPLETED' }, 'success', 'pass'],
  // CheckRun, in flight.
  [{ status: 'QUEUED' }, 'pending', 'pending'],
  [{ status: 'IN_PROGRESS' }, 'pending', 'pending'],
  [{ status: 'WAITING' }, 'pending', 'pending'],
  [{ status: 'REQUESTED' }, 'pending', 'pending'],
  [{ status: 'PENDING' }, 'pending', 'pending'],
  // Legacy StatusContext.
  [{ state: 'SUCCESS' }, 'success', 'pass'],
  [{ state: 'FAILURE' }, 'failure', 'fail'],
  [{ state: 'ERROR' }, 'failure', 'fail'],
  [{ state: 'PENDING' }, 'pending', 'pending'],
  [{ state: 'EXPECTED' }, 'pending', 'pending'],
  [{}, 'pending', 'pending'],
];

describe('classifyRollupEntry — every `statusCheckRollup` state', () => {
  for (const [entry, outcome, verdict] of ROLLUP_READER_TABLE) {
    it(`${JSON.stringify(entry)} → ${outcome} (${verdict})`, () => {
      assert.equal(classifyRollupEntry(entry), outcome);
      assert.equal(checkVerdict(classifyRollupEntry(entry)), verdict);
    });
  }
});

describe('the aggregate routes through the one classifier', () => {
  it('the rollup reader aggregates each entry by its checkVerdict', () => {
    const expectedAggregate = {
      pass: 'success',
      fail: 'failure',
      pending: 'still-running',
    };
    for (const [entry, , verdict] of ROLLUP_READER_TABLE) {
      assert.equal(
        deriveChecksStatus([entry]),
        expectedAggregate[verdict],
        JSON.stringify(entry),
      );
    }
  });
});

describe('classifyRollupEntry — edge cases', () => {
  it('is case- and whitespace-insensitive, and nullish is pending', () => {
    assert.equal(classifyRollupEntry({ state: '  success ' }), 'success');
    assert.equal(classifyRollupEntry(undefined), 'pending');
    assert.equal(classifyRollupEntry({ state: null }), 'pending');
  });

  it('maps an unenumerated value to skipped — never a prototype member', () => {
    for (const raw of ['weird', 'constructor', '__proto__']) {
      assert.equal(classifyRollupEntry({ state: raw }), 'skipped', raw);
    }
  });
});
