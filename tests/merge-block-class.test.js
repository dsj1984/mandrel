/**
 * tests/merge-block-class.test.js — Story #4426 (Epic #4425, slice 1).
 *
 * Table-driven coverage for the shared block-class classifier
 * (`.agents/scripts/lib/orchestration/merge-block-class.js`). Every
 * table case exercises `classifyMergeBlock` with representative
 * arm-result / PR-probe / budget inputs and asserts the resulting
 * `blockClass` — one test case per canonical class, plus edge cases that
 * pin the documented evaluation order (arm failure checked before the
 * PR probe; a branch-protection marker in the arm reason still routes to
 * `branch-protection-human-required` rather than the generic
 * `arm-failure`).
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  BLOCK_CLASS_RECOVERY,
  recoveryOf,
} from '../.agents/scripts/lib/orchestration/block-class-recovery.js';
import {
  classifyMergeBlock,
  isValidBlockClass,
  MERGE_UNLANDED_BLOCK_CLASSES,
} from '../.agents/scripts/lib/orchestration/merge-block-class.js';

// Every classifyMergeBlock output, in evaluation order.
const BLOCK_CLASSES = Object.freeze([
  'checks-failed',
  'checks-pending-timeout',
  'branch-protection-human-required',
  'arm-failure',
  'api-race-other',
]);

// Valid attributions emitted directly by their phases, never by the
// classifier: predicate-refused (Story #4472), the advisory-gate pair
// (Stories #5096 / #5266) and the REST merge-queue refusal.
const DIRECT_ONLY_CLASSES = Object.freeze([
  'predicate-refused',
  'advisory-gate-red',
  'advisory-gate-inconclusive',
  'merge-queue-rest-unsupported',
  'queue-ejected',
]);

describe('merge-block-class (Story #4426)', () => {
  it('isValidBlockClass accepts every classifyMergeBlock output', () => {
    for (const cls of BLOCK_CLASSES) {
      assert.equal(isValidBlockClass(cls), true, cls);
    }
  });

  it('MERGE_UNLANDED_BLOCK_CLASSES is the classifier outputs, then the direct-only attributions', () => {
    assert.deepEqual(MERGE_UNLANDED_BLOCK_CLASSES, [
      ...BLOCK_CLASSES,
      ...DIRECT_ONLY_CLASSES,
    ]);
    assert.ok(Object.isFrozen(MERGE_UNLANDED_BLOCK_CLASSES));
  });

  it('isValidBlockClass recognises the full merge.unlanded attribution set', () => {
    for (const cls of MERGE_UNLANDED_BLOCK_CLASSES) {
      assert.equal(isValidBlockClass(cls), true);
    }
    assert.equal(isValidBlockClass('not-a-real-class'), false);
    assert.equal(isValidBlockClass(undefined), false);
  });

  const cases = [
    {
      name: 'arm call failed for a generic reason → arm-failure',
      input: {
        armResult: { armed: false, reason: 'gh: rate limit exceeded' },
      },
      expected: 'arm-failure',
    },
    {
      name: 'arm call rejected by gh stderr mentioning review requirement → branch-protection-human-required',
      input: {
        armResult: {
          armed: false,
          reason:
            'GraphQL: Pull request Approving review required (mergePullRequest)',
        },
      },
      expected: 'branch-protection-human-required',
    },
    {
      name: 'arm call rejected citing required_status_checks → branch-protection-human-required',
      input: {
        armResult: {
          armed: false,
          error: 'required_status_checks configuration blocks this merge',
        },
      },
      expected: 'branch-protection-human-required',
    },
    {
      name: 'PR probe reports REVIEW_REQUIRED with a successful arm → branch-protection-human-required',
      input: {
        armResult: { armed: true },
        prProbe: {
          reviewDecision: 'REVIEW_REQUIRED',
          mergeStateStatus: 'BLOCKED',
        },
      },
      expected: 'branch-protection-human-required',
    },
    {
      name: 'PR probe reports mergeStateStatus BLOCKED alone → branch-protection-human-required',
      input: {
        prProbe: { mergeStateStatus: 'BLOCKED' },
      },
      expected: 'branch-protection-human-required',
    },
    {
      // Protected-branch steady state: GitHub reports BLOCKED for the
      // entire time required checks run, so a budget exhaustion with
      // positive checks-in-flight evidence MUST classify as the timeout
      // (headless budget extension), never human-required. Regression
      // pin for the classifier-ordering fix.
      name: 'budget exhausted with BLOCKED merge state and checks still pending → checks-pending-timeout',
      input: {
        prProbe: { mergeStateStatus: 'BLOCKED', checksStatus: 'pending' },
        budget: { exhausted: true, elapsedSeconds: 3600 },
      },
      expected: 'checks-pending-timeout',
    },
    {
      // BLOCKED with settled checks is a genuinely human gate (e.g. a
      // missing required approval) even at budget exhaustion.
      name: 'budget exhausted with BLOCKED merge state and checks settled → branch-protection-human-required',
      input: {
        prProbe: { mergeStateStatus: 'BLOCKED', checksStatus: 'success' },
        budget: { exhausted: true, elapsedSeconds: 3600 },
      },
      expected: 'branch-protection-human-required',
    },
    {
      name: 'watch budget exhausted with checks still pending → checks-pending-timeout',
      input: {
        armResult: { armed: true },
        prProbe: { checksStatus: 'pending' },
        budget: { exhausted: true, elapsedSeconds: 3600 },
      },
      expected: 'checks-pending-timeout',
    },
    {
      name: 'watch budget exhausted with checks still-running (no checksStatus reread) → checks-pending-timeout',
      input: {
        prProbe: { checksStatus: 'still-running' },
        budget: { exhausted: true, elapsedSeconds: 1800 },
      },
      expected: 'checks-pending-timeout',
    },
    {
      name: 'watch budget exhausted with no PR probe at all → checks-pending-timeout (undefined checksStatus)',
      input: {
        budget: { exhausted: true, elapsedSeconds: 900 },
      },
      expected: 'checks-pending-timeout',
    },
    {
      name: 'PR probe surfaces a transient API error → api-race-other',
      input: {
        prProbe: { error: 'ETIMEDOUT reaching api.github.com' },
      },
      expected: 'api-race-other',
    },
    {
      // Story #4543 — a red required check is definitive, so it outranks the
      // budget branch entirely. This case previously fell through to the
      // `api-race-other` fallback, which told the operator nothing about the
      // failing check actually blocking them.
      //
      // `mergeStateStatus: BLOCKED` is what makes the red check REQUIRED:
      // GitHub gates the merge on it. Without that, a red check is not
      // evidence the merge is blocked at all (see the UNSTABLE cases below).
      // Story #4695 additionally requires HEAD-ANCHORED evidence of a
      // genuinely failed run with none in flight — the raw rollup `failure`
      // alone (which counts cancelled superseded runs) no longer suffices.
      name: 'budget exhausted with a genuinely red required check (evidence) → checks-failed',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
          },
        },
        budget: { exhausted: true, elapsedSeconds: 120 },
      },
      expected: 'checks-failed',
    },
    {
      // Story #4695 AC-1 — the false-positive shape. Rollup reads `failure`
      // (a cancelled superseded run) and `mergeStateStatus: BLOCKED`, but a
      // required run is still queued/in_progress on the head. This is the
      // protected-branch PENDING steady state — NOT a red required check — so
      // it must NOT classify `checks-failed`. Without the head-anchored gate
      // this hard-blocked Stories whose PRs merged untouched.
      name: 'red rollup + BLOCKED but a required run still in flight → NOT checks-failed',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: false,
            requiredRunInFlight: true,
          },
        },
      },
      expected: 'api-race-other',
    },
    {
      // Story #5415 — attributed evidence: a non-required red while required
      // runs are still going is pending, not a human gate.
      name: 'attributed: non-required red, required run in flight → NOT checks-failed',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: false,
            requiredRunInFlight: false,
            runInFlight: true,
            attribution: 'github',
          },
        },
        budget: { exhausted: true, elapsedSeconds: 60 },
      },
      expected: 'checks-pending-timeout',
    },
    {
      // Story #5415 AC-5 — a required red with unrelated runs still going is
      // checks-failed, agreeing with the merge wait's fail-fast.
      name: 'attributed: required red, unrelated run in flight → checks-failed',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
            runInFlight: true,
            attribution: 'github',
          },
        },
      },
      expected: 'checks-failed',
    },
    {
      // Story #4695 AC-2 — a genuine red required check (a run concluded
      // failure, none in flight) still classifies `checks-failed`, even with
      // no budget signal at all (the first evidence-bearing probe).
      name: 'genuinely red required check, none in flight, no budget → checks-failed',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
          },
        },
      },
      expected: 'checks-failed',
    },
    {
      // The bug this guards: `checksStatus` aggregates EVERY check on the PR,
      // required or not. GitHub reports UNSTABLE for "mergeable with
      // non-passing commit status" — i.e. the red checks are not required and
      // native auto-merge will land the PR regardless. Calling that
      // `checks-failed` sent the operator to fix a check that was never in
      // their way, on a PR that merged anyway.
      name: 'red OPTIONAL check (UNSTABLE) → not checks-failed',
      input: {
        prProbe: { checksStatus: 'failure', mergeStateStatus: 'UNSTABLE' },
        budget: { exhausted: true, elapsedSeconds: 120 },
      },
      expected: 'api-race-other',
    },
    {
      // A transient UNKNOWN merge state (GitHub still computing, or a token
      // that cannot see the field) is not evidence the red check gates the
      // merge. Degrade to the fallback rather than assert a block we have not
      // established.
      name: 'red check with an unknown merge state → not checks-failed',
      input: {
        prProbe: { checksStatus: 'failure' },
        budget: { exhausted: true, elapsedSeconds: 120 },
      },
      expected: 'api-race-other',
    },
    {
      // The same red check on a protected base, where GitHub also reports
      // BLOCKED. Without the dedicated class this classified as
      // branch-protection-human-required and sent the operator to inspect
      // rules that were working correctly. Story #4695 carries the
      // head-anchored evidence that makes it genuinely red.
      name: 'genuinely red required check on a protected base → checks-failed, not branch-protection',
      input: {
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
          },
        },
      },
      expected: 'checks-failed',
    },
    {
      name: 'no signals at all → api-race-other fallback',
      input: {},
      expected: 'api-race-other',
    },
  ];

  for (const { name, input, expected } of cases) {
    it(name, () => {
      const verdict = classifyMergeBlock(input);
      assert.equal(verdict.blockClass, expected);
      assert.equal(isValidBlockClass(verdict.blockClass), true);
      assert.equal(typeof verdict.reason, 'string');
      assert.ok(verdict.reason.length > 0);
    });
  }

  it('names the non-required red checks in the fallback reason so the operator is not sent to fix them', () => {
    const verdict = classifyMergeBlock({
      prProbe: { checksStatus: 'failure', mergeStateStatus: 'UNSTABLE' },
      budget: { exhausted: true, elapsedSeconds: 120 },
    });
    assert.equal(verdict.blockClass, 'api-race-other');
    assert.match(verdict.reason, /not required/i);
    assert.match(verdict.reason, /auto-merge/i);
  });

  it('a green budget exhaustion says the checks are green and names the merge state (Story #6054 AC-6)', () => {
    const verdict = classifyMergeBlock({
      prProbe: {
        checksStatus: 'success',
        mergeStateStatus: 'CLEAN',
        autoMergeArmed: false,
      },
      budget: { exhausted: true, elapsedSeconds: 120 },
    });
    assert.equal(verdict.blockClass, 'api-race-other');
    assert.doesNotMatch(verdict.reason, /unrecognised/);
    assert.match(verdict.reason, /every check green but the PR did not land/);
    assert.match(verdict.reason, /mergeStateStatus=CLEAN/);
    assert.match(verdict.reason, /autoMergeArmed=false/);
    assert.match(verdict.reason, /inMergeQueue=unknown/);
  });

  it('a budget exhaustion with no checks reported says so (Story #6054 AC-6)', () => {
    const verdict = classifyMergeBlock({
      prProbe: { checksStatus: 'unknown', mergeStateStatus: 'CLEAN' },
      budget: { exhausted: true, elapsedSeconds: 120 },
    });
    assert.equal(verdict.blockClass, 'api-race-other');
    assert.match(verdict.reason, /no checks reported/);
    assert.doesNotMatch(verdict.reason, /unrecognised/);
  });

  it('keeps "unrecognised" for an out-of-vocabulary checks status', () => {
    const verdict = classifyMergeBlock({
      prProbe: { checksStatus: 'neutral', mergeStateStatus: 'CLEAN' },
      budget: { exhausted: true, elapsedSeconds: 120 },
    });
    assert.equal(verdict.blockClass, 'api-race-other');
    assert.match(verdict.reason, /unrecognised checks status \(neutral\)/);
  });

  it('no classifyMergeBlock output is a direct-only attribution (Stories #4472, #5096)', () => {
    const evidences = [
      undefined,
      { requiredRunFailed: true, requiredRunInFlight: false },
      { requiredRunFailed: false, requiredRunInFlight: true },
    ];
    const probes = [undefined, { error: 'ETIMEDOUT' }];
    for (const checksStatus of ['success', 'failure', 'pending', 'unknown']) {
      for (const mergeStateStatus of ['BLOCKED', 'UNSTABLE', 'CLEAN']) {
        for (const requiredRunEvidence of evidences) {
          probes.push({ checksStatus, mergeStateStatus, requiredRunEvidence });
        }
      }
    }
    const arms = [
      undefined,
      { armed: true },
      { armed: false, reason: 'gh: rate limit exceeded' },
      { armed: false, reason: 'Approving review required' },
    ];
    const budgets = [undefined, { exhausted: true, elapsedSeconds: 60 }];
    const produced = new Set(
      cases.map((c) => classifyMergeBlock(c.input).blockClass),
    );
    for (const armResult of arms) {
      for (const prProbe of probes) {
        for (const budget of budgets) {
          produced.add(
            classifyMergeBlock({ armResult, prProbe, budget }).blockClass,
          );
        }
      }
    }
    for (const cls of produced) {
      assert.equal(isValidBlockClass(cls), true, cls);
      assert.equal(DIRECT_ONLY_CLASSES.includes(cls), false, cls);
    }
  });

  it('every canonical block class is reachable from at least one table case', () => {
    const produced = new Set(
      cases.map((c) => classifyMergeBlock(c.input).blockClass),
    );
    for (const cls of BLOCK_CLASSES) {
      assert.ok(
        produced.has(cls),
        `no table case produced blockClass "${cls}"`,
      );
    }
  });

  it('arm failure is evaluated before the PR probe (evaluation-order pin)', () => {
    const verdict = classifyMergeBlock({
      armResult: { armed: false, reason: 'network error contacting gh' },
      // Even though the probe alone would classify as human-required,
      // the failed arm takes precedence: the reason text carries no
      // branch-protection marker, so this stays a generic arm-failure
      // rather than being reclassified from the probe.
      prProbe: { reviewDecision: 'REVIEW_REQUIRED' },
    });
    assert.equal(verdict.blockClass, 'arm-failure');
  });
});

describe('head-anchored required-check gating (Story #4695)', () => {
  // AC-1: the false-positive shape — a red rollup + BLOCKED while a required
  // run is still in flight — must NOT classify checks-failed. Pinned here as a
  // standalone assertion in addition to the table case above.
  it('AC-1: a red rollup with a required run still in flight is NOT checks-failed', () => {
    const verdict = classifyMergeBlock({
      prProbe: {
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
        requiredRunEvidence: {
          requiredRunFailed: false,
          requiredRunInFlight: true,
        },
      },
    });
    assert.notEqual(
      verdict.blockClass,
      'checks-failed',
      'a merely-pending required run must never hard-block as checks-failed',
    );
  });

  // AC-2: a genuine red required check (a run concluded failure, none in
  // flight) still classifies checks-failed on the first evidence-bearing
  // probe — no budget signal required.
  it('AC-2: a genuinely red required check with none in flight is checks-failed', () => {
    const verdict = classifyMergeBlock({
      prProbe: {
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      },
    });
    assert.equal(verdict.blockClass, 'checks-failed');
    assert.equal(isValidBlockClass(verdict.blockClass), true);
  });

  it('an evidence-free failing rollup does not classify checks-failed at the classifier', () => {
    // The classifier is single-probe: without per-run evidence it must not
    // assert a red required check. The poll loop's consecutive-probe fallback
    // synthesizes the evidence before handing a probe here.
    const verdict = classifyMergeBlock({
      prProbe: { checksStatus: 'failure', mergeStateStatus: 'BLOCKED' },
    });
    assert.notEqual(verdict.blockClass, 'checks-failed');
  });

  // Story #4710 AC-4: the rollup evidence cannot prove required-ness (`gh`'s
  // projection has no `isRequired`), so when the probe carries a competing
  // explanation for the BLOCKED merge state — a missing required review —
  // the human-required verdict wins over checks-failed. Before this gate, a
  // red *optional* check beside `reviewDecision: 'REVIEW_REQUIRED'` fail-
  // fasted as checks-failed and sent the operator to fix a check that was
  // never gating the merge.
  it('AC-4 (Story #4710): a red check beside a missing required review classifies human-required, not checks-failed', () => {
    const verdict = classifyMergeBlock({
      prProbe: {
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
        reviewDecision: 'REVIEW_REQUIRED',
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      },
    });
    assert.equal(verdict.blockClass, 'branch-protection-human-required');
    assert.match(verdict.reason, /REVIEW_REQUIRED/);
  });

  it('names the evidence path that produced a checks-failed verdict in the reason', () => {
    for (const evidencePath of ['per-run', 'consecutive-probe']) {
      const verdict = classifyMergeBlock({
        prProbe: {
          checksStatus: 'failure',
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
          },
          evidencePath,
        },
      });
      assert.equal(verdict.blockClass, 'checks-failed');
      assert.match(verdict.reason, new RegExp(`evidence=${evidencePath}`));
    }
  });

  it('a red ADVISORY check is never classified as checks-failed (Story #5096)', () => {
    // UNSTABLE means "mergeable with non-passing commit status" — the red run
    // is not required, so the pre-#5096 classifier reads the PR as healthy.
    // That is exactly why advisory-gate-red must be emitted directly.
    const verdict = classifyMergeBlock({
      prProbe: {
        checksStatus: 'failure',
        mergeStateStatus: 'UNSTABLE',
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      },
    });
    assert.notEqual(verdict.blockClass, 'checks-failed');
  });
});

/** The operator classes a close or confirm phase raises outside the merge wait. */
const CLOSE_PHASE_BLOCK_CLASSES = Object.freeze([
  'review-cap',
  'review-no-verdict',
  'base-sync-refused',
  'graphql-auth',
  'ci-ratchet-red',
]);

