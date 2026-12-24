/**
 * Unit coverage for the close path's check-rollup derivation.
 *
 * `failingChecksBlockMerge` is the required-vs-optional discriminator the
 * rollup itself cannot provide. The bug it exists to prevent: the
 * merge fail-fast treated ANY red check as terminal, so a red optional check
 * (or a CANCELLED superseded workflow run) flipped the Story to
 * `agent::blocked` while GitHub native auto-merge — which gates only on
 * REQUIRED checks — landed the PR anyway, leaving a merged-but-blocked strand
 * only an operator could unpick.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { recoveryOf } from '../../../.agents/scripts/lib/orchestration/block-class-recovery.js';
import { classifyMergeBlock } from '../../../.agents/scripts/lib/orchestration/merge-block-class.js';
import {
  decideMergeWaitFailFast,
  deriveChecksStatus,
  deriveRedHeadRuns,
  deriveRequiredRunEvidence,
  failingChecksBlockMerge,
  isPrMerged,
  parseWorkflowRunId,
  requiredCheckFailedBlocksMerge,
} from '../../../.agents/scripts/lib/orchestration/merge-poll.js';
import { readCheckGate } from '../../../.agents/scripts/lib/orchestration/required-checks.js';

const readEvidence = async (args) =>
  (await readCheckGate(args)).requiredRunEvidence;

describe('deriveChecksStatus', () => {
  it('reports failure for a red check regardless of whether it is required', () => {
    assert.equal(
      deriveChecksStatus([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      ]),
      'failure',
    );
  });

  it('counts a CANCELLED (e.g. superseded) run as a failure', () => {
    assert.equal(
      deriveChecksStatus([{ status: 'COMPLETED', conclusion: 'CANCELLED' }]),
      'failure',
    );
  });

  it('reports still-running while any check is incomplete', () => {
    assert.equal(
      deriveChecksStatus([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'IN_PROGRESS' },
      ]),
      'still-running',
    );
  });

  it('reports success when every check completed green', () => {
    assert.equal(
      deriveChecksStatus([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]),
      'success',
    );
  });

  it('reports unknown for an empty or non-array rollup (checks-less repo)', () => {
    assert.equal(deriveChecksStatus([]), 'unknown');
    assert.equal(deriveChecksStatus(undefined), 'unknown');
  });
});

describe('deriveChecksStatus — legacy StatusContext entries (Story #5383)', () => {
  // A StatusContext carries its verdict on `state` and has no `status`. The
  // shared classifier reads it, so the rollup reader and the `--required`
  // reader agree on what a legacy context means.
  it('reads a StatusContext verdict from `state`', () => {
    assert.equal(deriveChecksStatus([{ state: 'SUCCESS' }]), 'success');
    assert.equal(deriveChecksStatus([{ state: 'ERROR' }]), 'failure');
    assert.equal(deriveChecksStatus([{ state: 'PENDING' }]), 'still-running');
    assert.equal(deriveChecksStatus([{ state: 'EXPECTED' }]), 'still-running');
  });
});

describe('isPrMerged — the one merged predicate (Story #5383)', () => {
  it('is true on a MERGED state or a mergedAt stamp, false otherwise', () => {
    assert.equal(isPrMerged({ state: 'MERGED', mergedAt: null }), true);
    assert.equal(isPrMerged({ state: 'OPEN', mergedAt: '2026-01-01' }), true);
    assert.equal(isPrMerged({ state: 'OPEN', mergedAt: null }), false);
    // Closed without merging is not merged — and a closed ISSUE is not an
    // input at all.
    assert.equal(isPrMerged({ state: 'CLOSED', mergedAt: null }), false);
    assert.equal(isPrMerged(null), false);
    assert.equal(isPrMerged(undefined), false);
  });
});

describe('failingChecksBlockMerge', () => {
  it('is true for a red check GitHub reports as BLOCKED (a required check)', () => {
    assert.equal(
      failingChecksBlockMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
      }),
      true,
    );
  });

  it('is false for a red check on an UNSTABLE PR — mergeable with non-passing checks', () => {
    // The live bug: auto-merge lands this PR. Failing fast on it strands the
    // Story agent::blocked on a merged PR.
    assert.equal(
      failingChecksBlockMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'UNSTABLE',
      }),
      false,
    );
  });

  it('is false when the merge state is unknown or absent (degrade to waiting)', () => {
    assert.equal(failingChecksBlockMerge({ checksStatus: 'failure' }), false);
    assert.equal(
      failingChecksBlockMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'UNKNOWN',
      }),
      false,
    );
  });

  it('is false for a CLEAN or BEHIND PR carrying a red check', () => {
    for (const mergeStateStatus of ['CLEAN', 'BEHIND']) {
      assert.equal(
        failingChecksBlockMerge({ checksStatus: 'failure', mergeStateStatus }),
        false,
        `${mergeStateStatus} must not read as a required-check block`,
      );
    }
  });

  it('is false whenever the checks are not red, whatever the merge state', () => {
    for (const checksStatus of [
      'success',
      'pending',
      'still-running',
      'unknown',
      undefined,
    ]) {
      assert.equal(
        failingChecksBlockMerge({ checksStatus, mergeStateStatus: 'BLOCKED' }),
        false,
        `checksStatus=${checksStatus} is not a red check`,
      );
    }
  });

  it('is false for a missing probe', () => {
    assert.equal(failingChecksBlockMerge(undefined), false);
    assert.equal(failingChecksBlockMerge(null), false);
  });

  it('accepts a lowercase merge state (defensive against gh projection drift)', () => {
    assert.equal(
      failingChecksBlockMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'blocked',
      }),
      true,
    );
  });
});

describe('deriveRequiredRunEvidence (Story #4695)', () => {
  it('reports requiredRunFailed only for a genuine FAILURE/ERROR, not superseded noise', () => {
    // A cancelled superseded run and a timed-out run are the rollup noise the
    // aggregate `deriveChecksStatus` miscounts as failure — they are NOT a red
    // required check.
    assert.deepEqual(
      deriveRequiredRunEvidence([
        { status: 'COMPLETED', conclusion: 'CANCELLED' },
        { status: 'COMPLETED', conclusion: 'TIMED_OUT' },
        { status: 'COMPLETED', conclusion: 'SKIPPED' },
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
      ]),
      {
        requiredRunFailed: false,
        requiredRunInFlight: false,
      },
    );
    assert.deepEqual(
      deriveRequiredRunEvidence([
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      ]),
      {
        requiredRunFailed: true,
        requiredRunInFlight: false,
      },
    );
    assert.deepEqual(
      deriveRequiredRunEvidence([{ status: 'COMPLETED', conclusion: 'ERROR' }]),
      {
        requiredRunFailed: true,
        requiredRunInFlight: false,
      },
    );
  });

  it('reports requiredRunInFlight for a QUEUED / IN_PROGRESS CheckRun', () => {
    assert.deepEqual(
      deriveRequiredRunEvidence([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'QUEUED' },
      ]),
      {
        requiredRunFailed: false,
        requiredRunInFlight: true,
      },
    );
    assert.deepEqual(deriveRequiredRunEvidence([{ status: 'IN_PROGRESS' }]), {
      requiredRunFailed: false,
      requiredRunInFlight: true,
    });
  });

  it('pins the false-positive shape: a cancelled run beside a still-queued required run', () => {
    // Exactly the measured false positive — the aggregate reads `failure`, but
    // the head still has a run in flight and nothing genuinely failed.
    assert.deepEqual(
      deriveRequiredRunEvidence([
        { status: 'COMPLETED', conclusion: 'CANCELLED' },
        { status: 'QUEUED' },
      ]),
      {
        requiredRunFailed: false,
        requiredRunInFlight: true,
      },
    );
  });

  it('handles legacy StatusContext entries via their state field', () => {
    assert.deepEqual(deriveRequiredRunEvidence([{ state: 'PENDING' }]), {
      requiredRunFailed: false,
      requiredRunInFlight: true,
    });
    assert.deepEqual(deriveRequiredRunEvidence([{ state: 'FAILURE' }]), {
      requiredRunFailed: true,
      requiredRunInFlight: false,
    });
    assert.deepEqual(deriveRequiredRunEvidence([{ state: 'EXPECTED' }]), {
      requiredRunFailed: false,
      requiredRunInFlight: true,
    });
  });

  it('treats an entry with neither status nor state as settled and green', () => {
    assert.deepEqual(deriveRequiredRunEvidence([{}]), {
      requiredRunFailed: false,
      requiredRunInFlight: false,
    });
  });

  it('returns null for an empty or non-array rollup (evidence unavailable)', () => {
    assert.equal(deriveRequiredRunEvidence([]), null);
    assert.equal(deriveRequiredRunEvidence(undefined), null);
    assert.equal(deriveRequiredRunEvidence(null), null);
  });
});

describe('requiredCheckFailedBlocksMerge (Story #4695)', () => {
  const genuinelyRed = {
    checksStatus: 'failure',
    mergeStateStatus: 'BLOCKED',
    requiredRunEvidence: {
      requiredRunFailed: true,
      requiredRunInFlight: false,
    },
  };

  it('is true only when a required run failed with none in flight', () => {
    assert.equal(requiredCheckFailedBlocksMerge(genuinelyRed), true);
  });

  it('is false when a required run is still in flight (the false positive)', () => {
    assert.equal(
      requiredCheckFailedBlocksMerge({
        ...genuinelyRed,
        requiredRunEvidence: {
          requiredRunFailed: false,
          requiredRunInFlight: true,
        },
      }),
      false,
    );
    // Even a genuine failure alongside an in-flight run keeps polling — the
    // change never converts a real failure into a wait beyond one poll.
    assert.equal(
      requiredCheckFailedBlocksMerge({
        ...genuinelyRed,
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: true,
        },
      }),
      false,
    );
  });

  it('is false when the evidence is unavailable (older gh / API error)', () => {
    // The consecutive-probe fallback owns this path — a single evidence-free
    // failing snapshot must never fail-fast through this predicate.
    assert.equal(
      requiredCheckFailedBlocksMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
      }),
      false,
    );
    assert.equal(
      requiredCheckFailedBlocksMerge({
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
        requiredRunEvidence: null,
      }),
      false,
    );
  });

  it('is false when the raw rollup gate does not hold (UNSTABLE / not red)', () => {
    assert.equal(
      requiredCheckFailedBlocksMerge({
        ...genuinelyRed,
        mergeStateStatus: 'UNSTABLE',
      }),
      false,
    );
    assert.equal(
      requiredCheckFailedBlocksMerge({
        checksStatus: 'success',
        mergeStateStatus: 'BLOCKED',
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      }),
      false,
    );
  });

  it('is false for a missing probe', () => {
    assert.equal(requiredCheckFailedBlocksMerge(undefined), false);
    assert.equal(requiredCheckFailedBlocksMerge(null), false);
  });

  it('declines the verdict when a required review is missing (Story #4710)', () => {
    // The rollup cannot prove the red run is REQUIRED, and REVIEW_REQUIRED
    // already explains the BLOCKED merge state — classification must fall
    // through to the human-required branch, not claim checks-failed.
    assert.equal(
      requiredCheckFailedBlocksMerge({
        ...genuinelyRed,
        reviewDecision: 'REVIEW_REQUIRED',
      }),
      false,
    );
    assert.equal(
      requiredCheckFailedBlocksMerge({
        ...genuinelyRed,
        reviewDecision: 'APPROVED',
      }),
      true,
    );
  });
});

describe('decideMergeWaitFailFast (Story #4710)', () => {
  const redBlockedProbe = {
    state: 'OPEN',
    checksStatus: 'failure',
    mergeStateStatus: 'BLOCKED',
  };

  it('fails fast on per-run evidence of a genuinely red run with none in flight', () => {
    const decision = decideMergeWaitFailFast({
      probe: {
        ...redBlockedProbe,
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      },
      consecutiveRequiredFailSnapshots: 0,
    });
    assert.equal(decision.failFast, true);
    assert.equal(decision.evidencePath, 'per-run');
    assert.equal(decision.prProbe.evidencePath, 'per-run');
    assert.equal(decision.consecutiveRequiredFailSnapshots, 0);
  });

  it('keeps polling while a required run is still in flight (evidence-bearing)', () => {
    const decision = decideMergeWaitFailFast({
      probe: {
        ...redBlockedProbe,
        requiredRunEvidence: {
          requiredRunFailed: false,
          requiredRunInFlight: true,
        },
      },
      consecutiveRequiredFailSnapshots: 1,
    });
    assert.equal(decision.failFast, false);
    assert.equal(
      decision.consecutiveRequiredFailSnapshots,
      0,
      'an evidence-bearing probe resets the evidence-free counter',
    );
  });

  it('without evidence, requires two consecutive failing probes before fail-fast', () => {
    const first = decideMergeWaitFailFast({
      probe: redBlockedProbe,
      consecutiveRequiredFailSnapshots: 0,
    });
    assert.equal(first.failFast, false);
    assert.equal(first.consecutiveRequiredFailSnapshots, 1);

    const second = decideMergeWaitFailFast({
      probe: redBlockedProbe,
      consecutiveRequiredFailSnapshots: first.consecutiveRequiredFailSnapshots,
    });
    assert.equal(second.failFast, true);
    assert.equal(second.evidencePath, 'consecutive-probe');
    // The decided verdict is carried forward; the probe is the
    // observed one, never stamped with invented evidence to steer the
    // classifier into agreeing.
    assert.equal(second.blockClass, 'checks-failed');
    assert.match(second.reason, /evidence=consecutive-probe/);
    assert.equal(second.prProbe.requiredRunEvidence, undefined);
    assert.equal(second.prProbe.evidencePath, 'consecutive-probe');
  });

  it('carries the per-run verdict with the same class and wording the classifier uses', () => {
    const probe = {
      ...redBlockedProbe,
      requiredRunEvidence: {
        requiredRunFailed: true,
        requiredRunInFlight: false,
      },
    };
    const decision = decideMergeWaitFailFast({
      probe,
      consecutiveRequiredFailSnapshots: 0,
    });
    const classified = classifyMergeBlock({ prProbe: decision.prProbe });
    assert.equal(decision.blockClass, classified.blockClass);
    assert.equal(decision.reason, classified.reason);
  });

  it('resets the counter on any non-failing probe', () => {
    const decision = decideMergeWaitFailFast({
      probe: { state: 'OPEN', checksStatus: 'still-running' },
      consecutiveRequiredFailSnapshots: 1,
    });
    assert.equal(decision.failFast, false);
    assert.equal(decision.consecutiveRequiredFailSnapshots, 0);
  });

  it('never fail-fasts while a required review is missing — either path', () => {
    const perRun = decideMergeWaitFailFast({
      probe: {
        ...redBlockedProbe,
        reviewDecision: 'REVIEW_REQUIRED',
        requiredRunEvidence: {
          requiredRunFailed: true,
          requiredRunInFlight: false,
        },
      },
      consecutiveRequiredFailSnapshots: 0,
    });
    assert.equal(perRun.failFast, false);
    // Consecutive-probe path: even the second evidence-free failing probe
    // must not claim checks-failed while REVIEW_REQUIRED explains the block.
    const consecutive = decideMergeWaitFailFast({
      probe: { ...redBlockedProbe, reviewDecision: 'REVIEW_REQUIRED' },
      consecutiveRequiredFailSnapshots: 1,
    });
    assert.equal(consecutive.failFast, false);
  });
});

//
// GitHub native auto-merge waits on REQUIRED contexts only, so a red
// NON-required gate is merged straight past. `mergeStateStatus` is the
// discriminator: BLOCKED means the red run gates the merge (already covered
// above); UNSTABLE means "mergeable with non-passing commit status" — the red
// run is advisory and only mandrel can stop the landing.

describe('deriveRedHeadRuns', () => {
  it('names each genuinely red run, from CheckRun name or StatusContext context', () => {
    assert.deepEqual(
      deriveRedHeadRuns([
        { name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
        {
          name: 'Bundle-size ratchet',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
        },
        { context: 'legacy/lint', state: 'ERROR' },
      ]),
      [
        { name: 'Bundle-size ratchet', conclusion: 'FAILURE' },
        { name: 'legacy/lint', conclusion: 'ERROR' },
      ],
    );
  });

  it('excludes the superseded / sibling-invalidated conclusions (the #4695 trap)', () => {
    assert.deepEqual(
      deriveRedHeadRuns([
        { name: 'a', status: 'COMPLETED', conclusion: 'CANCELLED' },
        { name: 'b', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
        { name: 'c', status: 'COMPLETED', conclusion: 'SKIPPED' },
      ]),
      [],
    );
  });

  it('returns [] for an absent or empty rollup', () => {
    assert.deepEqual(deriveRedHeadRuns(undefined), []);
    assert.deepEqual(deriveRedHeadRuns([]), []);
  });

  it('keeps an unnamed red run, with a null name', () => {
    assert.deepEqual(
      deriveRedHeadRuns([{ status: 'COMPLETED', conclusion: 'FAILURE' }]),
      [{ name: null, conclusion: 'FAILURE' }],
    );
  });
});

describe('deriveRedHeadRuns — the workflow run id', () => {
  it('carries it when the link names one, and nothing else', () => {
    assert.deepEqual(
      deriveRedHeadRuns([
        {
          name: 'a11y scan',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          completedAt: '2026-09-10T10:00:00Z',
          detailsUrl:
            'https://github.com/o/r/actions/runs/1234567890/job/99887766',
        },
      ]),
      [
        {
          name: 'a11y scan',
          conclusion: 'FAILURE',
          runId: 1234567890,
        },
      ],
    );
  });

  it('omits it for an entry with no link', () => {
    assert.deepEqual(
      deriveRedHeadRuns([{ name: 'lint', conclusion: 'FAILURE' }]),
      [{ name: 'lint', conclusion: 'FAILURE' }],
    );
  });
});

describe('parseWorkflowRunId', () => {
  it('reads the run id out of an Actions detailsUrl', () => {
    assert.equal(
      parseWorkflowRunId('https://github.com/o/r/actions/runs/42/job/7'),
      42,
    );
  });

  it('returns null for a non-Actions or absent url', () => {
    assert.equal(parseWorkflowRunId('https://example.com/build/7'), null);
    assert.equal(parseWorkflowRunId(undefined), null);
  });

  it('returns null for a run id of zero — there is nothing to re-run', () => {
    assert.equal(
      parseWorkflowRunId('https://github.com/o/r/actions/runs/0/job/7'),
      null,
    );
  });
});

describe('GitHub required-check attribution (Story #5415)', () => {
  const required = new Set(['lint', 'test']);
  const gated = async (rollup, names) => {
    const checksStatus = deriveChecksStatus(rollup);
    return {
      checksStatus,
      mergeStateStatus: 'BLOCKED',
      requiredRunEvidence: await readEvidence({
        view: {
          id: 'PR_x',
          headRefOid: 'h',
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: rollup,
        },
        checksStatus,
        prNumber: 1,
        gh: {},
        readFn: async () => names,
      }),
    };
  };
  const failFast = (probe) =>
    decideMergeWaitFailFast({ probe, consecutiveRequiredFailSnapshots: 0 })
      .failFast;
  const blockClass = (probe) =>
    classifyMergeBlock({ prProbe: probe }).blockClass;

  it('AC-1: a red required check fails fast while an unrelated required check runs', async () => {
    const probe = await gated(
      [
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'test', status: 'IN_PROGRESS' },
        { name: 'e2e', status: 'QUEUED' },
      ],
      required,
    );
    assert.deepEqual(probe.requiredRunEvidence, {
      requiredRunFailed: true,
      requiredRunInFlight: false,
      requiredRunInfraConclusion: null,
      runInFlight: true,
      attribution: 'github',
    });
    assert.equal(failFast(probe), true);
    assert.equal(blockClass(probe), 'checks-failed');
  });

  it('AC-2: a red non-required check alone never fails fast', async () => {
    for (const rollup of [
      [
        { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
      [
        { name: 'test', status: 'IN_PROGRESS' },
        { context: 'e2e', state: 'FAILURE' },
      ],
    ]) {
      const probe = await gated(rollup, required);
      assert.equal(probe.requiredRunEvidence.requiredRunFailed, false);
      assert.equal(failFast(probe), false);
      assert.notEqual(blockClass(probe), 'checks-failed');
    }
  });

  it('AC-3: a re-run of the failed required check in flight keeps polling', async () => {
    const probe = await gated(
      [
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'lint', status: 'QUEUED' },
      ],
      required,
    );
    assert.equal(probe.requiredRunEvidence.requiredRunInFlight, true);
    assert.equal(failFast(probe), false);
    assert.notEqual(blockClass(probe), 'checks-failed');
  });

  it('AC-4: without attribution the unscoped rule applies (red and nothing in flight)', async () => {
    const running = await gated(
      [
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'test', status: 'IN_PROGRESS' },
      ],
      null,
    );
    assert.deepEqual(running.requiredRunEvidence, {
      requiredRunFailed: true,
      requiredRunInFlight: true,
      requiredRunInfraConclusion: null,
    });
    assert.equal(failFast(running), false);
    const settled = await gated(
      [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }],
      null,
    );
    assert.equal(failFast(settled), true);
  });

  it('skips the attribution read when no red gates the merge', async () => {
    let calls = 0;
    const evidence = await readEvidence({
      view: {
        mergeStateStatus: 'CLEAN',
        statusCheckRollup: [{ status: 'IN_PROGRESS' }],
      },
      checksStatus: 'still-running',
      prNumber: 1,
      gh: {},
      readFn: async () => {
        calls += 1;
        return new Set();
      },
    });
    assert.equal(calls, 0);
    assert.equal(evidence.requiredRunInFlight, true);
  });
});

describe('required-check GraphQL read (Story #5415)', () => {
  const rollup = [
    { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
    { name: 'e2e', status: 'IN_PROGRESS' },
  ];
  const read = (gh, id = 'PR_a', headRefOid = 'sha1') =>
    readEvidence({
      view: {
        id,
        headRefOid,
        mergeStateStatus: 'BLOCKED',
        statusCheckRollup: rollup,
      },
      checksStatus: 'failure',
      prNumber: 7,
      gh,
    });
  const response = (nodes) =>
    JSON.stringify({
      data: {
        node: {
          commits: {
            nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }],
          },
        },
      },
    });

  it('attributes CheckRun and StatusContext names, read once per head', async () => {
    let calls = 0;
    const gh = {
      api: async ({ body }) => {
        calls += 1;
        assert.equal(body.variables.n, 7);
        return response([
          { name: 'lint', isRequired: true },
          { name: 'e2e', isRequired: false },
          { context: 'ci/legacy', isRequired: true },
        ]);
      },
    };
    const evidence = await read(gh);
    assert.equal(evidence.attribution, 'github');
    assert.equal(evidence.requiredRunFailed, true);
    assert.equal(evidence.requiredRunInFlight, false);
    await read(gh);
    assert.equal(calls, 1);
  });

  it('falls back to the unscoped rule on a failed read, GraphQL errors, or missing ids', async () => {
    const unscoped = {
      requiredRunFailed: true,
      requiredRunInFlight: true,
      requiredRunInfraConclusion: null,
    };
    const failing = {
      api: async () => {
        throw new Error('HTTP 403');
      },
    };
    assert.deepEqual(await read(failing, 'PR_b'), unscoped);
    const errors = {
      api: async () => JSON.stringify({ errors: [{ message: 'x' }] }),
    };
    assert.deepEqual(await read(errors, 'PR_c'), unscoped);
    const empty = {
      api: async () => JSON.stringify({ data: { node: null } }),
    };
    assert.deepEqual(await read(empty, 'PR_d'), unscoped);
    assert.deepEqual(await read(failing, ''), unscoped);
  });
});

describe('decideMergeWaitFailFast — settled infrastructure conclusion', () => {
  const REQUIRED = new Set(['Windows Smoke']);

  async function probeOf(rollup, names = REQUIRED) {
    const view = {
      id: 'PR_1',
      headRefOid: 'abc',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: rollup,
    };
    const checksStatus = deriveChecksStatus(rollup);
    return {
      checksStatus,
      mergeStateStatus: 'BLOCKED',
      requiredRunEvidence: await readEvidence({
        view,
        checksStatus,
        prNumber: 1,
        gh: {},
        readFn: async () => names,
      }),
    };
  }

  function twoProbes(probe) {
    const first = decideMergeWaitFailFast({
      probe,
      consecutiveRequiredFailSnapshots: 0,
    });
    const second = decideMergeWaitFailFast({
      probe,
      consecutiveRequiredFailSnapshots: first.consecutiveRequiredFailSnapshots,
    });
    return { first, second };
  }

  for (const conclusion of ['TIMED_OUT', 'STARTUP_FAILURE', 'CANCELLED']) {
    it(`AC-1: a required run settled ${conclusion} fails fast on the confirming probe, recovery agent`, async () => {
      const probe = await probeOf([
        { name: 'Windows Smoke', status: 'COMPLETED', conclusion },
        { name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ]);
      const { first, second } = twoProbes(probe);
      assert.equal(first.failFast, false, 'one probe never decides');
      assert.equal(second.failFast, true);
      assert.equal(second.blockClass, 'checks-failed');
      assert.equal(recoveryOf(second.blockClass), 'agent');
      assert.match(second.reason, new RegExp(conclusion));
    });
  }

  it('AC-1: the unattributed rule reads the same settled conclusion', async () => {
    const probe = await probeOf(
      [{ name: 'Windows Smoke', status: 'COMPLETED', conclusion: 'TIMED_OUT' }],
      null,
    );
    const { second } = twoProbes(probe);
    assert.equal(second.blockClass, 'checks-failed');
    assert.match(second.reason, /TIMED_OUT/);
  });

  it('the unattributed rule keeps polling while any run is in flight', async () => {
    const probe = await probeOf(
      [
        { status: 'COMPLETED', conclusion: 'CANCELLED' },
        { name: 'Windows Smoke', status: 'QUEUED' },
      ],
      null,
    );
    assert.equal(probe.requiredRunEvidence.requiredRunInfraConclusion, null);
    assert.equal(twoProbes(probe).second.failFast, false);
  });

  it('AC-2: the same conclusion with a run of that check in flight keeps polling', async () => {
    const probe = await probeOf([
      {
        name: 'Windows Smoke',
        status: 'COMPLETED',
        conclusion: 'TIMED_OUT',
        completedAt: '2026-12-01T10:00:00Z',
      },
      { name: 'Windows Smoke', status: 'IN_PROGRESS', conclusion: '' },
    ]);
    const { second } = twoProbes(probe);
    assert.equal(second.failFast, false);
    assert.equal(second.consecutiveRequiredFailSnapshots, 0);
  });

  it('a later superseding run masks an earlier cancelled one', async () => {
    const probe = await probeOf([
      {
        name: 'Windows Smoke',
        status: 'COMPLETED',
        conclusion: 'CANCELLED',
        completedAt: '2026-12-01T10:00:00Z',
      },
      {
        name: 'Windows Smoke',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-12-01T10:05:00Z',
      },
      { name: 'Advisory', status: 'COMPLETED', conclusion: 'FAILURE' },
    ]);
    assert.equal(twoProbes(probe).second.failFast, false);
  });

  it('a non-required run settled TIMED_OUT never fails fast', async () => {
    const probe = await probeOf([
      { name: 'Advisory', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
    ]);
    assert.equal(twoProbes(probe).second.failFast, false);
  });

  it('AC-3: a required check concluding ACTION_REQUIRED is not checks-failed', async () => {
    const probe = await probeOf([
      {
        name: 'Windows Smoke',
        status: 'COMPLETED',
        conclusion: 'ACTION_REQUIRED',
      },
    ]);
    const { second } = twoProbes(probe);
    assert.equal(second.failFast, false);
    assert.notEqual(second.blockClass, 'checks-failed');
  });

  it('a pending review still owns BLOCKED over a settled infrastructure conclusion', async () => {
    const probe = {
      ...(await probeOf([
        { name: 'Windows Smoke', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
      ])),
      reviewDecision: 'REVIEW_REQUIRED',
    };
    assert.equal(twoProbes(probe).second.failFast, false);
  });
});