describe('recoveryOf — who clears each block class', () => {
  it('classifies every unlanded class, merged-flip-failed and the close-phase classes, and nothing else', () => {
    assert.deepEqual(
      Object.keys(BLOCK_CLASS_RECOVERY).sort(),
      [
        ...MERGE_UNLANDED_BLOCK_CLASSES,
        'merged-flip-failed',
        ...CLOSE_PHASE_BLOCK_CLASSES,
      ].sort(),
    );
    for (const cls of Object.keys(BLOCK_CLASS_RECOVERY)) {
      assert.ok(['agent', 'operator'].includes(recoveryOf(cls)), cls);
    }
  });

  it('routes CI reds to the agent and settings/approvals to the operator', () => {
    for (const cls of [
      'checks-failed',
      'queue-ejected',
      'checks-pending-timeout',
    ]) {
      assert.equal(recoveryOf(cls), 'agent', cls);
    }
    for (const cls of ['branch-protection-human-required', 'arm-failure']) {
      assert.equal(recoveryOf(cls), 'operator', cls);
    }
  });

  it('throws on an unclassified class', () => {
    assert.throws(
      () => recoveryOf('vibes'),
      /unclassified block class "vibes"/,
    );
  });
});

describe('arm-failure protection markers', () => {
  const armFailure = (reason) =>
    classifyMergeBlock({ armResult: { armed: false, reason } }).blockClass;

  it("AC-6: 'Base branch was modified. Review and try the merge again' is not human-required", () => {
    assert.equal(
      armFailure('Base branch was modified. Review and try the merge again'),
      'arm-failure',
    );
  });

  for (const reason of [
    'review required',
    'GraphQL: Approving review required (mergePullRequest)',
    'required_status_checks not satisfied',
    'protected branch hook declined',
    'branch protection rule refused the merge',
  ]) {
    it(`AC-6: '${reason}' is still branch-protection-human-required`, () => {
      assert.equal(armFailure(reason), 'branch-protection-human-required');
    });
  }
});
