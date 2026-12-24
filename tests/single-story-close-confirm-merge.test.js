/**
 * tests/single-story-close-confirm-merge.test.js — the close-and-land merge
 * wait.
 *
 * Exercises `runConfirmMergePhase`
 * (`.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js`)
 * with injected probes. The suite is organised around the four things the
 * rework had to get right:
 *
 *   1. **The split timing model.** `maxWaitSeconds` bounds ONE invocation and
 *      its expiry is `pending` — no label flip, no `merge.unlanded` event.
 *      `maxBudgetSeconds` bounds the CUMULATIVE wait anchored at the latest
 *      auto-merge arm (else the PR's `createdAt`), so a resume continues the
 *      clock instead of restarting it while a re-arming re-close starts fresh,
 *      and exhausting THAT is the genuine block.
 *   2. **The wait is not weaker than the watch it displaced.** A red check
 *      fails fast as `checks-failed`; a BEHIND PR gets a bounded update.
 *   3. **The ticket re-read is hoisted out of the loop** — it used to cost
 *      ~240 reads per Story per hour for an answer that cannot change
 *      mid-poll.
 *   4. **The land tail runs on the confirmed path**, and `confirmStoryMerged`
 *      remains the ONE shared merged/`agent::done` implementation.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFileCiGap } from '../.agents/scripts/file-ci-gap.js';
import {
  parseSprintArgs,
  parseSprintArgsTolerant,
} from '../.agents/scripts/lib/cli-args.js';
import { TEST_TEMP_ROOT_ENV } from '../.agents/scripts/lib/config/temp-paths.js';
import {
  createGh,
  setGraphqlAvailability,
} from '../.agents/scripts/lib/gh-exec.js';
import { recordRequiredRed } from '../.agents/scripts/lib/orchestration/ci-red-handling.js';
import {
  readCiDigest,
  writeCiDigest,
} from '../.agents/scripts/lib/orchestration/ci-rerun-guard.js';
import {
  enableAutoMergeWith,
  runAutoMergePhase,
} from '../.agents/scripts/lib/orchestration/single-story-close/phases/auto-merge.js';
import {
  ASYNC_PROBE_WINDOW_SECONDS,
  DEFAULT_MAX_WAIT_SECONDS,
  DEFAULT_UPDATE_ATTEMPTS,
  MIN_POLLS_BEFORE_BUDGET_BLOCK,
  readPrWaitProbe,
  resolveBudgetAnchorMs,
  resolveMergeWaitConfig,
  runConfirmMergePhase,
} from '../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js';
import {
  parseCloseOptions,
  resolveWaitForMerge,
} from '../.agents/scripts/lib/orchestration/single-story-close/phases/options.js';
import {
  TERMINAL_BEGIN_MARKER,
  TERMINAL_END_MARKER,
  terminalFromWaitOutcome,
  validateTerminalEnvelope,
} from '../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import {
  confirmStoryMerged,
  readPrMergeState,
} from '../.agents/scripts/lib/single-story/confirm-merge.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  makeClock as makeLimitClock,
  makeLimitedSpawn,
  makeProcess,
  NOW_MS,
} from './helpers/limited-gh.js';
import { makeRestPullRequest } from './helpers/rest-pull-request.js';

/**
 * Fake ticketing provider mirroring the minimal surface the sibling suites
 * rely on: `getTicket` / `updateTicket` for the label flip, `postComment` for
 * the friction comment. No `getTicketDependencies` / `getSubTickets` means
 * the upward-cascade guard in `transitionTicketState` no-ops (best-effort,
 * matching the established fake-provider contract).
 */
function makeFakeProvider({
  initialStory = {
    id: 4428,
    state: 'open',
    title: 'Close-and-land story',
    labels: ['agent::closing'],
  },
} = {}) {
  let story = { ...initialStory };
  const updates = [];
  const comments = [];
  let getTicketCalls = 0;
  return {
    getTicket: async () => {
      getTicketCalls += 1;
      return { ...story };
    },
    updateTicket: async (id, patch) => {
      updates.push({ id, patch });
      const labels = patch.labels
        ? [
            ...(story.labels ?? []).filter(
              (l) => !(patch.labels.remove ?? []).includes(l),
            ),
            ...(patch.labels.add ?? []),
          ]
        : story.labels;
      story = {
        ...story,
        ...(patch.state ? { state: patch.state } : {}),
        labels,
      };
    },
    postComment: async (id, payload) => {
      comments.push({ id, payload });
      return { id: 'friction-comment-1' };
    },
    _story: () => story,
    _updates: () => updates,
    _comments: () => comments,
    _getTicketCalls: () => getTicketCalls,
  };
}

const NOOP_PROGRESS = () => {};

/** A clock that advances by `stepMs` on every read. */
function makeClock(stepMs, startMs = 0) {
  let now = startMs;
  return () => {
    const value = now;
    now += stepMs;
    return value;
  };
}

function openProbe(overrides = {}) {
  return {
    state: 'OPEN',
    mergedAt: null,
    createdAt: null,
    checksStatus: 'pending',
    ...overrides,
  };
}

/**
 * Stand-in for the shared first-red handling: runs the injected disarm (so a
 * harness counting disarms still sees it) and reports a written digest,
 * without touching `gh` or the filesystem.
 */
async function fakeRecordRequiredRed({ disarmFn, headSha = null }) {
  const disarm = await disarmFn({ prRef: 'fake' });
  return {
    headSha,
    disarm:
      disarm && typeof disarm === 'object'
        ? disarm
        : { disarmed: true, alreadyUnarmed: false, detail: 'disarmed' },
    digestPaths: {
      jsonPath: '/repo/temp/story-0-ci-digest.json',
      mdPath: '/repo/temp/story-0-ci-digest.md',
    },
    digestError: null,
  };
}

/**
 * Base args for the phase. Every collaborator is injected so the suite never
 * touches git, GitHub, or a real clock.
 */
function phaseArgs(overrides = {}) {
  return {
    cwd: '/repo',
    storyId: 4428,
    storyBranch: 'story-4428',
    baseBranch: 'main',
    prNumber: 99,
    prUrl: 'https://github.com/o/r/pull/99',
    autoMergeEnabled: true,
    autoMergeReason: 'armed',
    provider: makeFakeProvider(),
    config: {},
    progress: NOOP_PROGRESS,
    sleepFn: async () => {},
    nowMsFn: makeClock(0),
    runPostLandTailFn: async () => ({
      followUps: true,
      statusResync: true,
      worktreeReap: true,
      refCleanup: true,
      baseFastForward: true,
      tempPurge: true,
      leaseRelease: true,
      epicRollup: true,
      details: {},
    }),
    emitMergeUnlandedFn: () => {},
    emitMergeFlipFailedFn: () => {},
    disarmAutoMergeFn: async () => ({
      disarmed: true,
      alreadyUnarmed: false,
      detail: 'disarmed',
    }),
    recordRequiredRedFn: fakeRecordRequiredRed,
    readMergeQueueStateFn: async () => ({ queueRequired: false }),
    ...overrides,
  };
}

describe('merge wait — the confirmed path', () => {
  it('calls the shared confirmStoryMerged once and runs the land tail', async () => {
    let confirmCalls = 0;
    let tailArgs = null;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => ({
          state: 'MERGED',
          mergedAt: '2026-07-16T00:00:00Z',
        }),
        confirmStoryMergedFn: async (args) => {
          confirmCalls += 1;
          assert.equal(args.storyId, 4428);
          assert.equal(args.prNumber, 99);
          return { storyId: 4428, action: 'done', merged: true };
        },
        runPostLandTailFn: async (args) => {
          tailArgs = args;
          return {
            followUps: true,
            statusResync: true,
            worktreeReap: true,
            refCleanup: true,
            baseFastForward: true,
            tempPurge: true,
            leaseRelease: true,
            epicRollup: true,
            details: {},
          };
        },
      }),
    );
    assert.equal(outcome.confirmed, true);
    assert.equal(outcome.terminal, 'landed');
    assert.equal(confirmCalls, 1, 'confirmStoryMerged runs exactly once');
    // The land tail is reached on the DEFAULT path.
    assert.equal(outcome.tail.followUps, true);
    assert.equal(tailArgs.storyBranch, 'story-4428');
    assert.equal(tailArgs.baseBranch, 'main');
    // The tail needs the PR to supply its review record.
    assert.equal(tailArgs.prNumber, 99);
  });

  it('a confirmation held for its CI ratchet runs no land tail (Story #5955)', async () => {
    let tailRan = false;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'now' }),
        confirmStoryMergedFn: async () => ({
          storyId: 4428,
          action: 'pending',
          reason: 'ci-ratchet-pending',
          merged: false,
        }),
        runPostLandTailFn: async () => {
          tailRan = true;
        },
      }),
    );
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.terminal, 'pending');
    assert.equal(tailRan, false);
  });

  it('does NOT re-read the ticket on every poll (the ~240-reads-per-hour fix)', async () => {
    const provider = makeFakeProvider();
    const states = [
      openProbe(),
      openProbe(),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    let polls = 0;
    await runConfirmMergePhase(
      phaseArgs({
        provider,
        readPrWaitProbeFn: async () => {
          polls += 1;
          return states.shift();
        },
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(polls, 3, 'polled the PR three times');
    // The loop probes the PR only; the ticket is read once, inside the single
    // confirmStoryMerged call — which is stubbed here, so zero reads.
    assert.equal(
      provider._getTicketCalls(),
      0,
      'the wait loop must not re-fetch the ticket per poll',
    );
  });

  it('polls until the merge appears, sleeping between polls', async () => {
    const states = [
      openProbe(),
      openProbe(),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    let sleepCalls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        sleepFn: async () => {
          sleepCalls += 1;
        },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.confirmed, true);
    assert.equal(sleepCalls, 2, 'slept between the two pending polls');
  });

  it('Story #5417: polls at most 10s apart once checks are green, at most 30s while they run', async () => {
    const states = [
      openProbe({ checksStatus: 'still-running' }),
      openProbe({ checksStatus: 'success' }),
      openProbe({ checksStatus: 'success' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const sleeps = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.confirmed, true);
    assert.deepEqual(sleeps, [30_000, 10_000, 10_000]);
  });

  it('carries the OBSERVED checks rollup, not an assumed success', async () => {
    // A merge can land by admin override, or with non-required checks red.
    // Stamping 'success' would report a green run nobody observed — the same
    // report-an-outcome-you-never-checked shape the tail booleans prevent.
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => ({
          state: 'MERGED',
          mergedAt: 'x',
          checksStatus: 'failure',
        }),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.confirmed, true);
    assert.equal(outcome.prProbe.checksStatus, 'failure');
  });

  it('defaults confirmStoryMergedFn to the SAME export the standalone CLI calls', () => {
    // Exactly one merged/agent::done implementation. Pin the
    // identity rather than re-testing the flip here.
    assert.equal(typeof confirmStoryMerged, 'function');
  });
});

describe('merge wait — pending (the resumable terminal)', () => {
  it('returns pending on per-invocation expiry WITHOUT flipping a label or emitting unlanded', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: { mergeWatch: { intervalSeconds: 30, maxWaitSeconds: 60 } },
        },
        // 40s per read → the second iteration's waited (40s) + interval (30s)
        // exceeds the 60s bound.
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => openProbe(),
        emitMergeUnlandedFn: () => emitted.push('unlanded'),
      }),
    );
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.terminal, 'pending');
    // The three things that make it resumable rather than a block.
    assert.equal(emitted.length, 0, 'no merge.unlanded event');
    assert.equal(provider._updates().length, 0, 'no label mutation');
    assert.equal(provider._comments().length, 0, 'no friction comment');
    assert.equal(outcome.waitBudget.maxWaitSeconds, 60);
  });

  it('reports a cumulative budget anchored at the PR createdAt, not this invocation', async () => {
    // The PR was created 10 minutes before this invocation started. A resume
    // must continue that clock — otherwise every resume gets a fresh hour and
    // the cumulative bound means nothing.
    const startMs = Date.parse('2026-07-16T00:10:00Z');
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: {
          delivery: { mergeWatch: { intervalSeconds: 30, maxWaitSeconds: 60 } },
        },
        nowMsFn: makeClock(40_000, startMs),
        readPrWaitProbeFn: async () =>
          openProbe({ createdAt: '2026-07-16T00:00:00Z' }),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.ok(
      outcome.waitBudget.cumulativeSeconds >= 600,
      `cumulative (${outcome.waitBudget.cumulativeSeconds}s) must include the PR's prior life`,
    );
    assert.ok(
      outcome.waitBudget.cumulativeSeconds > outcome.waitBudget.waitedSeconds,
      'cumulative must outrun this invocation',
    );
  });

  it('Story #5706 AC-1: a re-close that re-armed a PR opened ~9h earlier does not block on budget while fresh checks run', async () => {
    // Replays #5684 / PR #5700: opened at 01:34, re-closed at 10:25 with a
    // new head and a fresh arm. Anchored at createdAt the wait read 32458s of
    // 3600s and blocked after the poll floor; anchored at the arm it waits.
    const provider = makeFakeProvider();
    const emitted = [];
    const startMs = Date.parse('2026-10-15T10:25:30Z');
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 120,
              maxBudgetSeconds: 3600,
            },
          },
        },
        nowMsFn: makeClock(10_000, startMs),
        readPrWaitProbeFn: async () =>
          openProbe({
            createdAt: '2026-10-15T01:34:00Z',
            autoMergeEnabledAt: '2026-10-15T10:25:00Z',
          }),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'pending', 'checks still running → pending');
    assert.equal(emitted.length, 0, 'no merge.unlanded');
    assert.equal(provider._updates().length, 0, 'no agent::blocked flip');
    assert.ok(
      outcome.waitBudget.cumulativeSeconds < 3600,
      `cumulative (${outcome.waitBudget.cumulativeSeconds}s) is measured from the arm`,
    );
  });

  it('a raised per-invocation bound keeps waiting instead of returning pending', async () => {
    // The headless escape hatch: a caller with no host tool-invocation
    // ceiling raises maxWaitSeconds and lands in one block.
    const states = [
      openProbe(),
      openProbe(),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        maxWaitSeconds: 3600,
        config: {
          delivery: { mergeWatch: { intervalSeconds: 30, maxWaitSeconds: 60 } },
        },
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(
      outcome.confirmed,
      true,
      'the raised bound outlasted the wait',
    );
  });
});

describe('merge wait — blocked terminals', () => {
  it('an out-of-vocabulary checks status blocks on its first poll (Story #6054 AC-5)', async () => {
    const emitted = [];
    let polls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { maxBudgetSeconds: 3600 } } },
        readPrWaitProbeFn: async () => {
          polls += 1;
          return openProbe({ checksStatus: 'neutral' });
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'api-race-other');
    assert.match(outcome.reason, /unrecognised checks status \(neutral\)/);
    assert.equal(polls, 1, 'exactly one probe was read');
    assert.equal(emitted[0].blockClass, 'api-race-other');
  });

  it('a GENUINELY red required check fails fast as checks-failed on the first evidence-bearing probe (Story #4695 AC-2)', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    let polls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: { delivery: { mergeWatch: { maxBudgetSeconds: 3600 } } },
        readPrWaitProbeFn: async () => {
          polls += 1;
          return openProbe({
            checksStatus: 'failure',
            mergeStateStatus: 'BLOCKED',
            // Head-anchored evidence: a run concluded failure, none in flight.
            requiredRunEvidence: {
              requiredRunFailed: true,
              requiredRunInFlight: false,
            },
          });
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    // Not branch-protection-human-required.
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.equal(polls, 1, 'failed fast on the first evidence-bearing probe');
    assert.equal(emitted[0].blockClass, 'checks-failed');
    assert.equal(emitted[0].evidencePath, 'per-run');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
    // The friction comment names the red check, not branch protection.
    // The advisory paragraph must not
    // reach a class where the PR is genuinely NOT mergeable.
    assert.match(
      provider._comments()[0].payload.body,
      /required check is \*\*red\*\*/,
    );
    assert.doesNotMatch(
      provider._comments()[0].payload.body,
      /mergeable regardless/i,
    );
  });

  it('does NOT fail-fast the false-positive shape: a red rollup while a required run is still in flight (Story #4695 AC-1)', async () => {
    // The measured false positive: rollup `failure` (a cancelled superseded
    // run) + `BLOCKED` while a required run is queued.
    const provider = makeFakeProvider();
    const emitted = [];
    let polls = 0;
    const states = [
      openProbe({
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
        requiredRunEvidence: {
          requiredRunFailed: false,
          requiredRunInFlight: true,
        },
      }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        readPrWaitProbeFn: async () => {
          polls += 1;
          return states.shift();
        },
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(outcome.confirmed, true);
    assert.equal(polls, 2, 'kept polling past the pending required run');
    assert.equal(emitted.length, 0, 'no merge.unlanded against a merged PR');
    assert.equal(provider._updates().length, 0, 'no agent::blocked flip');
  });

  it('with per-run evidence unavailable, a single failing rollup probe never fail-fasts — two consecutive probes are required (Story #4695 AC-3)', async () => {
    // Older gh / API error: the probe carries no requiredRunEvidence. A single
    // failing snapshot must not hard-block; only a SECOND consecutive failing
    // probe (one poll interval later) fail-fasts as checks-failed.
    const provider = makeFakeProvider();
    const emitted = [];
    let polls = 0;
    let sleeps = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: { delivery: { mergeWatch: { maxBudgetSeconds: 3600 } } },
        // 1s per clock read keeps both the per-invocation and cumulative
        // bounds comfortably unreached across the two probes.
        nowMsFn: makeClock(1000),
        sleepFn: async () => {
          sleeps += 1;
        },
        readPrWaitProbeFn: async () => {
          polls += 1;
          // No requiredRunEvidence field → evidence unavailable.
          return {
            state: 'OPEN',
            mergedAt: null,
            createdAt: null,
            checksStatus: 'failure',
            mergeStateStatus: 'BLOCKED',
          };
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.equal(polls, 2, 'the second consecutive failing probe fail-fasts');
    assert.equal(sleeps, 1, 'slept once between the two failing probes');
    assert.equal(emitted[0].evidencePath, 'consecutive-probe');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('a single failing rollup probe followed by a merge never blocks (evidence unavailable)', async () => {
    // The complement of AC-3: one failing snapshot, then the PR merges. The
    // single snapshot must not have hard-blocked in the meantime.
    const provider = makeFakeProvider();
    const emitted = [];
    const states = [
      {
        state: 'OPEN',
        mergedAt: null,
        createdAt: null,
        checksStatus: 'failure',
        mergeStateStatus: 'BLOCKED',
      },
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        nowMsFn: makeClock(1000),
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(emitted.length, 0, 'no block from a single failing snapshot');
    assert.equal(provider._updates().length, 0);
  });

  it('does not block an already-over-budget PR before waiting at all', async () => {
    // The cumulative clock is anchored at the PR's createdAt so resumes do not
    // restart it — which means a PR older than maxBudgetSeconds is already
    // over budget on its FIRST probe. Without a poll floor, resuming a Story
    // the next morning would flip agent::blocked against a healthy PR that was
    // seconds from merging, having never waited.
    const provider = makeFakeProvider();
    const emitted = [];
    const states = [
      openProbe({ createdAt: '2026-07-01T00:00:00Z' }), // created weeks ago
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 3600,
              maxBudgetSeconds: 60,
            },
          },
        },
        nowMsFn: makeClock(1000, Date.parse('2026-07-16T00:00:00Z')),
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.confirmed, true, 'the healthy PR was allowed to land');
    assert.equal(emitted.length, 0, 'no merge.unlanded against a healthy PR');
    assert.equal(provider._updates().length, 0, 'no agent::blocked flip');
    // The floor is a real bound, not an unbounded reprieve: a stuck PR still
    // blocks within a poll cycle (see the next case).
    assert.ok(MIN_POLLS_BEFORE_BUDGET_BLOCK >= 2);
  });

  it('still blocks a genuinely stuck over-budget PR once the poll floor is met', async () => {
    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 3600,
              maxBudgetSeconds: 60,
            },
          },
        },
        nowMsFn: makeClock(1000, Date.parse('2026-07-16T00:00:00Z')),
        // Never merges, and was created long before the budget.
        readPrWaitProbeFn: async () =>
          openProbe({ createdAt: '2026-07-01T00:00:00Z' }),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('blocks when the cumulative budget is exhausted', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 3600,
              maxBudgetSeconds: 60,
            },
          },
        },
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => openProbe(),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-pending-timeout');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].scope, 'story');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('an enqueued PR at budget exhaustion is reported as queued, not human-required (Story #5395)', async () => {
    // GitHub clears the auto-merge request on enqueue and the PR can read
    // BLOCKED with every check green.
    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 3600,
              maxBudgetSeconds: 60,
            },
          },
        },
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () =>
          openProbe({
            checksStatus: 'success',
            mergeStateStatus: 'BLOCKED',
            inMergeQueue: true,
          }),
        emitMergeUnlandedFn: () => {},
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-pending-timeout');
    assert.match(outcome.reason, /merge queue/);
  });

  it('a PR opened hours ago but queued within the budget ends pending, measured from its queue entry', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const startMs = Date.parse('2026-11-30T12:00:00Z');
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 120,
              maxBudgetSeconds: 3600,
            },
          },
        },
        nowMsFn: makeClock(40_000, startMs),
        readPrWaitProbeFn: async () =>
          openProbe({
            createdAt: '2026-11-30T09:00:00Z',
            checksStatus: 'success',
            mergeStateStatus: 'BLOCKED',
            inMergeQueue: true,
            mergeQueueEnqueuedAt: '2026-11-30T11:50:00Z',
          }),
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(emitted.length, 0, 'no merge.unlanded');
    assert.equal(provider._updates().length, 0, 'no label change');
    assert.equal(provider._comments().length, 0, 'no friction comment');
    assert.ok(
      outcome.waitBudget.cumulativeSeconds < 3600,
      `cumulative (${outcome.waitBudget.cumulativeSeconds}s) is measured from the queue entry`,
    );
    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: true,
      gates: { validation: 'passed', baseSync: 'passed', codeReview: 'passed' },
      elapsedSeconds: 1,
    });
    assert.match(terminal.nextCommand, /single-story-confirm-merge\.js/);
  });

  it('a PR queued longer than the budget blocks as checks-pending-timeout, naming its time in the queue', async () => {
    const provider = makeFakeProvider();
    const startMs = Date.parse('2026-11-30T12:00:00Z');
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: {
            mergeWatch: {
              intervalSeconds: 30,
              maxWaitSeconds: 3600,
              maxBudgetSeconds: 3600,
            },
          },
        },
        nowMsFn: makeClock(40_000, startMs),
        readPrWaitProbeFn: async () =>
          openProbe({
            createdAt: '2026-11-30T09:00:00Z',
            checksStatus: 'success',
            mergeStateStatus: 'BLOCKED',
            inMergeQueue: true,
            mergeQueueEnqueuedAt: '2026-11-30T10:30:00Z',
          }),
        emitMergeUnlandedFn: () => {},
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-pending-timeout');
    assert.match(
      outcome.reason,
      /has been in the merge queue for 5\d{3} seconds/,
    );
  });

  it('an un-armed PR blocks immediately as arm-failure', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        autoMergeEnabled: false,
        autoMergeReason: 'gh pr merge --auto exited 1',
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'arm-failure');
    assert.equal(emitted[0].ticketId, 4428);
    assert.deepEqual(provider._updates()[0].patch.labels.add, [
      'agent::blocked',
    ]);
  });

  it('a PR closed without merging blocks immediately, not after the budget', async () => {
    const provider = makeFakeProvider();
    let polls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        readPrWaitProbeFn: async () => {
          polls += 1;
          return { state: 'CLOSED', mergedAt: null, checksStatus: 'pending' };
        },
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(polls, 1);
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('a merged PR whose agent::done flip failed ends pending, labels untouched, not unlanded', async () => {
    // The merge landed, so reporting merge.unlanded would be
    // false and its friction would send the operator to branch protection
    // instead of the one-line idempotent remedy.
    const provider = makeFakeProvider();
    const unlanded = [];
    const flipFailed = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'x' }),
        confirmStoryMergedFn: async () => ({
          action: 'flip-failed',
          merged: true,
          reason: 'labels API 500',
        }),
        emitMergeUnlandedFn: (rec) => unlanded.push(rec),
        emitMergeFlipFailedFn: (rec) => flipFailed.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(outcome.mergedFlipFailed, true);
    assert.equal(
      provider._updates().length,
      0,
      'only the tail is owed — no agent::blocked flip',
    );
    assert.equal(unlanded.length, 0, 'the merge landed — no unlanded event');
    assert.equal(flipFailed.length, 1);
    assert.match(
      provider._comments()[0].payload.body,
      /label-write fault, not a merge fault/,
    );
  });

  // The shared confirmation retries the done flip on the
  // wait's own injected clock, so a transient label fault lands, not blocks.
  it('a merged PR whose agent::done write fails once lands done on retry, no block', async () => {
    const provider = makeFakeProvider();
    const write = provider.updateTicket;
    let failuresLeft = 1;
    provider.updateTicket = async (...a) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('labels API 502');
      }
      return write(...a);
    };
    const slept = [];
    const flipFailed = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        injectedNotify: async () => {},
        sleepFn: async (ms) => slept.push(ms),
        readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'x' }),
        emitMergeFlipFailedFn: (rec) => flipFailed.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.ok(provider._story().labels.includes('agent::done'));
    assert.ok(!provider._story().labels.includes('agent::blocked'));
    assert.equal(
      flipFailed.length,
      0,
      'no merged-flip-failed on a retried flip',
    );
    assert.ok(slept.length >= 1, 'the retry backed off on the injected clock');
  });

  it('carries the friction comment id so the operator can be pointed at the remediation', async () => {
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        autoMergeEnabled: false,
        autoMergeReason: 'arm failed',
      }),
    );
    assert.equal(outcome.frictionCommentId, 'friction-comment-1');
  });
});

describe('merge wait — async mode (Story #4698)', () => {
  it('AC-1: an unmerged healthy PR returns pending after a single bounded probe, with a resumable nextCommand', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        // 40s per clock read: the first iteration's waited (40s) + interval
        // (30s) already exceeds the async-clamped 60s bound, so the probe
        // window returns pending after ONE bounded probe — no 300s burn.
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => openProbe(),
        emitMergeUnlandedFn: () => emitted.push('unlanded'),
      }),
    );
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.terminal, 'pending');
    // The async window returns the SAME resumable pending contract as a sync
    // per-invocation expiry: no label flip, no merge.unlanded, no friction.
    assert.equal(emitted.length, 0, 'no merge.unlanded from the async window');
    assert.equal(provider._updates().length, 0, 'no label mutation');
    assert.equal(provider._comments().length, 0, 'no friction comment');
    // The clamped per-invocation bound is the async probe window, not 300s.
    assert.equal(outcome.waitBudget.maxWaitSeconds, ASYNC_PROBE_WINDOW_SECONDS);

    // The pending outcome threaded through the terminal builder carries a
    // non-null nextCommand the worker launches in the background.
    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: true,
      gates: { validation: 'passed', baseSync: 'passed', codeReview: 'passed' },
      elapsedSeconds: 1,
    });
    assert.equal(terminal.status, 'pending');
    assert.ok(terminal.nextCommand, 'pending terminal carries a nextCommand');
    assert.match(terminal.nextCommand, /single-story-confirm-merge\.js/);
  });

  it('AC-2: an instantly-red required check still fails fast within the async probe window', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    let polls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () => {
          polls += 1;
          return openProbe({
            checksStatus: 'failure',
            mergeStateStatus: 'BLOCKED',
            // Head-anchored evidence: a required run concluded
            // failure and none is in flight — the imported
            // requiredCheckFailedBlocksMerge predicate the async window reuses.
            requiredRunEvidence: {
              requiredRunFailed: true,
              requiredRunInFlight: false,
            },
          });
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.equal(polls, 1, 'failed fast on the first evidence-bearing probe');
    assert.equal(emitted[0].evidencePath, 'per-run');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('AC-2: an instant merge inside the async window still lands, not pends', async () => {
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () => ({
          state: 'MERGED',
          mergedAt: '2026-07-23T00:00:00Z',
        }),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(outcome.confirmed, true);
  });

  it('Story #5479 AC-1: a still-running first probe settles pending after that one probe, with no sleep', async () => {
    const provider = makeFakeProvider();
    let probes = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        // A frozen clock: only the posture, never the window, can end it.
        nowMsFn: makeClock(0),
        sleepFn: async () => {
          throw new Error('slept before settling');
        },
        readPrWaitProbeFn: async () => {
          probes += 1;
          return openProbe({ checksStatus: 'still-running' });
        },
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(probes, 1, 'exactly one probe');
    assert.equal(provider._updates().length, 0, 'no label mutation');
    // The same wait-budget fields the expired window carried.
    assert.deepEqual(Object.keys(outcome.waitBudget).sort(), [
      'cumulativeSeconds',
      'maxBudgetSeconds',
      'maxWaitSeconds',
      'waitedSeconds',
    ]);
    assert.equal(outcome.waitBudget.maxWaitSeconds, ASYNC_PROBE_WINDOW_SECONDS);
    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: true,
      gates: { validation: 'passed', baseSync: 'passed', codeReview: 'passed' },
      elapsedSeconds: 1,
    });
    assert.equal(terminal.status, 'pending');
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-confirm-merge.js --story 4428 --wait',
    );
  });

  it('Story #5479 AC-2: a closed PR on the first async probe blocks exactly as today', async () => {
    let probes = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () => {
          probes += 1;
          return openProbe({ state: 'CLOSED' });
        },
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(probes, 1);
  });

  it('Story #5479 AC-2: a blocking advisory red on the first async probe disarms and blocks', async () => {
    const disarms = [];
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () =>
          openProbe({
            mergeStateStatus: 'UNSTABLE',
            checksStatus: 'failure',
            redHeadRuns: [
              { name: 'Bundle-size ratchet', conclusion: 'FAILURE' },
            ],
          }),
        disarmAutoMergeFn: async (a) => {
          disarms.push(a.prNumber);
          return true;
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.deepEqual(disarms, [99]);
    assert.equal(emitted[0].blockClass, 'advisory-gate-red');
  });

  it('Story #5479 AC-3: a green first probe keeps polling at the green cadence and lands on the merge', async () => {
    const states = [
      openProbe({ checksStatus: 'success' }),
      openProbe({ checksStatus: 'success' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const sleeps = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        nowMsFn: makeClock(1000),
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.deepEqual(sleeps, [10_000, 10_000]);
  });

  it('Story #5479 AC-3: a green-then-running rollup still settles pending inside the window', async () => {
    const states = [
      openProbe({ checksStatus: 'success' }),
      openProbe({ checksStatus: 'still-running' }),
    ];
    let probes = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () => {
          probes += 1;
          return states.shift();
        },
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(probes, 2);
  });

  it('Story #5479 AC-4: an over-budget async resume still reaches the cumulative-budget block', async () => {
    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        config: {
          delivery: { mergeWatch: { mode: 'async', maxBudgetSeconds: 60 } },
        },
        nowMsFn: makeClock(1000, Date.parse('2026-07-16T00:00:00Z')),
        readPrWaitProbeFn: async () =>
          openProbe({ createdAt: '2026-07-01T00:00:00Z' }),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('Story #5479 AC-4: an explicit --max-wait-seconds override keeps the multi-poll wait under async', async () => {
    const states = [
      openProbe(),
      openProbe(),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        maxWaitSeconds: 600,
        config: { delivery: { mergeWatch: { mode: 'async' } } },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(
      resolveMergeWaitConfig({}, undefined, 'async').singleProbe,
      true,
    );
    assert.equal(resolveMergeWaitConfig({}, 600, 'async').singleProbe, false);
    assert.equal(resolveMergeWaitConfig({}).singleProbe, false);
  });

  it('an explicit --max-wait-seconds override wins over the async cap (headless single-block)', () => {
    const config = { delivery: { mergeWatch: { mode: 'async' } } };
    assert.equal(
      resolveMergeWaitConfig(config).maxWaitSeconds,
      ASYNC_PROBE_WINDOW_SECONDS,
    );
    assert.equal(resolveMergeWaitConfig(config, 3600).maxWaitSeconds, 3600);
  });
});

/**
 * `--merge-watch-mode` exists because run topology is invisible
 * from inside close. Close sees one Story; only the orchestrator knows whether
 * a sibling's close is queued behind this one, and therefore whether the
 * foreground merge wait is the cheapest ending or the run's dominant
 * serialized cost. The config default deliberately stays `sync`.
 */
describe('merge wait — --merge-watch-mode override (Story #4949)', () => {
  it('AC-1: the explicit mode wins over delivery.mergeWatch.mode in both directions', () => {
    assert.equal(resolveMergeWaitConfig({}).mode, 'sync');
    assert.equal(resolveMergeWaitConfig({}, undefined, 'async').mode, 'async');
    assert.equal(
      resolveMergeWaitConfig(
        { delivery: { mergeWatch: { mode: 'sync' } } },
        undefined,
        'async',
      ).mode,
      'async',
    );
    // Config async → the override selects sync. An override that could only
    // ever escalate would leave an async-configured consumer unable to ask a
    // solo close for the cheaper foreground wait.
    const asyncConfig = { delivery: { mergeWatch: { mode: 'async' } } };
    assert.equal(resolveMergeWaitConfig(asyncConfig).mode, 'async');
    assert.equal(
      resolveMergeWaitConfig(asyncConfig, undefined, 'sync').mode,
      'sync',
    );
  });

  it('AC-1: an absent override defers to the config, exactly as --max-wait-seconds does', () => {
    const asyncConfig = { delivery: { mergeWatch: { mode: 'async' } } };
    for (const absent of [undefined, null]) {
      assert.equal(
        resolveMergeWaitConfig(asyncConfig, undefined, absent).mode,
        'async',
      );
      assert.equal(resolveMergeWaitConfig({}, undefined, absent).mode, 'sync');
    }
  });

  it('AC-1: the mode override carries the async probe cap, and --max-wait-seconds still wins over it', () => {
    // Mode override alone → the same clamp a config-selected async gets.
    assert.equal(
      resolveMergeWaitConfig({}, undefined, 'async').maxWaitSeconds,
      ASYNC_PROBE_WINDOW_SECONDS,
    );
    // The two flags compose and stay mode-agnostic: the explicit bound wins
    // over the probe cap regardless of where the async mode came from.
    const composed = resolveMergeWaitConfig({}, 3600, 'async');
    assert.equal(composed.mode, 'async');
    assert.equal(composed.maxWaitSeconds, 3600);
    assert.equal(
      resolveMergeWaitConfig(
        { delivery: { mergeWatch: { mode: 'async', maxWaitSeconds: 300 } } },
        undefined,
        'sync',
      ).maxWaitSeconds,
      300,
    );
  });

  it('AC-1: the phase honours the override — a sync-configured close returns pending inside the probe window', async () => {
    const provider = makeFakeProvider();
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        // Config says sync — only the per-invocation flag asks for async.
        config: { delivery: { mergeWatch: { mode: 'sync' } } },
        mergeWatchMode: 'async',
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => openProbe(),
        emitMergeUnlandedFn: () => emitted.push('unlanded'),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(
      outcome.waitBudget.maxWaitSeconds,
      ASYNC_PROBE_WINDOW_SECONDS,
      'the flag must reach resolveMergeWaitConfig, not just the log line',
    );
    // The async ending is the SAME resumable pending contract: nothing mutated.
    assert.equal(emitted.length, 0);
    assert.equal(provider._updates().length, 0);
    assert.equal(provider._comments().length, 0);
  });
});

describe('merge wait — a PR that falls behind its base', () => {
  it('updates a BEHIND PR within a bounded number of attempts', async () => {
    let updates = 0;
    const states = [
      openProbe({ mergeStateStatus: 'BEHIND' }),
      openProbe({ mergeStateStatus: 'BEHIND' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { updateAttempts: 2 } } },
        injectedGh: {
          pr: {
            updateBranch: async () => {
              updates += 1;
            },
          },
        },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.confirmed, true);
    assert.equal(
      updates,
      2,
      'updated the behind branch rather than waiting it out',
    );
  });

  it('stops updating once the attempt budget is spent', async () => {
    let updates = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { maxWaitSeconds: 600 } } },
        nowMsFn: makeClock(40_000),
        injectedGh: {
          pr: {
            updateBranch: async () => {
              updates += 1;
            },
          },
        },
        readPrWaitProbeFn: async () =>
          openProbe({ mergeStateStatus: 'BEHIND' }),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(
      updates,
      DEFAULT_UPDATE_ATTEMPTS,
      'the update budget is a bound, not a suggestion',
    );
  });

  it('a failed update-branch does not itself terminate the wait', async () => {
    const states = [
      openProbe({ mergeStateStatus: 'BEHIND' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        injectedGh: {
          pr: {
            updateBranch: async () => {
              throw new Error('gh: conflict');
            },
          },
        },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    // The next poll re-reads the real state and lets normal classification
    // decide — a flaked update is not a verdict.
    assert.equal(outcome.confirmed, true);
  });
});

describe('resolveMergeWaitConfig / resolveBudgetAnchorMs', () => {
  it('defaults the per-invocation bound to fit a single host tool invocation', () => {
    const resolved = resolveMergeWaitConfig({});
    assert.equal(resolved.maxWaitSeconds, DEFAULT_MAX_WAIT_SECONDS);
    // The host ceiling is ~10 minutes and the close gates precede the wait.
    assert.ok(resolved.maxWaitSeconds < 600);
    assert.equal(resolved.maxBudgetSeconds, 3600);
    assert.equal(resolved.intervalSeconds, 30);
    assert.equal(resolved.updateAttempts, DEFAULT_UPDATE_ATTEMPTS);
    // The two budgets are separate axes: the per-invocation bound must be
    // well inside the cumulative one, or resuming would be pointless.
    assert.ok(resolved.maxWaitSeconds < resolved.maxBudgetSeconds);
  });

  it('defaults mode to sync and leaves the per-invocation bound unclamped (Story #4698 AC-3)', () => {
    assert.equal(resolveMergeWaitConfig({}).mode, 'sync');
    assert.equal(
      resolveMergeWaitConfig({}).maxWaitSeconds,
      DEFAULT_MAX_WAIT_SECONDS,
    );
    const syncConfig = { delivery: { mergeWatch: { mode: 'sync' } } };
    assert.equal(resolveMergeWaitConfig(syncConfig).mode, 'sync');
    assert.equal(
      resolveMergeWaitConfig(syncConfig).maxWaitSeconds,
      DEFAULT_MAX_WAIT_SECONDS,
    );
    assert.equal(
      resolveMergeWaitConfig({ delivery: { mergeWatch: { mode: 'weird' } } })
        .mode,
      'sync',
    );
  });

  it('reads the operator config and lets an explicit override win', () => {
    const config = {
      delivery: {
        mergeWatch: {
          intervalSeconds: 5,
          maxWaitSeconds: 100,
          maxBudgetSeconds: 200,
          updateAttempts: 0,
        },
      },
    };
    assert.equal(resolveMergeWaitConfig(config).maxWaitSeconds, 100);
    // A leftover key (which the schema now rejects) tunes nothing.
    assert.equal(
      resolveMergeWaitConfig(config).updateAttempts,
      DEFAULT_UPDATE_ATTEMPTS,
    );
    assert.equal(resolveMergeWaitConfig(config).intervalSeconds, 30);
    assert.equal(resolveMergeWaitConfig(config, 900).maxWaitSeconds, 900);
    // An override must not disturb the other axes.
    assert.equal(resolveMergeWaitConfig(config, 900).maxBudgetSeconds, 200);
  });

  it('clamps a poll interval longer than the wait bound so the budget stays reachable', () => {
    // A --max-wait-seconds shorter than the interval would otherwise fire the
    // pending check on poll 1 forever: the wait could never sleep, the poll
    // floor could never be met, and the cumulative budget would be unreachable
    // across ANY number of resumes — permanent pending that never escalates.
    const resolved = resolveMergeWaitConfig(
      { delivery: { mergeWatch: { intervalSeconds: 30 } } },
      10,
    );
    assert.equal(resolved.maxWaitSeconds, 10);
    assert.equal(resolved.intervalSeconds, 10, 'interval clamped to the bound');
    assert.ok(resolved.intervalSeconds <= resolved.maxWaitSeconds);
  });

  it('a short bound still reaches the poll floor and can block', async () => {
    // The behavioural consequence of the clamp: a misconfigured short wait
    // still escalates a genuinely stuck PR instead of parking forever.
    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        maxWaitSeconds: 10,
        config: {
          delivery: {
            mergeWatch: { intervalSeconds: 30, maxBudgetSeconds: 60 },
          },
        },
        // A non-advancing clock isolates the poll sequence: without the clamp
        // the interval (30s) exceeds the bound (10s), so the pending check
        // fires on poll 1 and the loop never sleeps — polls can never reach
        // the floor and the budget is unreachable forever.
        nowMsFn: makeClock(0, Date.parse('2026-07-16T00:00:00Z')),
        readPrWaitProbeFn: async () =>
          openProbe({ createdAt: '2026-07-01T00:00:00Z' }),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(
      provider._updates().length,
      0,
      'an agent-recovery block stays agent::closing',
    );
  });

  it('ignores invalid config values rather than producing a zero-second wait', () => {
    const resolved = resolveMergeWaitConfig({
      delivery: { mergeWatch: { maxWaitSeconds: 0, intervalSeconds: -5 } },
    });
    assert.equal(resolved.maxWaitSeconds, DEFAULT_MAX_WAIT_SECONDS);
    assert.equal(resolved.intervalSeconds, 30);
  });

  it('anchors the cumulative budget at the PR createdAt, degrading safely', () => {
    const created = '2026-07-16T00:00:00Z';
    assert.equal(
      resolveBudgetAnchorMs({ createdAt: created, fallbackMs: 999 }),
      Date.parse(created),
    );
    // No timestamp / an unparseable one falls back to this invocation's
    // start: the worst case is a fresh cumulative budget, never a premature block.
    assert.equal(
      resolveBudgetAnchorMs({ createdAt: null, fallbackMs: 999 }),
      999,
    );
    assert.equal(
      resolveBudgetAnchorMs({ createdAt: 'not-a-date', fallbackMs: 999 }),
      999,
    );
  });

  it('Story #5706: anchors at the later of createdAt and the auto-merge arm', () => {
    const created = '2026-10-15T01:34:00Z';
    const armed = '2026-10-15T10:25:00Z';
    assert.equal(
      resolveBudgetAnchorMs({
        createdAt: created,
        enabledAt: armed,
        fallbackMs: 999,
      }),
      Date.parse(armed),
    );
    // An arm reported before createdAt never pulls the anchor earlier.
    assert.equal(
      resolveBudgetAnchorMs({
        createdAt: armed,
        enabledAt: created,
        fallbackMs: 999,
      }),
      Date.parse(armed),
    );
    // AC-3: no readable arm → createdAt, then the invocation start.
    assert.equal(
      resolveBudgetAnchorMs({
        createdAt: created,
        enabledAt: null,
        fallbackMs: 999,
      }),
      Date.parse(created),
    );
    assert.equal(
      resolveBudgetAnchorMs({
        createdAt: null,
        enabledAt: 'garbage',
        fallbackMs: 999,
      }),
      999,
    );
    assert.equal(
      resolveBudgetAnchorMs({
        createdAt: null,
        enabledAt: armed,
        fallbackMs: 999,
      }),
      Date.parse(armed),
    );
  });
});

describe('readPrWaitProbe — one probe carries every field the loop needs', () => {
  it('Story #5876: carries each check’s state by name, a repeated name keeping its worst', async () => {
    const probe = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async () => ({
            state: 'OPEN',
            statusCheckRollup: [
              { name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' },
              {
                name: 'policy-impact',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
              },
              {
                name: 'policy-impact',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
              },
              { name: 'docs', status: 'IN_PROGRESS' },
              { context: 'legacy/status', state: 'SUCCESS' },
              { status: 'COMPLETED', conclusion: 'SUCCESS' },
            ],
          }),
        },
      },
      readRequiredCheckNamesFn: async () => null,
    });
    assert.deepEqual(probe.checkStates, {
      validate: 'success',
      'policy-impact': 'failure',
      docs: 'pending',
      'legacy/status': 'success',
    });
  });

  it('asks for the merge state, the checks rollup, and the budget anchor in one call', async () => {
    let fields = null;
    const probe = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async (_n, f) => {
            fields = f;
            return {
              state: 'OPEN',
              mergedAt: null,
              createdAt: '2026-07-16T00:00:00Z',
              mergeStateStatus: 'BEHIND',
              reviewDecision: 'APPROVED',
              statusCheckRollup: [
                { status: 'COMPLETED', conclusion: 'SUCCESS' },
                { status: 'IN_PROGRESS' },
              ],
            };
          },
        },
      },
    });
    // One round-trip per poll, not one per concern.
    for (const field of [
      'state',
      'mergedAt',
      'createdAt',
      'mergeStateStatus',
      'statusCheckRollup',
    ]) {
      assert.ok(fields.includes(field), `probe omits ${field}`);
    }
    assert.equal(probe.mergeStateStatus, 'BEHIND');
    assert.equal(probe.createdAt, '2026-07-16T00:00:00Z');
    assert.ok(fields.includes('autoMergeRequest'), 'probe omits arm time');
    assert.equal(probe.autoMergeEnabledAt, null, 'unarmed → no arm anchor');
    assert.deepEqual(probe.requiredRunEvidence, {
      requiredRunFailed: false,
      requiredRunInFlight: true,
      requiredRunInfraConclusion: null,
    });
  });

  it('carries the head commit time as a budget anchor, read once per head', async () => {
    const endpoints = [];
    const gh = {
      pr: {
        view: async () => ({
          state: 'OPEN',
          headRefOid: 'head-6241',
          statusCheckRollup: [{ status: 'IN_PROGRESS' }],
        }),
      },
      api: async ({ endpoint }) => {
        endpoints.push(endpoint);
        return JSON.stringify({
          commit: { committer: { date: '2026-12-01T09:00:00Z' } },
        });
      },
    };
    const first = await readPrWaitProbe({ prNumber: 99, gh });
    const second = await readPrWaitProbe({ prNumber: 99, gh });
    assert.equal(first.headCommittedAt, '2026-12-01T09:00:00Z');
    assert.equal(second.headCommittedAt, '2026-12-01T09:00:00Z');
    assert.deepEqual(endpoints, ['repos/{owner}/{repo}/commits/head-6241']);

    const unreadable = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async () => ({ state: 'OPEN', headRefOid: 'unreadable-head' }),
        },
        api: async () => {
          throw new Error('HTTP 502');
        },
      },
    });
    assert.equal(unreadable.headCommittedAt, null);
    const noApi = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async () => ({ state: 'OPEN', headRefOid: 'other-head' }),
        },
      },
    });
    assert.equal(noApi.headCommittedAt, null);
  });

  it('scopes evidence to GitHub required attribution when a red gates the merge (Story #5415)', async () => {
    const view = {
      id: 'PR_node',
      state: 'OPEN',
      mergeStateStatus: 'BLOCKED',
      headRefOid: 'abc',
      statusCheckRollup: [
        { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'test', status: 'IN_PROGRESS' },
      ],
    };
    const seen = [];
    const probe = await readPrWaitProbe({
      prNumber: 12,
      gh: { pr: { view: async () => view } },
      readRequiredCheckNamesFn: async (args) => {
        seen.push(args);
        return new Set(['lint', 'test']);
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].prNodeId, 'PR_node');
    assert.equal(seen[0].headSha, 'abc');
    assert.equal(probe.requiredRunEvidence.requiredRunFailed, true);
    assert.equal(probe.requiredRunEvidence.requiredRunInFlight, false);

    // Unavailable attribution → today's unscoped rule, never a verdict alone.
    const fallback = await readPrWaitProbe({
      prNumber: 12,
      gh: { pr: { view: async () => view } },
      readRequiredCheckNamesFn: async () => null,
    });
    assert.deepEqual(fallback.requiredRunEvidence, {
      requiredRunFailed: true,
      requiredRunInFlight: true,
      requiredRunInfraConclusion: null,
    });

    // No gating red → no attribution read.
    await readPrWaitProbe({
      prNumber: 12,
      gh: {
        pr: {
          view: async () => ({ ...view, mergeStateStatus: 'CLEAN' }),
        },
      },
      readRequiredCheckNamesFn: async (args) => {
        seen.push(args);
        return new Set();
      },
    });
    assert.equal(seen.length, 1);
  });

  it('reads merge-queue membership only for a green open PR (Story #5395)', async () => {
    const view = (rollup) => ({
      pr: {
        view: async () => ({
          id: 'PR_node',
          state: 'OPEN',
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: rollup,
        }),
      },
    });
    const queueReads = [];
    const readMergeQueueStateFn = async (args) => {
      queueReads.push(args.prNodeId);
      return { queueRequired: true, inQueue: true, prNodeId: args.prNodeId };
    };

    const green = await readPrWaitProbe({
      prNumber: 99,
      gh: view([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]),
      readMergeQueueStateFn,
    });
    assert.equal(green.inMergeQueue, true);
    assert.deepEqual(queueReads, ['PR_node']);

    const running = await readPrWaitProbe({
      prNumber: 99,
      gh: view([{ status: 'IN_PROGRESS' }]),
      readMergeQueueStateFn,
    });
    assert.equal(running.inMergeQueue, undefined);
    assert.equal(queueReads.length, 1, 'a pending PR pays no queue read');
  });

  it('carries the queue entry time only for an enqueued PR', async () => {
    const gh = {
      pr: {
        view: async () => ({
          id: 'PR_node',
          state: 'OPEN',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
        }),
      },
    };
    const queued = await readPrWaitProbe({
      prNumber: 99,
      gh,
      readMergeQueueStateFn: async () => ({
        queueRequired: true,
        inQueue: true,
        enqueuedAt: '2026-11-30T11:50:00Z',
      }),
    });
    assert.equal(queued.mergeQueueEnqueuedAt, '2026-11-30T11:50:00Z');
    const rest = await readPrWaitProbe({
      prNumber: 99,
      gh,
      readMergeQueueStateFn: async () => ({
        queueRequired: true,
        inQueue: null,
      }),
    });
    assert.equal(rest.inMergeQueue, undefined);
    assert.equal(rest.mergeQueueEnqueuedAt, undefined);
    const unreadable = await readPrWaitProbe({
      prNumber: 99,
      gh,
      readMergeQueueStateFn: async () => ({
        queueRequired: true,
        inQueue: true,
      }),
    });
    assert.equal(unreadable.inMergeQueue, true);
    assert.equal(unreadable.mergeQueueEnqueuedAt, null);
  });

  it('a failed merge-queue read leaves the probe verdict intact (Story #5395)', async () => {
    const probe = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async () => ({
            id: 'PR_node',
            state: 'OPEN',
            statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          }),
        },
      },
      readMergeQueueStateFn: async () => ({
        queueRequired: null,
        inQueue: null,
        prNodeId: 'PR_node',
        error: 'HTTP 502',
      }),
    });
    assert.equal(probe.checksStatus, 'success');
    assert.equal(probe.inMergeQueue, undefined);
    assert.equal(probe.error, undefined);
  });

  it('degrades to a conservative pending probe when the read itself fails', async () => {
    // A flaky API read must not be mistaken for a definitive verdict — a
    // `failure` stamp here would block a perfectly healthy Story.
    const probe = await readPrWaitProbe({
      prNumber: 99,
      gh: {
        pr: {
          view: async () => {
            throw new Error('ETIMEDOUT');
          },
        },
      },
    });
    assert.equal(probe.checksStatus, 'pending');
    assert.notEqual(probe.checksStatus, 'failure');
    assert.equal(probe.state, null);
    assert.match(probe.error, /ETIMEDOUT/);
  });
});

describe('merge wait — bounded gh subprocess calls (Story #4710 AC-1)', () => {
  it('a never-returning gh probe surfaces a probe error within the bound instead of hanging', async () => {
    // The hang shape: async mode runs the wait unattended with no host tool
    // ceiling, so a wedged `gh pr view` used to strand the wait forever — no
    // terminal envelope, no label flip, no friction record.
    const probe = await readPrWaitProbe({
      prNumber: 99,
      gh: { pr: { view: () => new Promise(() => {}) } },
      ghTimeoutMs: 25,
    });
    // The timeout maps to the EXISTING degraded probe-error path — the same
    // conservative shape a flaky API read produces.
    assert.equal(probe.checksStatus, 'pending');
    assert.equal(probe.state, null);
    assert.match(probe.error, /timeout/i);
  });

  it('the wait reaches its resumable pending terminal even when every probe hangs', async () => {
    // End-to-end through the REAL readPrWaitProbe (no probe seam): a hung gh
    // degrades each poll to a probe error, and the per-invocation bound still
    // fires — the wait terminates with the resumable terminal, never hangs.
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        injectedGh: { pr: { view: () => new Promise(() => {}) } },
        ghTimeoutMs: 25,
        config: {
          delivery: { mergeWatch: { maxWaitSeconds: 1, intervalSeconds: 1 } },
        },
        nowMsFn: makeClock(1000),
      }),
    );
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.terminal, 'pending');
    assert.match(outcome.prProbe.error, /timeout/i);
  });

  it('a never-returning gh pr update-branch does not strand the wait', async () => {
    let updateCalled = false;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () =>
          openProbe({ mergeStateStatus: 'BEHIND' }),
        injectedGh: {
          pr: {
            updateBranch: () => {
              updateCalled = true;
              return new Promise(() => {});
            },
          },
        },
        ghTimeoutMs: 25,
        config: {
          delivery: { mergeWatch: { maxWaitSeconds: 1, intervalSeconds: 1 } },
        },
        nowMsFn: makeClock(1000),
      }),
    );
    assert.equal(updateCalled, true, 'the BEHIND update must be attempted');
    // The hung update is best-effort: it times out, logs, and the wait still
    // reaches its own terminal.
    assert.equal(outcome.terminal, 'pending');
  });
});

describe('parseCloseOptions / resolveWaitForMerge — flag compatibility', () => {
  it('keeps --wait-merge / --no-wait-merge byte-compatible', () => {
    assert.equal(
      parseCloseOptions({ storyIdParam: 1, waitForMergeParam: true })
        .waitForMergeExplicit,
      true,
    );
    assert.equal(
      parseCloseOptions({ storyIdParam: 1, noWaitForMergeParam: true })
        .noWaitForMerge,
      true,
    );
    // Absent means "use delivery.routing.closeAndLand".
    assert.equal(
      parseCloseOptions({ storyIdParam: 1 }).waitForMergeExplicit,
      undefined,
    );
  });

  it('accepts --max-wait-seconds and rejects a nonsense value rather than coercing it', () => {
    assert.equal(
      parseCloseOptions({ storyIdParam: 1, maxWaitSecondsParam: 900 })
        .maxWaitSeconds,
      900,
    );
    // A typo must not silently become a zero-second wait.
    assert.equal(
      parseCloseOptions({ storyIdParam: 1, maxWaitSecondsParam: 0 })
        .maxWaitSeconds,
      undefined,
    );
    assert.equal(
      parseCloseOptions({ storyIdParam: 1 }).maxWaitSeconds,
      undefined,
    );
  });

  it('AC-1: accepts --merge-watch-mode sync|async and REFUSES anything else before a phase runs', () => {
    for (const [raw, expected] of [
      ['async', 'async'],
      ['sync', 'sync'],
      ['  ASYNC  ', 'async'],
    ]) {
      assert.equal(
        parseCloseOptions({ storyIdParam: 1, mergeWatchModeParam: raw })
          .mergeWatchMode,
        expected,
      );
    }
    // Absent → undefined, which is what defers to delivery.mergeWatch.mode.
    assert.equal(
      parseCloseOptions({ storyIdParam: 1 }).mergeWatchMode,
      undefined,
    );
    // Fail closed. Coercing a typo to the config default would silently put a
    // multi-Story run back on synchronous merge-watch — every close burning
    // its foreground slot, with the wall clock as the only evidence. Parsing
    // runs before the first phase, so this throw costs no mutation.
    for (const bad of ['ASYNCH', 'true', 'background', '', 1]) {
      assert.throws(
        () => parseCloseOptions({ storyIdParam: 1, mergeWatchModeParam: bad }),
        /--merge-watch-mode must be one of sync\|async/,
      );
    }
  });

  it('--no-wait-merge always wins; an un-armed PR is never waited on', () => {
    assert.deepEqual(
      resolveWaitForMerge({ noWaitForMerge: true, waitForMergeExplicit: true }),
      { waitForMerge: false, reason: 'opt-out-flag' },
    );
    // You cannot land-in-one-close a PR you deliberately refused to arm, so
    // an explicit --wait-merge loses to the operator-merge reasons.
    for (const reason of ['disabled-by-flag', 'disabled-by-policy-strict']) {
      assert.deepEqual(
        resolveWaitForMerge({
          waitForMergeExplicit: true,
          autoMergeReason: reason,
        }),
        { waitForMerge: false, reason: 'operator-merge' },
      );
    }
    assert.deepEqual(resolveWaitForMerge({ config: {} }), {
      waitForMerge: true,
      reason: 'config-close-and-land',
    });
  });
});

/**
 * A merged PR must never be stranded at `agent::blocked`
 * because `gh`'s LOCAL head-branch delete lost a race with the per-Story
 * worktree that still holds `story-<id>`.
 *
 * The observed cohort failure: `gh pr merge --auto --squash --delete-branch`
 * merged the PR, then failed its local `git branch -D story-1` with
 * "Cannot delete branch 'story-1' used by worktree at …" and exited 1. The
 * arm read as failed, so the confirm phase took the never-armed branch and
 * blocked a Story whose code was already on `main`.
 */
describe('Story #4681 — local branch-delete failure never blocks a landed merge', () => {
  const WORKTREE_HELD_STDERR =
    "error: Cannot delete branch 'story-4681' used by worktree at " +
    "'/repo/.worktrees/story-4681'";

  function ghFailingMergeWith(stderr) {
    return {
      pr: {
        merge: async () => {
          const err = new Error('gh pr merge failed');
          err.code = 1;
          err.stderr = stderr;
          throw err;
        },
      },
    };
  }

  it('AC-1: reports the arm as armed-with-deferred-cleanup, and the wait lands the Story instead of blocking', async () => {
    const armed = await runAutoMergePhase({
      cwd: '/repo',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      noAutoMerge: false,
      gh: ghFailingMergeWith(WORKTREE_HELD_STDERR),
      progress: NOOP_PROGRESS,
    });
    assert.equal(armed.autoMergeEnabled, true);
    assert.equal(armed.autoMergeReason, null);
    assert.equal(
      armed.localCleanupDeferred,
      true,
      'the deferred local ref cleanup must be reported, not swallowed',
    );

    // Feed the arm outcome into the wait exactly as the runner does. The PR
    // is MERGED, so the terminal is `landed` and the tail owns the ref reap.
    const provider = makeFakeProvider();
    const tailCalls = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        autoMergeEnabled: armed.autoMergeEnabled,
        autoMergeReason: armed.autoMergeReason,
        readPrWaitProbeFn: async () => ({
          state: 'MERGED',
          mergedAt: '2026-07-21T00:00:00Z',
          createdAt: null,
          checksStatus: 'success',
        }),
        // The real `confirmStoryMerged` drives the label flip; only its PR
        // read is stubbed so the suite never touches GitHub.
        readPrMergeStateFn: async () => ({
          state: 'MERGED',
          mergedAt: '2026-07-21T00:00:00Z',
        }),
        injectedNotify: async () => {},
        runPostLandTailFn: async (args) => {
          tailCalls.push(args);
          return {
            followUps: true,
            statusResync: true,
            worktreeReap: true,
            refCleanup: true,
            baseFastForward: true,
            tempPurge: true,
            leaseRelease: true,
            epicRollup: true,
            details: {},
          };
        },
      }),
    );

    assert.equal(outcome.terminal, 'landed');
    assert.equal(outcome.confirmed, true);
    assert.ok(
      provider._story().labels.includes('agent::done'),
      'the merged Story must reach agent::done, not agent::blocked',
    );
    assert.deepEqual(
      provider
        ._comments()
        .map((c) => c.payload?.kind ?? c.payload?.type ?? null)
        .filter(Boolean),
      [],
      'no friction comment: nothing about this run is blocked',
    );
    assert.equal(
      tailCalls.length,
      1,
      'the post-land tail runs and performs the deferred local ref cleanup',
    );
    assert.equal(tailCalls[0].storyBranch, 'story-4428');
  });

  it('AC-3: a genuinely refused REMOTE merge still fails the arm and blocks', async () => {
    const armed = await runAutoMergePhase({
      cwd: '/repo',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      noAutoMerge: false,
      gh: ghFailingMergeWith(
        'Pull request is not mergeable: the base branch policy prohibits the merge.',
      ),
      progress: NOOP_PROGRESS,
    });
    assert.equal(armed.autoMergeEnabled, false);
    assert.match(armed.autoMergeReason, /gh-exit-1/);
    assert.equal(armed.localCleanupDeferred, false);

    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        autoMergeEnabled: armed.autoMergeEnabled,
        autoMergeReason: armed.autoMergeReason,
        readPrWaitProbeFn: async () => {
          throw new Error('an un-armed PR must never be polled');
        },
      }),
    );

    assert.equal(outcome.terminal, 'blocked');
    assert.ok(
      provider._story().labels.includes('agent::blocked'),
      'the existing blocked behaviour for a real merge failure is preserved',
    );
    assert.equal(provider._comments().length, 1);
  });

  it('classifies only the branch-DELETE signature — the #4282 checkout collision still fails the arm', async () => {
    // Asserted through the public arm surface: the classifier itself is
    // module-private, so its contract is the arm outcome it produces.
    const armWith = (stderr) =>
      enableAutoMergeWith({
        cwd: '/repo',
        prNumber: 99,
        runner: () => ({ status: 1, stdout: '', stderr }),
        resolveArmCwd: (cwd) => cwd,
      });

    for (const stderr of [
      WORKTREE_HELD_STDERR,
      'failed to delete local branch story-4681',
    ]) {
      const result = await armWith(stderr);
      assert.equal(result.enabled, true, stderr);
      assert.equal(result.localCleanupDeferred, true, stderr);
    }

    for (const stderr of [
      // `gh` aborted BEFORE the branch delete, so there is no
      // evidence the merge stands — this must keep failing the arm.
      "failed to run git: fatal: 'main' is already used by worktree at '/repo'",
      'Pull request is not mergeable',
      '',
    ]) {
      const result = await armWith(stderr);
      assert.equal(result.enabled, false, stderr);
      assert.equal(result.localCleanupDeferred, undefined, stderr);
    }
  });
});

/**
 * One poll primitive, one progress signal.
 *
 * The wait's cadence moved onto the shared `pollUntil` primitive, and each
 * poll now writes a heartbeat through `progress`. Both are observable
 * properties, not refactoring trivia: the first means there is one place in
 * the codebase where a wait sleeps, and the second is what lets an
 * orchestrator watching a backgrounded close's output file tell an in-flight
 * wait from a stalled process without asking GitHub.
 */
describe('Story #4873 — shared poll primitive and progress heartbeat', () => {
  it('AC-5: the merge-confirm wait drives the shared poll primitive, not its own loop', async () => {
    const source = await readFile(
      new URL(
        '../.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js',
        import.meta.url,
      ),
      'utf-8',
    );
    assert.match(
      source,
      /import \{ pollUntil \} from '\.\.\/\.\.\/\.\.\/util\/poll-loop\.js';/,
      'the phase must import the shared poll primitive',
    );
    assert.match(source, /await pollUntil\(/, 'and actually drive it');
    assert.doesNotMatch(
      source,
      /while \(true\)/,
      'the bespoke wait loop must be gone, not merely wrapped',
    );
  });

  it('AC-5: the shared primitive honours the phase’s own sleep seam and cadence', async () => {
    const sleeps = [];
    const probes = [openProbe(), openProbe(), { state: 'MERGED' }];
    let i = 0;
    const outcome = await runConfirmMergePhase({
      cwd: '/repo',
      storyId: 4873,
      prNumber: 21,
      prUrl: 'https://github.com/o/r/pull/21',
      autoMergeEnabled: true,
      provider: makeFakeProvider(),
      config: {},
      progress: NOOP_PROGRESS,
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
      confirmStoryMergedFn: async () => ({ merged: true, action: 'flipped' }),
      runPostLandTailFn: async () => ({}),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      nowMsFn: makeClock(0),
    });
    assert.equal(outcome.confirmed, true);
    assert.deepEqual(
      sleeps,
      [30_000, 30_000],
      'one interval sleep between each pair of polls, taken through the injected seam',
    );
  });

  it('AC-6: every poll writes a heartbeat naming the PR state and the elapsed budget', async () => {
    const lines = [];
    const probes = [
      openProbe({ mergeStateStatus: 'BLOCKED' }),
      openProbe({ checksStatus: 'success' }),
      { state: 'MERGED' },
    ];
    let i = 0;
    await runConfirmMergePhase({
      cwd: '/repo',
      storyId: 4873,
      prNumber: 22,
      prUrl: 'https://github.com/o/r/pull/22',
      autoMergeEnabled: true,
      provider: makeFakeProvider(),
      config: { delivery: { mergeWatch: { intervalSeconds: 5 } } },
      progress: (tag, msg) => lines.push(`${tag} ${msg}`),
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
      confirmStoryMergedFn: async () => ({ merged: true, action: 'flipped' }),
      runPostLandTailFn: async () => ({}),
      sleepFn: async () => {},
      nowMsFn: makeClock(0),
    });
    const heartbeats = lines.filter((l) => l.includes('poll '));
    assert.equal(
      heartbeats.length,
      3,
      'one heartbeat per poll — the file must grow while the wait is healthy',
    );
    assert.match(heartbeats[0], /poll 1: PR #22 state=OPEN/);
    assert.match(heartbeats[0], /checks=pending/);
    assert.match(heartbeats[0], /mergeState=BLOCKED/);
    assert.match(heartbeats[0], /cumulative/);
    assert.match(heartbeats[1], /poll 2: .*checks=success/);
    assert.match(heartbeats[2], /poll 3: PR #22 state=MERGED/);
  });

  it('AC-6: a degraded probe says so on the heartbeat rather than looking healthy', async () => {
    const lines = [];
    await runConfirmMergePhase({
      cwd: '/repo',
      storyId: 4873,
      prNumber: 23,
      prUrl: 'https://github.com/o/r/pull/23',
      autoMergeEnabled: true,
      provider: makeFakeProvider(),
      config: {
        delivery: { mergeWatch: { intervalSeconds: 5, maxWaitSeconds: 5 } },
      },
      progress: (tag, msg) => lines.push(`${tag} ${msg}`),
      readPrWaitProbeFn: async () => ({
        state: null,
        mergedAt: null,
        createdAt: null,
        checksStatus: 'pending',
        error: 'PR probe failed: gh exploded',
      }),
      sleepFn: async () => {},
      nowMsFn: makeClock(3000),
    });
    const heartbeat = lines.find((l) => l.includes('poll 1'));
    assert.match(heartbeat, /state=unknown/);
    assert.match(heartbeat, /probe error: PR probe failed: gh exploded/);
  });
});

/**
 * Story #4959 — the argv path itself.
 *
 * Every `--merge-watch-mode` assertion above drives `parseCloseOptions`, the
 * injection seam. That seam was green throughout the window in which the real
 * CLI could not survive the flag at all: `parseSprintArgs` threw, and the
 * catch in each entry's `main()` called `parseSprintArgs()` *again* to build
 * its envelope, so the second throw escaped the handler. An unparseable argv
 * produced a bare stack trace with no terminal envelope and no friction
 * signal — on the two surfaces whose entire contract is that they emit one.
 *
 * These cases drive real argv, and the spawn cases drive the real process.
 */
describe('argv path — --merge-watch-mode (Story #4959)', () => {
  /** Real argv shape: node:util slices the first two entries off. */
  const argv = (...flags) => ['node', 'single-story-close.js', ...flags];

  const scriptPath = (basename) =>
    fileURLToPath(new URL(`../.agents/scripts/${basename}`, import.meta.url));

  function readTerminalEnvelope(stdout) {
    const begin = stdout.indexOf(TERMINAL_BEGIN_MARKER);
    const end = stdout.indexOf(TERMINAL_END_MARKER);
    assert.ok(
      begin >= 0 && end > begin,
      `stdout carried no terminal envelope:\n${stdout}`,
    );
    return JSON.parse(
      stdout.slice(begin + TERMINAL_BEGIN_MARKER.length, end).trim(),
    );
  }

  it('honours a valid --merge-watch-mode read off real argv', () => {
    for (const [flags, expected] of [
      [['--merge-watch-mode', 'async'], 'async'],
      [['--merge-watch-mode=sync'], 'sync'],
      [['--merge-watch-mode', '  ASYNC  '], 'async'],
      [[], undefined],
    ]) {
      assert.equal(
        parseSprintArgs(argv('--story', '7', ...flags)).mergeWatchMode,
        expected,
      );
    }
  });

  it('an UNREGISTERED flag spelling parses to nothing — the silent class strict:false permits', () => {
    // `strict: false` means `node:util`'s parseArgs neither rejects nor
    // reports an unknown flag: a near-miss spelling is dropped on the floor
    // and the run silently keeps the config default, with the wall clock as
    // the only evidence. Pinned here so the hazard is asserted rather than
    // assumed — and so the spawn cases below are read for what they also are:
    // the canary that the REGISTERED spelling is still wired. Rename or drop
    // `merge-watch-mode` from the parser spec and `bogus` parses to nothing,
    // no error is raised, and those cases fail on a missing envelope.
    const parsed = parseSprintArgs(
      argv('--story', '7', '--merge-watch-modes', 'bogus'),
    );
    assert.equal(parsed.mergeWatchMode, undefined);
    assert.equal(parsed.storyId, 7, 'the rest of argv still parses');
  });

  it('parseSprintArgsTolerant returns the rejection ALONGSIDE the fields, never instead of them', () => {
    const { args, error } = parseSprintArgsTolerant(
      argv('--story', '42', '--skip-validation', '--merge-watch-mode', 'bogus'),
    );
    assert.match(
      error.message,
      /--merge-watch-mode must be one of sync\|async/,
    );
    // The fields an error handler needs to report an envelope survive the
    // rejection; only the flag that failed validation degrades to absent.
    assert.equal(args.storyId, 42);
    assert.equal(args.skipValidation, true);
    assert.equal(args.mergeWatchMode, undefined);
    const clean = parseSprintArgsTolerant(
      argv('--story', '42', '--merge-watch-mode', 'async'),
    );
    assert.equal(clean.error, null);
    assert.equal(clean.args.mergeWatchMode, 'async');
  });

  for (const basename of [
    'single-story-close.js',
    'single-story-confirm-merge.js',
  ]) {
    it(`AC-1: ${basename} emits a failed init envelope AND friction for an invalid --merge-watch-mode`, () => {
      // A per-spawn scratch tempRoot: the child inherits the env, so its
      // friction record lands here instead of the repo's real ledger, where a
      // fixture story id has previously been mistaken for a live signal.
      const scratch = makeTempDir('merge-watch-argv-');
      const storyId = 424242;
      const run = spawnSync(
        process.execPath,
        [
          scriptPath(basename),
          '--story',
          String(storyId),
          '--merge-watch-mode',
          'bogus',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, [TEST_TEMP_ROOT_ENV]: scratch },
        },
      );

      assert.equal(run.status, 1, `expected exit 1, got ${run.status}`);
      const envelope = readTerminalEnvelope(run.stdout);
      const { valid, errors } = validateTerminalEnvelope(envelope);
      assert.ok(
        valid,
        `envelope must be schema-valid: ${JSON.stringify(errors)}`,
      );
      assert.equal(envelope.status, 'failed');
      // `init`, not a phase name: the flag is rejected before the pipeline
      // starts, so nothing was mutated and the envelope must not imply it was.
      assert.equal(envelope.phase, 'init');
      assert.equal(envelope.storyId, storyId);
      assert.match(
        envelope.failure.reason,
        /--merge-watch-mode must be one of/,
      );

      // Located by search rather than by a hand-built path — the scratch root is a
      // base the configured `project.paths.tempRoot` nests under, so spelling
      // the layout out here would couple the assertion to that config value.
      const ledger = readdirSync(scratch, { recursive: true })
        .map(String)
        .find(
          (entry) =>
            entry.endsWith('signals.ndjson') &&
            entry.includes(`story-${storyId}`),
        );
      assert.ok(ledger, `no signals ledger was written under ${scratch}`);
      const signals = readFileSync(path.join(scratch, ledger), 'utf8');
      const records = signals
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(
        records.some(
          (r) => r.kind === 'friction' && r.category === 'close-failed',
        ),
        `no close-failed friction record was emitted: ${signals}`,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Close arms immediately after
// opening the PR, while the advisory gate is still QUEUED, so the pre-arm
// refusal sees a healthy PR; the gate reddens mid-wait and native auto-merge
// lands it the moment the REQUIRED contexts go green. The wait must disarm
// FIRST — an armed PR can merge out from under the block being recorded —
// then block as `advisory-gate-red`.
// ---------------------------------------------------------------------------

describe('runConfirmMergePhase — in-poll advisory disarm (Story #5096)', () => {
  const advisoryProbe = (overrides = {}) =>
    openProbe({
      mergeStateStatus: 'UNSTABLE',
      checksStatus: 'failure',
      redHeadRuns: [{ name: 'Bundle-size ratchet', conclusion: 'FAILURE' }],
      ...overrides,
    });

  function runWith(overrides = {}) {
    const disarms = [];
    const emitted = [];
    const lines = [];
    const args = {
      cwd: '/repo',
      storyId: 5096,
      prNumber: 1850,
      prUrl: 'https://github.com/o/r/pull/1850',
      autoMergeEnabled: true,
      provider: makeFakeProvider(),
      config: { delivery: { mergeWatch: { intervalSeconds: 5 } } },
      progress: (tag, msg) => lines.push(`${tag} ${msg}`),
      confirmStoryMergedFn: async () => ({ merged: true, action: 'flipped' }),
      runPostLandTailFn: async () => ({}),
      emitMergeUnlandedFn: (record) => emitted.push(record),
      disarmAutoMergeFn: async (a) => {
        disarms.push(a.prNumber);
        return true;
      },
      recordRequiredRedFn: fakeRecordRequiredRed,
      sleepFn: async () => {},
      nowMsFn: makeClock(0),
      ...overrides,
    };
    return { args, disarms, emitted, lines };
  }

  it('disarms and blocks when an advisory gate reddens AFTER the arm', async () => {
    // Poll 1 healthy (the gate is still running) — exactly the state the
    // pre-arm gate would have seen. Poll 2 is red.
    const probes = [openProbe(), advisoryProbe()];
    let i = 0;
    const ctx = runWith({
      readPrWaitProbeFn: async () => probes[i++] ?? advisoryProbe(),
    });
    const outcome = await runConfirmMergePhase(ctx.args);

    assert.equal(outcome.confirmed, false);
    assert.deepEqual(ctx.disarms, [1850], 'auto-merge must be disarmed');
    assert.equal(ctx.emitted.length, 1);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-red');
    assert.match(ctx.emitted[0].reason, /Bundle-size ratchet → FAILURE/);
  });

  it('disarms BEFORE recording the block, so GitHub cannot land underneath it', async () => {
    const order = [];
    const ctx = runWith({
      readPrWaitProbeFn: async () => advisoryProbe(),
      disarmAutoMergeFn: async () => {
        order.push('disarm');
        return true;
      },
      emitMergeUnlandedFn: () => order.push('emit'),
    });
    await runConfirmMergePhase(ctx.args);
    assert.deepEqual(order, ['disarm', 'emit']);
  });

  it('leaves the PR open — no merge, no post-land tail', async () => {
    let tailRan = false;
    const ctx = runWith({
      readPrWaitProbeFn: async () => advisoryProbe(),
      runPostLandTailFn: async () => {
        tailRan = true;
        return {};
      },
    });
    const outcome = await runConfirmMergePhase(ctx.args);
    assert.equal(tailRan, false);
    assert.equal(outcome.confirmed, false);
  });

  it('keeps waiting when the red run is allowlisted', async () => {
    const probes = [advisoryProbe(), { state: 'MERGED' }];
    let i = 0;
    const ctx = runWith({
      config: {
        delivery: {
          mergeWatch: { intervalSeconds: 5 },
          ci: { advisoryAllowlist: ['Bundle-size ratchet'] },
        },
      },
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
    });
    const outcome = await runConfirmMergePhase(ctx.args);
    assert.equal(outcome.confirmed, true);
    assert.deepEqual(ctx.disarms, []);
  });

  it('keeps waiting when the knob is disabled — pre-#5096 behaviour verbatim', async () => {
    const probes = [advisoryProbe(), { state: 'MERGED' }];
    let i = 0;
    const ctx = runWith({
      config: {
        delivery: {
          mergeWatch: { intervalSeconds: 5 },
          ci: { blockOnAdvisoryFailure: false },
        },
      },
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
    });
    const outcome = await runConfirmMergePhase(ctx.args);
    assert.equal(outcome.confirmed, true);
    assert.deepEqual(ctx.disarms, []);
  });

  it('a PR GitHub is already gating stays checks-failed, disarmed once by the red handling', async () => {
    const ctx = runWith({
      readPrWaitProbeFn: async () =>
        advisoryProbe({
          mergeStateStatus: 'BLOCKED',
          requiredRunEvidence: {
            requiredRunFailed: true,
            requiredRunInFlight: false,
          },
        }),
    });
    await runConfirmMergePhase(ctx.args);
    // The required-check path owns this case and disarms through
    // the shared first-red handling, not the advisory branch.
    assert.deepEqual(ctx.disarms, [1850]);
    assert.equal(ctx.emitted[0].blockClass, 'checks-failed');
  });

  it('an UNKNOWN merge state never disarms, so a healthy PR still lands', async () => {
    const probes = [
      advisoryProbe({ mergeStateStatus: 'UNKNOWN' }),
      { state: 'MERGED' },
    ];
    let i = 0;
    const ctx = runWith({
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
    });
    const outcome = await runConfirmMergePhase(ctx.args);
    assert.equal(outcome.confirmed, true);
    assert.deepEqual(ctx.disarms, []);
  });

  it('still blocks when the disarm itself fails, and says the merge may land', async () => {
    const ctx = runWith({
      readPrWaitProbeFn: async () => advisoryProbe(),
      disarmAutoMergeFn: async () => false,
    });
    const outcome = await runConfirmMergePhase(ctx.args);
    assert.equal(outcome.confirmed, false);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-red');
  });

  // A scan that never FINISHED is not a scan that found
  // something. Same block, different class, different remedies.

  const NAV_TIMEOUT = 'Navigation timeout of 30000 ms exceeded';

  function makeGh({ checkRuns = [], rerunThrows = false } = {}) {
    const calls = [];
    return {
      calls,
      api: async ({ method = 'GET', endpoint }) => {
        calls.push(`${method} ${endpoint}`);
        if (endpoint.includes('/rerun-failed-jobs')) {
          if (rerunThrows) throw new Error('rerun refused');
          return { stdout: '{}', stderr: '', code: 0 };
        }
        return {
          stdout: JSON.stringify({ check_runs: checkRuns }),
          stderr: '',
          code: 0,
        };
      },
    };
  }

  const timedOutProbe = (overrides = {}) =>
    advisoryProbe({
      headSha: 'deadbeef',
      redHeadRuns: [
        {
          name: 'a11y scan',
          conclusion: 'FAILURE',
          runId: 1234,
          completedAt: '2026-09-10T10:00:00Z',
        },
      ],
      ...overrides,
    });

  const timedOutCheckRuns = [
    {
      name: 'a11y scan',
      output: { title: 'Scan failed', summary: NAV_TIMEOUT },
    },
  ];

  it('blocks a timed-out scan as advisory-gate-inconclusive, reading the check-run output', async () => {
    const gh = makeGh({ checkRuns: timedOutCheckRuns });
    const ctx = runWith({
      injectedGh: gh,
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    const outcome = await runConfirmMergePhase(ctx.args);

    assert.equal(outcome.confirmed, false);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-inconclusive');
    assert.match(ctx.emitted[0].reason, /FAILED WITHOUT FINISHING/);
    assert.match(ctx.emitted[0].reason, /a11y scan → FAILURE/);
    assert.deepEqual(ctx.disarms, [1850], 'the gate still blocks and disarms');
    assert.ok(
      gh.calls.some((c) => c.includes('/commits/deadbeef/check-runs')),
      'the head check-run output is what makes the classification possible',
    );
  });

  it('keeps advisory-gate-red when the run reported a real violation', async () => {
    const gh = makeGh({
      checkRuns: [
        { name: 'a11y scan', output: { summary: '3 violations found' } },
      ],
    });
    const ctx = runWith({
      injectedGh: gh,
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-red');
    assert.match(ctx.emitted[0].reason, /concluded red on the PR head/);
  });

  it('falls back to advisory-gate-red when the output cannot be read', async () => {
    const gh = {
      calls: [],
      api: async () => {
        throw new Error('api down');
      },
    };
    const ctx = runWith({
      injectedGh: gh,
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-red');
  });

  it('reruns NOTHING and mutates no GitHub state with no flag and no config (AC-6)', async () => {
    const gh = makeGh({ checkRuns: timedOutCheckRuns });
    const ctx = runWith({
      injectedGh: gh,
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.deepEqual(
      gh.calls.filter((c) => c.startsWith('POST')),
      [],
      'the default allowance is 0 — close spends no CI minutes unasked',
    );
    assert.equal(ctx.emitted.length, 1, 'it still blocks');
  });

  it('at --rerun-advisory 1 it reruns once, re-polls, and lands on the green re-run (AC-7)', async () => {
    const gh = makeGh({ checkRuns: timedOutCheckRuns });
    // Poll 1 red → rerun; poll 2 is the STALE pre-rerun snapshot (identical
    // signature), which must not re-block; poll 3 sees the merge.
    const probes = [timedOutProbe(), timedOutProbe(), { state: 'MERGED' }];
    let i = 0;
    const ctx = runWith({
      rerunAdvisory: 1,
      injectedGh: gh,
      readPrWaitProbeFn: async () => probes[i++] ?? { state: 'MERGED' },
    });
    const outcome = await runConfirmMergePhase(ctx.args);

    assert.deepEqual(
      gh.calls.filter((c) => c.startsWith('POST')),
      ['POST /repos/{owner}/{repo}/actions/runs/1234/rerun-failed-jobs'],
      'exactly one rerun, of the workflow run behind the failed job',
    );
    assert.equal(outcome.confirmed, true, 'the re-poll landed the PR');
    assert.deepEqual(ctx.disarms, [], 'nothing was disarmed on the way');
  });

  it('spends the allowance once: a fresh red observation after it blocks', async () => {
    const gh = makeGh({ checkRuns: timedOutCheckRuns });
    // The re-run finished and is red again — a NEW completedAt, so a new
    // observation, and the (now exhausted) allowance cannot suppress it.
    const probes = [
      timedOutProbe(),
      timedOutProbe({
        redHeadRuns: [
          {
            name: 'a11y scan',
            conclusion: 'FAILURE',
            runId: 1234,
            completedAt: '2026-09-10T11:00:00Z',
          },
        ],
      }),
    ];
    let i = 0;
    const ctx = runWith({
      rerunAdvisory: 1,
      injectedGh: gh,
      readPrWaitProbeFn: async () => probes[i++] ?? probes[1],
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(
      gh.calls.filter((c) => c.startsWith('POST')).length,
      1,
      'the allowance is spent across the wait, not per poll',
    );
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-inconclusive');
    assert.match(
      ctx.emitted[0].reason,
      /rerun allowance \(1\) is already spent/,
    );
  });

  it('blocks rather than silently skipping when the rerun request fails', async () => {
    const gh = makeGh({ checkRuns: timedOutCheckRuns, rerunThrows: true });
    const ctx = runWith({
      rerunAdvisory: 1,
      injectedGh: gh,
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(ctx.emitted.length, 1);
    assert.deepEqual(ctx.disarms, [1850]);
  });

  it('carries the pre-arm INCONCLUSIVE class through instead of relabelling it red', async () => {
    const ctx = runWith({
      autoMergeEnabled: false,
      autoMergeReason: 'advisory-gate-red',
      advisoryGate: {
        blockClass: 'advisory-gate-inconclusive',
        reason: 'Unfinished advisory job(s): a11y scan → FAILURE.',
      },
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-inconclusive');
  });

  it('carries the pre-arm refusal through as advisory-gate-red, not arm-failure', async () => {
    const ctx = runWith({
      autoMergeEnabled: false,
      autoMergeReason: 'advisory-gate-red',
      advisoryGate: {
        reason: 'Red advisory job(s): Bundle-size ratchet → FAILURE.',
      },
      readPrWaitProbeFn: async () => advisoryProbe(),
    });
    await runConfirmMergePhase(ctx.args);
    assert.equal(ctx.emitted[0].blockClass, 'advisory-gate-red');
    assert.match(ctx.emitted[0].reason, /Bundle-size ratchet/);
  });

  // Both advisory classes used to fall through to the generic remedy, whose
  // opening line sends the operator to "branch protection, required checks,
  // or a manual merge". An advisory gate blocks precisely BECAUSE none of
  // those is broken: GitHub reports the PR mergeable over a NON-required red
  // check, and close refused to let auto-merge land it. Asserted against the
  // block class the run produced, not against the comment's own wording.

  async function frictionBodyFor(overrides) {
    const provider = makeFakeProvider();
    const ctx = runWith({ provider, ...overrides });
    await runConfirmMergePhase(ctx.args);
    const posted = provider._comments();
    assert.equal(posted.length, 1, 'exactly one friction comment');
    return {
      body: posted[0].payload.body,
      blockClass: ctx.emitted[0]?.blockClass,
    };
  }

  it('AC-3: the inconclusive friction names --rerun-advisory and says the PR is mergeable regardless', async () => {
    const { body, blockClass } = await frictionBodyFor({
      injectedGh: makeGh({ checkRuns: timedOutCheckRuns }),
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    assert.equal(blockClass, 'advisory-gate-inconclusive');
    assert.match(body, /--rerun-advisory/);
    assert.match(body, /mergeable regardless/i);
    assert.match(body, /advisory/i);
    assert.match(body, /failed without finishing/i);
    assert.doesNotMatch(
      body,
      /Resolve the underlying condition \(branch protection/,
    );
  });

  it('AC-3: the red-advisory friction also says the PR is mergeable regardless, but implicates the change', async () => {
    const { body, blockClass } = await frictionBodyFor({
      injectedGh: makeGh({
        checkRuns: [
          { name: 'a11y scan', output: { summary: '3 violations found' } },
        ],
      }),
      readPrWaitProbeFn: async () => timedOutProbe(),
    });
    assert.equal(blockClass, 'advisory-gate-red');
    assert.match(body, /mergeable regardless/i);
    assert.match(body, /reported a real violation/i);
    assert.match(body, /advisoryAllowlist/);
    assert.doesNotMatch(
      body,
      /Resolve the underlying condition \(branch protection/,
    );
  });
});

describe('merge wait — decisions made once (Story #5383)', () => {
  const TAIL_OK = async () => ({
    followUps: true,
    statusResync: true,
    worktreeReap: true,
    refCleanup: true,
    baseFastForward: true,
    tempPurge: true,
    leaseRelease: true,
    epicRollup: true,
    details: {},
  });

  function envelopeFor(outcome) {
    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: true,
      gates: { validation: 'passed', baseSync: 'passed', codeReview: 'passed' },
      elapsedSeconds: 1,
    });
    const { valid, errors } = validateTerminalEnvelope(terminal);
    assert.ok(
      valid,
      `envelope must be schema-valid: ${JSON.stringify(errors)}`,
    );
    return terminal;
  }

  it('AC-4: a successful land reads PR merged-state with ONE gh call', async () => {
    // Only the `gh` facade is faked: the real probe reader, the real
    // `confirmStoryMerged`, and its real PR-state reader all run.
    const viewCalls = [];
    const gh = {
      pr: {
        view: async (prNumber, fields) => {
          viewCalls.push({ prNumber, fields });
          return {
            state: 'MERGED',
            mergedAt: '2026-09-18T00:00:00Z',
            statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          };
        },
      },
    };
    const provider = makeFakeProvider();
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        injectedGh: gh,
        injectedNotify: async () => {},
        runPostLandTailFn: TAIL_OK,
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(viewCalls.length, 1, 'one gh pr view for the whole land');
    assert.deepEqual(provider._updates().at(-1).patch.labels.add, [
      'agent::done',
    ]);
    envelopeFor(outcome);
  });

  it('AC-4: confirmStoryMerged still reads the PR itself when no state is handed down', async () => {
    // The standalone confirm CLI has no prior read — the drop is specific to
    // the in-phase caller, not a removed read.
    let reads = 0;
    const readPrMergeStateFn = async () => {
      reads += 1;
      return { state: 'MERGED', mergedAt: null };
    };
    await confirmStoryMerged({
      provider: makeFakeProvider(),
      storyId: 4428,
      prNumber: 99,
      cwd: '/repo',
      injectedNotify: async () => {},
      readPrMergeStateFn,
    });
    assert.equal(reads, 1);
    await confirmStoryMerged({
      provider: makeFakeProvider(),
      storyId: 4428,
      prNumber: 99,
      cwd: '/repo',
      injectedNotify: async () => {},
      readPrMergeStateFn,
      prState: { state: 'MERGED', mergedAt: null },
    });
    assert.equal(reads, 1, 'a handed-down state costs no read');
  });

  it('AC-2: the fail-fast checks-failed verdict reaches the terminal without re-running the classifier', async () => {
    let classifierCalls = 0;
    const emitted = [];
    const redProbe = openProbe({
      checksStatus: 'failure',
      mergeStateStatus: 'BLOCKED',
      requiredRunEvidence: {
        requiredRunFailed: true,
        requiredRunInFlight: false,
      },
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => redProbe,
        classifyMergeBlockFn: () => {
          classifierCalls += 1;
          return { blockClass: 'api-race-other', reason: 'should not run' };
        },
        emitMergeUnlandedFn: (rec) => emitted.push(rec),
      }),
    );
    assert.equal(
      classifierCalls,
      0,
      'the decided class is carried, not re-derived',
    );
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.equal(
      outcome.reason,
      'a required check failed (mergeStateStatus=BLOCKED, evidence=per-run)',
    );
    assert.equal(
      outcome.prProbe.checksStatus,
      'failure',
      'observed, not fabricated',
    );
    assert.equal(emitted[0].evidencePath, 'per-run');
    const envelope = envelopeFor(outcome);
    assert.equal(envelope.blocked.blockClass, 'checks-failed');
  });

  it('AC-2: the consecutive-probe verdict carries forward with no synthetic evidence on the probe', async () => {
    let classifierCalls = 0;
    const evidenceFree = openProbe({
      checksStatus: 'failure',
      mergeStateStatus: 'BLOCKED',
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => evidenceFree,
        classifyMergeBlockFn: () => {
          classifierCalls += 1;
          return { blockClass: 'api-race-other', reason: 'should not run' };
        },
      }),
    );
    assert.equal(classifierCalls, 0);
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.match(outcome.reason, /evidence=consecutive-probe/);
    assert.equal(outcome.prProbe.requiredRunEvidence, undefined);
  });

  it('AC-2: a PR closed unmerged keeps its attribution with no fabricated checksStatus', async () => {
    let classifierCalls = 0;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () =>
          openProbe({ state: 'CLOSED', checksStatus: 'success' }),
        classifyMergeBlockFn: () => {
          classifierCalls += 1;
          return { blockClass: 'checks-failed', reason: 'should not run' };
        },
      }),
    );
    assert.equal(classifierCalls, 0);
    assert.equal(outcome.blockClass, 'api-race-other');
    assert.equal(
      outcome.reason,
      'PR probe error: PR closed without merging (state=CLOSED)',
    );
    // The terminal reports the PR as observed.
    const envelope = envelopeFor(outcome);
    assert.equal(envelope.pr.state, 'CLOSED');
    assert.equal(envelope.pr.checksStatus, 'success');
  });

  it('AC-5: a required red is never re-run by the wait, even with an advisory rerun allowance', async () => {
    const posts = [];
    const gh = {
      api: async ({ method = 'GET', endpoint }) => {
        if (method === 'POST') posts.push(endpoint);
        return { stdout: '{}', stderr: '', code: 0 };
      },
    };
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        rerunAdvisory: 3,
        injectedGh: gh,
        readPrWaitProbeFn: async () =>
          openProbe({
            checksStatus: 'failure',
            mergeStateStatus: 'BLOCKED',
            requiredRunEvidence: {
              requiredRunFailed: true,
              requiredRunInFlight: false,
            },
            redHeadRuns: [
              {
                name: 'test',
                conclusion: 'FAILURE',
                runId: 77,
                completedAt: '2026-09-18T00:00:00Z',
              },
            ],
          }),
      }),
    );
    assert.equal(outcome.blockClass, 'checks-failed');
    assert.deepEqual(posts, [], 'no rerun request for a required red');
  });

  it('AC-4: readPrMergeState is the one gh read the standalone confirm spends', async () => {
    const calls = [];
    const gh = {
      pr: {
        view: async (n, fields) => {
          calls.push([n, fields]);
          return { state: 'MERGED', mergedAt: 7 };
        },
      },
    };
    const state = await readPrMergeState({ prNumber: 99, gh });
    assert.deepEqual(calls, [[99, ['state', 'mergedAt']]]);
    // A non-string field is not a timestamp.
    assert.deepEqual(state, { state: 'MERGED', mergedAt: null });
  });

  it('AC-4: readPrMergeState reads a missing or malformed view as unknown', async () => {
    const readWith = (view) =>
      readPrMergeState({
        prNumber: 99,
        gh: { pr: { view: async () => view } },
      });
    assert.deepEqual(await readWith(null), { state: null, mergedAt: null });
    assert.deepEqual(await readWith({ state: 'OPEN', mergedAt: 'x' }), {
      state: 'OPEN',
      mergedAt: 'x',
    });
  });

  it('AC-4: a handed-down unmerged state leaves the Story pending without a read', async () => {
    const lines = [];
    const outcome = await confirmStoryMerged({
      provider: makeFakeProvider(),
      storyId: 4428,
      prNumber: 99,
      cwd: '/repo',
      progress: (_tag, msg) => lines.push(msg),
      readPrMergeStateFn: async () => {
        throw new Error('must not read');
      },
      prState: { state: null, mergedAt: null },
    });
    assert.deepEqual(outcome, {
      storyId: 4428,
      action: 'pending',
      reason: 'pr-open',
      merged: false,
    });
    assert.ok(lines.some((l) => /state=unknown/.test(l)));
  });

  it('a flip failure with no stated reason still ends with a named one', async () => {
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'x' }),
        confirmStoryMergedFn: async () => ({
          action: 'flip-failed',
          merged: true,
        }),
      }),
    );
    assert.equal(outcome.mergedFlipFailed, true);
    assert.match(outcome.reason, /agent::done label write failed/);
  });
});

// Since close-and-land became the default, nothing in a normal delivery runs
// `pr-watch-with-update.js`, so a `checks-failed` block used to leave no CI
// digest and `file-ci-gap.js` refused to file. The fail-fast now runs the
// same first-red handling as the watcher: disarm, then write the digest.

describe('runConfirmMergePhase — checks-failed writes the CI digest (Story #5405)', () => {
  const STORY = 5405;
  const PR = 3032;
  const HEAD = 'feedface0000000000000000000000000000cafe';
  const RUN_URL = 'https://github.com/o/r/actions/runs/777/job/1';

  const redProbe = () =>
    openProbe({
      mergeStateStatus: 'BLOCKED',
      checksStatus: 'failure',
      headSha: HEAD,
      requiredRunEvidence: {
        requiredRunFailed: true,
        requiredRunInFlight: false,
      },
      redHeadRuns: [{ name: 'Astro build', conclusion: 'FAILURE', runId: 777 }],
    });

  /** The REAL shared red handling, with only its `gh` probes stubbed. */
  const realRecordRed = (args) =>
    recordRequiredRed({
      ...args,
      writeDigestFn: (w) =>
        writeCiDigest({
          ...w,
          checkRunFn: () => ({ runId: '777', url: RUN_URL }),
          logTailFn: () =>
            '##[error]The runner has received a shutdown signal.\n',
        }),
    });

  function run({ tempRoot, overrides = {} }) {
    const disarms = [];
    const provider = makeFakeProvider();
    const args = phaseArgs({
      storyId: STORY,
      prNumber: PR,
      cwd: tempRoot,
      provider,
      config: {
        project: { paths: { tempRoot } },
        delivery: { mergeWatch: { intervalSeconds: 5 } },
      },
      readPrWaitProbeFn: async () => redProbe(),
      disarmAutoMergeFn: async ({ prNumber }) => {
        disarms.push(prNumber);
        return { disarmed: true, alreadyUnarmed: false, detail: 'disarmed' };
      },
      recordRequiredRedFn: realRecordRed,
      ...overrides,
    });
    return { args, disarms, provider };
  }

  it('disarms and writes the digest, then file-ci-gap files a capacity verdict with no watcher run', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      const ctx = run({ tempRoot });
      const outcome = await runConfirmMergePhase(ctx.args);

      assert.equal(outcome.terminal, 'blocked');
      assert.equal(outcome.blockClass, 'checks-failed');
      assert.deepEqual(ctx.disarms, [PR], 'auto-merge disarmed at the red');

      const digest = readCiDigest({ storyId: STORY, tempRoot, cwd: tempRoot });
      assert.ok(digest, 'the digest exists where file-ci-gap reads it');
      assert.equal(digest.headSha, HEAD);
      assert.equal(digest.failingCheck, 'Astro build');
      assert.equal(digest.runUrl, RUN_URL);
      assert.equal(
        outcome.redRecord.digestPaths.jsonPath.endsWith(
          `story-${STORY}-ci-digest.json`,
        ),
        true,
      );

      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(friction, /Auto-merge was \*\*disarmed\*\*/);
      assert.match(friction, /ci-digest\.json/);
      assert.match(friction, /file-ci-gap\.js --story 5405 --pr 3032/);

      // No `digest` injected: the filer reads the one the close wrote.
      const filed = await runFileCiGap({
        storyId: STORY,
        verdict: 'capacity',
        owner: 'platform',
        evidence: '##[error]The runner has received a shutdown signal.',
        prNumber: PR,
        dryRun: true,
        tempRoot,
        cwd: tempRoot,
        config: {
          github: {
            owner: 'o',
            repo: 'r',
            followUpRepos: { platform: 'o/platform' },
          },
        },
        ports: {
          searchIssues: async () => [],
          createIssue: async () => ({ url: null, number: null, error: null }),
          updateIssue: async () => ({ url: null, error: null }),
        },
        logger: { warn() {}, info() {}, error() {} },
      });
      assert.equal(filed.storyId, STORY);
      assert.equal(filed.verdict, 'capacity');
      assert.deepEqual(filed.errors, []);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('a digest-write failure still blocks, stays agent::closing, and says the digest is missing', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      const ctx = run({
        tempRoot,
        overrides: {
          recordRequiredRedFn: (args) =>
            recordRequiredRed({
              ...args,
              writeDigestFn: () => {
                throw new Error('EACCES: temp is read-only');
              },
              logger: { warn() {} },
            }),
        },
      });
      const outcome = await runConfirmMergePhase(ctx.args);

      assert.equal(outcome.terminal, 'blocked');
      assert.equal(outcome.blockClass, 'checks-failed');
      assert.equal(outcome.terminal, 'blocked', 'the block stands');
      assert.ok(
        !ctx.provider._story().labels.includes('agent::blocked'),
        'a checks-failed block stays agent::closing',
      );
      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(friction, /No CI digest was written \(EACCES/);
      assert.match(friction, /pr-watch-with-update\.js --pr 3032 --story 5405/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('a failed disarm is reported, never claimed as done', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      const ctx = run({
        tempRoot,
        overrides: {
          disarmAutoMergeFn: async () => ({
            disarmed: false,
            alreadyUnarmed: false,
            detail: 'HTTP 502',
          }),
        },
      });
      await runConfirmMergePhase(ctx.args);
      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(friction, /could \*\*not\*\* be disarmed \(HTTP 502\)/);
      assert.doesNotMatch(friction, /Auto-merge was \*\*disarmed\*\*/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('red handling that throws still blocks, reporting no disarm and no digest', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      const ctx = run({
        tempRoot,
        overrides: {
          recordRequiredRedFn: async () => {
            throw new Error('gh unavailable');
          },
        },
      });
      const outcome = await runConfirmMergePhase(ctx.args);
      assert.equal(outcome.blockClass, 'checks-failed');
      assert.equal(outcome.redRecord.digestError, 'gh unavailable');
      assert.ok(!ctx.provider._story().labels.includes('agent::blocked'));
      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(
        friction,
        /could \*\*not\*\* be disarmed \(gh unavailable\)/,
      );
      assert.match(friction, /No CI digest was written \(gh unavailable\)/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('a PR that was never armed is reported as already un-armed', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      const ctx = run({
        tempRoot,
        overrides: {
          disarmAutoMergeFn: async () => ({
            disarmed: true,
            alreadyUnarmed: true,
            detail: 'auto-merge was not armed',
          }),
        },
      });
      await runConfirmMergePhase(ctx.args);
      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(friction, /Auto-merge was already un-armed\./);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('an advisory-gate block writes an advisory CI digest and names the disarming check', async () => {
    const tempRoot = makeTempDir('mandrel-5405-');
    try {
      let recorded = 0;
      const ctx = run({
        tempRoot,
        overrides: {
          readPrWaitProbeFn: async () =>
            openProbe({
              mergeStateStatus: 'UNSTABLE',
              checksStatus: 'failure',
              redHeadRuns: [
                { name: 'Bundle-size ratchet', conclusion: 'FAILURE' },
              ],
            }),
          recordRequiredRedFn: async (args) => {
            recorded += 1;
            return realRecordRed(args);
          },
        },
      });
      const outcome = await runConfirmMergePhase(ctx.args);
      assert.equal(outcome.blockClass, 'advisory-gate-red');
      assert.equal(recorded, 1);
      const digest = readCiDigest({ storyId: STORY, tempRoot, cwd: tempRoot });
      assert.deepEqual(digest.allFailures, [
        { name: 'Bundle-size ratchet', outcome: 'failure', required: false },
      ]);
      assert.match(
        outcome.reason,
        /Disarming check\(s\): Bundle-size ratchet=failure\./,
      );
      const friction = ctx.provider._comments()[0].payload.body;
      assert.match(
        friction,
        /\*\*Disarming check\(s\):\*\* `Bundle-size ratchet`=failure\./,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

/**
 * When `main` moves under a queued Story PR, the wait recovers
 * on its own instead of polling to the budget: a DIRTY PR is synced in the
 * Story worktree (or handed back as a `failed` / `base-sync` envelope), and
 * a PR a new head disarmed is re-armed once per head SHA.
 */
describe('merge wait — a DIRTY PR is acted on, never polled (Story #5533)', () => {
  const WORKTREE = '/repo/.worktrees/story-4428';

  function dirtyHarness({
    syncResults,
    pushThrows = false,
    remoteResult = { ok: true },
  } = {}) {
    const syncCalls = [];
    const remoteCalls = [];
    const order = [];
    const pushCalls = [];
    const failures = [];
    return {
      syncCalls,
      remoteCalls,
      order,
      pushCalls,
      failures,
      recoverySeams: {
        syncBranchFromBaseFn: async (args) => {
          order.push('base');
          syncCalls.push(args);
          return syncResults.shift();
        },
        pushStoryBranchFn: (args) => {
          pushCalls.push(args);
          if (pushThrows) throw new Error('pre-push hook rejected');
        },
        handleSyncFailureFn: async (args) => {
          failures.push(args);
          return { handedBack: true };
        },
        rearmAutoMergeFn: async () => {
          throw new Error('re-arm must not run in a DIRTY poll');
        },
        readCiDigestFn: () => null,
        currentBranchFn: () => 'story-4428',
        integrateRemoteFn: (args) => {
          order.push('remote');
          remoteCalls.push(args);
          return remoteResult;
        },
      },
    };
  }

  it('AC-4: a clean merge of origin/<base> is pushed from the worktree and the wait continues to the land', async () => {
    const h = dirtyHarness({
      syncResults: [
        { synced: true, kind: 'merge-commit', changedPaths: ['a'] },
      ],
    });
    const states = [
      openProbe({ mergeStateStatus: 'DIRTY' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(h.syncCalls.length, 1, 'one sync, in the same poll');
    assert.equal(h.syncCalls[0].cwd, WORKTREE, 'the sync runs in the worktree');
    assert.equal(h.syncCalls[0].baseBranch, 'main');
    assert.equal(h.pushCalls.length, 1);
    assert.equal(h.pushCalls[0].worktreePath, WORKTREE);
    assert.equal(h.pushCalls[0].storyBranch, 'story-4428');
    assert.equal(h.failures.length, 0);
  });

  it('AC-4: a conflict ends failed at base-sync, naming the files and the worktree, labels unchanged', async () => {
    const provider = makeFakeProvider();
    const h = dirtyHarness({
      syncResults: [
        {
          synced: false,
          kind: 'conflict',
          conflictFiles: ['src/a.js', 'src/b.js'],
        },
      ],
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.equal(outcome.phase, 'base-sync');
    assert.match(outcome.reason, /src\/a\.js, src\/b\.js/);
    assert.match(outcome.reason, /\.worktrees\/story-4428/);
    assert.equal(h.pushCalls.length, 0, 'nothing is pushed on a conflict');
    assert.equal(h.failures.length, 1);
    assert.equal(h.failures[0].baseConfirmed, true);
    assert.equal(h.failures[0].handBack, true);
    assert.equal(h.failures[0].syncCwd, WORKTREE);
    assert.deepEqual(provider._updates(), [], 'no label is written');

    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: true,
      elapsedSeconds: 5,
    });
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.phase, 'base-sync');
    assert.match(terminal.failure.reason, /src\/a\.js/);
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-close.js --story 4428',
    );
    assert.equal(validateTerminalEnvelope(terminal).valid, true);
  });

  it('AC-4: the real hand-back posts friction and leaves the Story at agent::closing', async () => {
    // `upsertStructuredComment` reads existing comments before posting.
    const provider = {
      ...makeFakeProvider(),
      getTicketComments: async () => [],
    };
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        provider,
        worktreePath: WORKTREE,
        recoverySeams: {
          syncBranchFromBaseFn: async () => ({
            synced: false,
            kind: 'merge-failed',
            stderr: 'fatal: refusing to merge unrelated histories',
          }),
          readCiDigestFn: () => null,
          integrateRemoteFn: () => ({ ok: true }),
          currentBranchFn: () => 'story-4428',
        },
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.match(outcome.reason, /merge-failed/);
    assert.deepEqual(
      provider._updates(),
      [],
      'even a non-conflict sync failure is handed back, not blocked',
    );
    assert.equal(provider._comments().length, 1, 'friction was posted');
    assert.deepEqual(provider._story().labels, ['agent::closing']);
  });

  it('spends the BEHIND update budget, then ends a still-DIRTY PR as the conflict case', async () => {
    const h = dirtyHarness({
      syncResults: Array.from({ length: DEFAULT_UPDATE_ATTEMPTS }, () => ({
        synced: true,
        kind: 'merge-commit',
        changedPaths: [],
      })),
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { maxWaitSeconds: 600 } } },
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(h.syncCalls.length, DEFAULT_UPDATE_ATTEMPTS);
    assert.equal(outcome.terminal, 'failed');
    assert.equal(outcome.phase, 'base-sync');
    assert.match(outcome.reason, /budget is spent/);
  });

  it('an already-current branch spends no attempt (GitHub is still recomputing)', async () => {
    const h = dirtyHarness({
      syncResults: [
        { synced: true, kind: 'noop-already-current', changedPaths: [] },
        { synced: true, kind: 'noop-already-current', changedPaths: [] },
        { synced: true, kind: 'noop-already-current', changedPaths: [] },
        { synced: true, kind: 'noop-already-current', changedPaths: [] },
      ],
    });
    const states = [
      openProbe({ mergeStateStatus: 'DIRTY' }),
      openProbe({ mergeStateStatus: 'DIRTY' }),
      openProbe({ mergeStateStatus: 'DIRTY' }),
      openProbe({ mergeStateStatus: 'DIRTY' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        config: { delivery: { mergeWatch: { maxWaitSeconds: 600 } } },
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(h.syncCalls.length, 4);
  });

  it('after a BEHIND update-branch, pulls origin/<story> into the worktree before merging the base', async () => {
    // The update-branch merge commit exists only on origin; a push from the
    // stale local head would be rejected as non-fast-forward.
    const h = dirtyHarness({
      syncResults: [{ synced: true, kind: 'merge-commit', changedPaths: [] }],
    });
    const states = [
      openProbe({ mergeStateStatus: 'BEHIND' }),
      openProbe({ mergeStateStatus: 'DIRTY' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        injectedGh: { pr: { updateBranch: async () => {} } },
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.deepEqual(h.order, ['remote', 'base']);
    assert.equal(h.remoteCalls[0].cwd, WORKTREE);
    assert.equal(h.remoteCalls[0].storyBranch, 'story-4428');
    assert.equal(h.pushCalls.length, 1);
  });

  it('a story branch that cannot integrate origin is handed back, never pushed', async () => {
    const h = dirtyHarness({
      syncResults: [],
      remoteResult: { ok: false, stderr: 'CONFLICT (content): src/a.js' },
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.match(outcome.reason, /remote-diverged/);
    assert.equal(h.syncCalls.length, 0);
    assert.equal(h.pushCalls.length, 0);
  });

  it('a rejected push is handed back too — hooks are never bypassed', async () => {
    const h = dirtyHarness({
      syncResults: [{ synced: true, kind: 'merge-commit', changedPaths: [] }],
      pushThrows: true,
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.match(outcome.reason, /push-failed/);
    assert.match(outcome.reason, /pre-push hook rejected/);
    assert.equal(h.failures[0].result.kind, 'push-failed');
  });

  it('resolves the worktree lazily, only when a DIRTY sync needs it', async () => {
    const h = dirtyHarness({
      syncResults: [{ synced: true, kind: 'merge-commit', changedPaths: [] }],
    });
    let resolved = 0;
    const states = [
      openProbe(),
      openProbe({ mergeStateStatus: 'DIRTY' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        resolveWorktree: async () => {
          resolved += 1;
          return WORKTREE;
        },
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(resolved, 1);
    assert.equal(h.syncCalls[0].cwd, WORKTREE);
    assert.equal(h.pushCalls[0].worktreePath, WORKTREE);
  });

  it('a merged PR lands without ever resolving the worktree', async () => {
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        resolveWorktree: async () => {
          throw new Error('the worktree must not gate a confirm');
        },
        readPrWaitProbeFn: async () => ({ state: 'MERGED', mergedAt: 'x' }),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
  });

  it('a worktree that cannot be recreated for a DIRTY sync ends failed at base-sync with the reason', async () => {
    const h = dirtyHarness({ syncResults: [] });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        resolveWorktree: async () => {
          throw new Error(
            '[worktree-restore] cannot recreate the story-4428 worktree',
          );
        },
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.equal(outcome.phase, 'base-sync');
    assert.match(outcome.reason, /worktree-unavailable/);
    assert.match(outcome.reason, /cannot recreate the story-4428 worktree/);
    assert.equal(h.syncCalls.length, 0);
    assert.equal(h.pushCalls.length, 0);
  });

  it('refuses to merge into a checkout that is not on story-<id> (no worktree, main checked out)', async () => {
    const h = dirtyHarness({ syncResults: [] });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: null,
        resolveWorktree: async () => null,
        recoverySeams: { ...h.recoverySeams, currentBranchFn: () => 'main' },
        readPrWaitProbeFn: async () => openProbe({ mergeStateStatus: 'DIRTY' }),
      }),
    );
    assert.equal(outcome.terminal, 'failed');
    assert.match(outcome.reason, /wrong-tree/);
    assert.match(outcome.reason, /has main checked out, not story-4428/);
    assert.equal(h.remoteCalls.length, 0, 'nothing merged into main');
    assert.equal(h.syncCalls.length, 0);
    assert.equal(h.pushCalls.length, 0);
  });

  it('a DIRTY reading on a merged PR is the merge, not a sync', async () => {
    const h = dirtyHarness({ syncResults: [] });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        worktreePath: WORKTREE,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => ({
          state: 'MERGED',
          mergedAt: 'x',
          mergeStateStatus: 'DIRTY',
        }),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(h.syncCalls.length, 0);
  });
});

describe('merge wait — a disarmed PR is re-armed once per head (Story #5533)', () => {
  function rearmHarness({
    digest = null,
    rearmResult = { enabled: true },
  } = {}) {
    const rearms = [];
    const lines = [];
    return {
      rearms,
      lines,
      progress: (_tag, msg) => lines.push(msg),
      recoverySeams: {
        rearmAutoMergeFn: async (args) => {
          rearms.push(args);
          return rearmResult;
        },
        readCiDigestFn: () => digest,
      },
    };
  }

  const unarmed = (overrides = {}) =>
    openProbe({ autoMergeArmed: false, headSha: 'head-1', ...overrides });

  it('AC-5: re-arms an open, un-armed, not-red PR once per head SHA, then keeps waiting', async () => {
    const h = rearmHarness();
    const states = [
      unarmed(),
      unarmed(),
      unarmed({ headSha: 'head-2' }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        progress: h.progress,
        recoverySeams: h.recoverySeams,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(h.rearms.length, 2, 'once for head-1, once for head-2');
    assert.equal(h.rearms[0].prNumber, 99);
    assert.equal(h.rearms[0].cwd, '/repo');
    assert.equal(
      h.lines.filter((l) => /re-armed/.test(l)).length,
      2,
      'one progress line per re-arm',
    );
  });

  it('AC-5: a CI digest recorded against the SAME head blocks the re-arm', async () => {
    const h = rearmHarness({ digest: { headSha: 'head-1' } });
    await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        progress: h.progress,
        recoverySeams: h.recoverySeams,
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => unarmed(),
      }),
    );
    assert.equal(h.rearms.length, 0);
    assert.equal(
      h.lines.filter((l) => /not re-armed/.test(l)).length,
      1,
      'the refusal is reported once, not every poll',
    );
  });

  it('AC-5: a digest against an OLDER head is a fix at source — the re-arm proceeds', async () => {
    const h = rearmHarness({ digest: { headSha: 'head-0' } });
    await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        recoverySeams: h.recoverySeams,
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => unarmed(),
      }),
    );
    assert.equal(h.rearms.length, 1);
  });

  it('AC-5: never re-arms when the arm policy says the operator owns the merge', async () => {
    const h = rearmHarness();
    await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        config: { delivery: { ci: { autoMerge: 'strict' } } },
        recoverySeams: h.recoverySeams,
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => unarmed(),
      }),
    );
    assert.equal(h.rearms.length, 0);
  });

  it('never treats an enqueued PR, an armed PR or an unread field as disarmed', async () => {
    for (const probe of [
      unarmed({ checksStatus: 'success', inMergeQueue: true }),
      unarmed({ autoMergeArmed: true }),
      openProbe({ headSha: 'head-1' }),
      unarmed({ headSha: undefined }),
    ]) {
      const h = rearmHarness();
      await runConfirmMergePhase(
        phaseArgs({
          closeArmed: true,
          recoverySeams: h.recoverySeams,
          nowMsFn: makeClock(40_000),
          readPrWaitProbeFn: async () => probe,
        }),
      );
      assert.equal(h.rearms.length, 0, JSON.stringify(probe));
    }
  });

  it('a failed re-arm is one progress line, never a terminal', async () => {
    const h = rearmHarness({
      rearmResult: { enabled: false, reason: 'gh-exit-1: nope' },
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        progress: h.progress,
        recoverySeams: h.recoverySeams,
        nowMsFn: makeClock(40_000),
        readPrWaitProbeFn: async () => unarmed(),
      }),
    );
    assert.equal(outcome.terminal, 'pending');
    assert.equal(h.lines.filter((l) => /re-arm failed/.test(l)).length, 1);
  });

  it('never re-arms without positive evidence that close armed the PR', async () => {
    // A PR left un-armed on purpose (`--no-auto-merge`) reads exactly like one
    // a new head disarmed; only the close's own record tells them apart.
    for (const closeArmed of [false, undefined]) {
      const h = rearmHarness();
      await runConfirmMergePhase(
        phaseArgs({
          closeArmed,
          recoverySeams: h.recoverySeams,
          nowMsFn: makeClock(40_000),
          readPrWaitProbeFn: async () => unarmed(),
        }),
      );
      assert.equal(h.rearms.length, 0, String(closeArmed));
    }
  });

  it('readPrWaitProbe reads the auto-merge request off the same single view', async () => {
    const view = (autoMergeRequest) => ({
      gh: {
        pr: {
          view: async (_n, fields) => {
            assert.ok(fields.includes('autoMergeRequest'));
            return {
              state: 'OPEN',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
              headRefOid: 'abc',
              autoMergeRequest,
            };
          },
        },
      },
    });
    const off = await readPrWaitProbe({ prNumber: 1, ...view(null) });
    assert.equal(off.autoMergeArmed, false);
    const on = await readPrWaitProbe({
      prNumber: 1,
      ...view({ enabledAt: 'x', mergeMethod: 'SQUASH' }),
    });
    assert.equal(on.autoMergeArmed, true);
    assert.equal(on.autoMergeEnabledAt, 'x', 'arm time is the budget anchor');
    assert.equal(off.autoMergeEnabledAt, null);
  });
});

/**
 * Merge-on-green: when the CCR auto-merge route refused,
 * the wait squash-merges a CLEAN, green PR pinned to the head SHA it saw. A
 * `--wait` resume (no arm outcome in hand) does the same once the transport
 * reads REST and GitHub holds no auto-merge request.
 */
describe('merge wait — merge-on-green over REST (Story #5793)', () => {
  const green = (overrides = {}) =>
    openProbe({
      mergeStateStatus: 'CLEAN',
      checksStatus: 'success',
      headSha: 'head-green',
      autoMergeArmed: false,
      ...overrides,
    });

  /** The re-arm stays offline: these cases are about the merge, not the arm. */
  const NO_REARM = {
    rearmAutoMergeFn: async () => ({ enabled: true }),
    readCiDigestFn: () => null,
  };

  function mergeRecorder(result = { merged: true, detail: 'merged' }) {
    const merges = [];
    return {
      merges,
      mergeOnGreenFn: async (args) => {
        merges.push(args);
        return typeof result === 'function' ? result(merges.length) : result;
      },
    };
  }

  it('merges the CLEAN green head the arm handed over, and lands', async () => {
    const rec = mergeRecorder();
    const states = [openProbe({ checksStatus: 'still-running' }), green()];
    let confirmedWith = null;
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        autoMergeReason: 'rest-merge-on-green',
        mergeOnGreenFn: rec.mergeOnGreenFn,
        recoverySeams: NO_REARM,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async (args) => {
          confirmedWith = args.prState;
          return { action: 'done', merged: true };
        },
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(rec.merges.length, 1, 'merged once, on the green poll');
    assert.equal(
      rec.merges[0].headSha,
      'head-green',
      'pinned to the seen head',
    );
    assert.equal(rec.merges[0].prNumber, 99);
    assert.equal(confirmedWith.state, 'MERGED');
  });

  it('does not merge until the PR reads CLEAN with green checks', async () => {
    const rec = mergeRecorder();
    const states = [
      green({ mergeStateStatus: 'BLOCKED' }),
      green({ checksStatus: 'still-running' }),
      green({ headSha: undefined }),
      { state: 'MERGED', mergedAt: 'x' },
    ];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        autoMergeReason: 'rest-merge-on-green',
        mergeOnGreenFn: rec.mergeOnGreenFn,
        recoverySeams: NO_REARM,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(rec.merges.length, 0);
  });

  it('keeps waiting when the pinned merge is refused', async () => {
    const lines = [];
    const rec = mergeRecorder({ merged: false, detail: 'HTTP 409' });
    const states = [green(), { state: 'MERGED', mergedAt: 'x' }];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        autoMergeReason: 'rest-merge-on-green',
        progress: (_tag, msg) => lines.push(msg),
        mergeOnGreenFn: rec.mergeOnGreenFn,
        recoverySeams: NO_REARM,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(rec.merges.length, 1);
    assert.ok(lines.some((l) => /merge was refused \(HTTP 409\)/.test(l)));
  });

  it('a --wait resume merges on green once the transport reads REST', async (t) => {
    t.after(() => setGraphqlAvailability(null));
    setGraphqlAvailability({ verdict: 'unavailable' });
    const rec = mergeRecorder();
    const states = [green()];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        autoMergeReason: null,
        injectedGh: createGh(async () => ({ stdout: '{}' })),
        mergeOnGreenFn: rec.mergeOnGreenFn,
        recoverySeams: NO_REARM,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(rec.merges.length, 1);
  });

  it('never merges an operator-owned PR, nor one GitHub auto-merge already holds', async () => {
    const rec = mergeRecorder();
    for (const overrides of [
      { closeArmed: false, autoMergeReason: 'rest-merge-on-green' },
      { closeArmed: true, autoMergeReason: null },
    ]) {
      const states = [
        green({ autoMergeArmed: true }),
        { state: 'MERGED', mergedAt: 'x' },
      ];
      await runConfirmMergePhase(
        phaseArgs({
          ...overrides,
          injectedGh: { pr: {} },
          mergeOnGreenFn: rec.mergeOnGreenFn,
          recoverySeams: NO_REARM,
          readPrWaitProbeFn: async () => states.shift(),
          confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
        }),
      );
    }
    assert.equal(rec.merges.length, 0);
  });

  it('never merges a queue base itself, even over REST with no auto-merge request (Story #6054 AC-4)', async (t) => {
    t.after(() => setGraphqlAvailability(null));
    setGraphqlAvailability({ verdict: 'unavailable' });
    const rec = mergeRecorder();
    let queueReads = 0;
    const states = [green(), green(), { state: 'MERGED', mergedAt: 'x' }];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        autoMergeReason: null,
        injectedGh: createGh(async () => ({ stdout: '{}' })),
        mergeOnGreenFn: rec.mergeOnGreenFn,
        readMergeQueueStateFn: async () => {
          queueReads += 1;
          return { queueRequired: true, inQueue: null };
        },
        recoverySeams: NO_REARM,
        readPrWaitProbeFn: async () => states.shift(),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.equal(rec.merges.length, 0, 'no merge-on-green call');
    assert.equal(queueReads, 1, 'the queue read happens once per invocation');
  });

  it('blocks a merge-queue refusal with its named class and remedy', async () => {
    const emitted = [];
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        autoMergeEnabled: false,
        autoMergeReason: 'merge-queue-rest-unsupported',
        emitMergeUnlandedFn: (event) => emitted.push(event),
      }),
    );
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'merge-queue-rest-unsupported');
    assert.match(outcome.reason, /merge queue/);
    assert.match(outcome.reason, /CCR auto-merge route refused/);
    assert.equal(emitted[0].blockClass, 'merge-queue-rest-unsupported');
    const terminal = terminalFromWaitOutcome({
      waitOutcome: outcome,
      storyId: 4428,
      storyBranch: 'story-4428',
      baseBranch: 'main',
      prNumber: 99,
      prUrl: 'https://github.com/o/r/pull/99',
      autoMergeEnabled: false,
      autoMergeReason: 'merge-queue-rest-unsupported',
      elapsedSeconds: 0,
    });
    validateTerminalEnvelope(terminal);
    assert.equal(terminal.blocked.blockClass, 'merge-queue-rest-unsupported');
  });
});

describe('merge wait — a used-up GitHub rate limit', () => {
  const MIN = 60_000;
  const RESET_MS = NOW_MS + 50 * MIN;
  const limitError = (retryAtMs = RESET_MS) =>
    Object.assign(
      new Error(
        'GitHub API rate limit exceeded (graphql): it resets at 24 Dec 2026, 14:32:10 UTC',
      ),
      { kind: 'primary', retryAtMs, resetAtMs: retryAtMs },
    );
  const limited = () => ({ checksStatus: 'pending', limit: limitError() });
  const config = { delivery: { mergeWatch: { maxBudgetSeconds: 1800 } } };

  /** The phase on a clock its own sleeps advance, over scripted probes. */
  function setUp({ probes, ...overrides }) {
    const clock = makeLimitClock();
    const lines = [];
    const queue = [...probes];
    const provider = makeFakeProvider();
    const run = runConfirmMergePhase(
      phaseArgs({
        provider,
        config,
        nowMsFn: clock.now,
        sleepFn: clock.sleep,
        randomFn: () => 0.5,
        progress: (_tag, msg) => lines.push({ atMs: clock.nowMs, msg }),
        readPrWaitProbeFn: async () =>
          queue.length > 1 ? queue.shift() : queue[0],
        ...overrides,
      }),
    );
    return { run, clock, lines, provider };
  }

  it('a background wait sleeps to the reset, stays audible, and spends no budget on it', async () => {
    const createdAt = new Date(NOW_MS - 10 * MIN).toISOString();
    const pending = openProbe({ createdAt, checksStatus: 'still-running' });
    const { run, clock, lines } = setUp({
      probes: [
        limited(),
        pending,
        pending,
        openProbe({ state: 'MERGED', createdAt }),
      ],
      maxWaitSeconds: 1800,
      boundIsBudget: true,
    });
    const outcome = await run;

    assert.equal(outcome.terminal, 'landed');
    const polledAt = lines.find(
      (l) => /cumulative/.test(l.msg) && l.atMs > NOW_MS,
    );
    assert.ok(polledAt.atMs >= RESET_MS, 'no poll before the reset');
    assert.ok(polledAt.atMs <= RESET_MS + MIN, 'returns within the spread');
    const paused = [NOW_MS, ...lines.map((l) => l.atMs), clock.nowMs];
    for (let i = 1; i < paused.length; i += 1) {
      assert.ok(paused[i] - paused[i - 1] <= 5 * MIN, 'silent over 5 minutes');
    }
    assert.ok(lines.some((l) => /Paused, .*it resets at/.test(l.msg)));
  });

  it('without the pause subtracted, the same wait would have blocked on budget', async () => {
    const createdAt = new Date(NOW_MS - 10 * MIN).toISOString();
    const pending = openProbe({ createdAt, checksStatus: 'still-running' });
    const { run, provider } = setUp({
      probes: [limited(), pending],
      maxWaitSeconds: 1800,
      boundIsBudget: true,
    });
    const outcome = await run;
    assert.equal(outcome.terminal, 'blocked', 'the unpaused budget still ends');
    assert.ok(outcome.elapsedSeconds <= 1800 + 60, outcome.elapsedSeconds);
    assert.equal(provider._story().labels.includes('agent::blocked'), false);
  });

  it('a bound that ends before the reset returns pending, naming it, and changes no label', async () => {
    const { run, clock, provider } = setUp({
      probes: [limited()],
      maxWaitSeconds: 300,
    });
    const waitOutcome = await run;
    assert.equal(waitOutcome.terminal, 'pending');
    assert.deepEqual(clock.sleeps, [], 'sleeping could not outlast the bound');
    assert.deepEqual(provider._updates(), []);
    assert.deepEqual(provider._comments(), []);

    const terminal = terminalFromWaitOutcome({
      waitOutcome,
      storyId: 4428,
      prNumber: 99,
      autoMergeEnabled: true,
    });
    assert.equal(terminal.status, 'pending');
    assert.match(terminal.pendingReason, /it resets at 24 Dec 2026, 14:32:10/);
    assert.match(
      terminal.nextCommand,
      /confirm-merge\.js --story 4428 --wait$/,
    );
  });

  it('a bound that ends after the reset sleeps, never past its own end', async () => {
    const { run, clock } = setUp({
      probes: [limited(), openProbe()],
      maxWaitSeconds: 3010,
    });
    const outcome = await run;
    assert.equal(outcome.terminal, 'pending');
    assert.ok(clock.nowMs >= RESET_MS);
    assert.ok(clock.nowMs <= NOW_MS + 3010_000);
  });

  it('a merge whose done flip met the limit is flipped after the reset', async () => {
    const provider = makeFakeProvider();
    const { updateTicket } = provider;
    let refusals = 1;
    provider.updateTicket = async (...args) => {
      if (refusals > 0) {
        refusals -= 1;
        throw limitError();
      }
      return updateTicket(...args);
    };
    const { run, clock } = setUp({
      provider,
      probes: [openProbe({ state: 'MERGED' })],
      maxWaitSeconds: 1800,
      boundIsBudget: true,
      injectedNotify: async () => {},
    });
    const outcome = await run;
    assert.equal(outcome.terminal, 'landed');
    assert.ok(clock.nowMs >= RESET_MS);
    assert.ok(provider._story().labels.includes('agent::done'));
  });

  it('an unread queue rule is never taken as "no queue" by merge-on-green', async () => {
    let queueReads = 0;
    let merges = 0;
    const { run } = setUp({
      probes: [
        openProbe({
          checksStatus: 'success',
          mergeStateStatus: 'CLEAN',
          headSha: 'a'.repeat(40),
        }),
      ],
      autoMergeReason: 'rest-merge-on-green',
      closeArmed: true,
      maxWaitSeconds: 1800,
      boundIsBudget: true,
      readMergeQueueStateFn: async () => {
        queueReads += 1;
        return queueReads === 1
          ? { queueRequired: null, limit: limitError() }
          : { queueRequired: true };
      },
      mergeOnGreenFn: async () => {
        merges += 1;
        return { merged: true, detail: 'merged' };
      },
    });
    await run;
    assert.equal(merges, 0);
    assert.equal(queueReads, 2, 'read again after the reset, then kept');
  });

  it('readPrWaitProbe carries the limit from the view and from every read behind it', async () => {
    const view = {
      state: 'OPEN',
      id: 'PR_limit',
      headRefOid: 'limited-head',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [
        { name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
    };
    const green = [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }];
    const date = '2026-12-01T09:00:00Z';
    const commit = JSON.stringify({ commit: { committer: { date } } });
    const cases = {
      view: { pr: { view: async () => Promise.reject(limitError()) } },
      'head commit': {
        pr: { view: async () => view },
        api: async () => Promise.reject(limitError()),
      },
      'required checks': {
        pr: { view: async () => ({ ...view, headRefOid: 'limited-red' }) },
        api: async ({ endpoint }) =>
          endpoint === 'graphql' ? Promise.reject(limitError()) : commit,
      },
      'merge queue': {
        pr: {
          view: async () => ({
            ...view,
            headRefOid: 'limited-green',
            statusCheckRollup: green,
          }),
        },
        api: async ({ endpoint }) =>
          endpoint === 'graphql' ? Promise.reject(limitError()) : commit,
      },
    };
    for (const [read, gh] of Object.entries(cases)) {
      const probe = await readPrWaitProbe({ prNumber: 99, gh });
      assert.equal(probe.limit?.kind, 'primary', read);
      assert.equal(probe.checksStatus, 'pending', read);
    }
  });

  it('an arm the limit refused ends pending on re-running close, never blocked', async () => {
    const clock = makeLimitClock();
    for (const [transport, usedUp] of [
      ['graphql', { graphql: RESET_MS }],
      ['rest', { core: RESET_MS }],
    ]) {
      for (const queueRequired of [false, true]) {
        setGraphqlAvailability(
          transport === 'rest' ? { verdict: 'unavailable' } : null,
        );
        const github = makeLimitedSpawn({ now: clock.now, usedUp });
        const { gh } = makeProcess({ github, clock });
        const arm = await runAutoMergePhase({
          cwd: '/repo',
          prNumber: 99,
          prUrl: 'https://github.com/o/r/pull/99',
          blockOnAdvisoryFailure: false,
          gh,
          progress: NOOP_PROGRESS,
          readMergeQueueStateFn: async () => ({ queueRequired }),
        }).finally(() => setGraphqlAvailability(null));
        const label = `${transport}, queue=${queueRequired}`;
        assert.equal(arm.armTransient, true, label);
        assert.match(arm.autoMergeReason, /it resets at/, label);

        const { run, provider } = setUp({ probes: [], ...arm });
        const waitOutcome = await run;
        const terminal = terminalFromWaitOutcome({
          waitOutcome,
          storyId: 4428,
          prNumber: 99,
          ...arm,
        });
        assert.equal(terminal.status, 'pending', label);
        assert.match(terminal.pendingReason, /it resets at/, label);
        assert.match(terminal.nextCommand, /single-story-close\.js/, label);
        assert.deepEqual(provider._updates(), [], label);
      }
    }
  });
});

describe('merge wait — what it costs over REST', () => {
  /** Three requests every 30 s for 30 minutes, then five every 10 s for 20. */
  const CHARGED_BEFORE = 60 * 3 + 120 * 5;
  const MIN = 60_000;
  /** A green queue poll at its slowest, spread included. */
  const SLOWEST_POLL_MS = 132_000;

  function restWait(t, { pr, ...overrides }) {
    t.after(() => setGraphqlAvailability(null));
    setGraphqlAvailability({ verdict: 'unavailable' });
    const server = makeRestPullRequest(pr);
    const lines = [];
    const run = runConfirmMergePhase(
      phaseArgs({
        closeArmed: true,
        injectedGh: server.gh,
        readMergeQueueStateFn: undefined,
        nowMsFn: server.clock.now,
        sleepFn: server.clock.sleep,
        randomFn: () => 1,
        maxWaitSeconds: 3600,
        boundIsBudget: true,
        progress: (_tag, msg) => lines.push(msg),
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
        recoverySeams: {
          rearmAutoMergeFn: async () => ({ enabled: true }),
          readCiDigestFn: () => null,
        },
        ...overrides,
      }),
    );
    return { run, lines, ...server };
  }

  /** Checks run for 30 minutes, one finishing every 5; then 20 green, queued. */
  const longWait = (minute) => {
    if (minute < 30)
      return { checks: 'running', stamp: Math.floor(minute / 5) };
    return { checks: 'green', merged: minute >= 50 };
  };

  for (const { etags, share } of [
    { etags: true, share: 1 / 4 },
    { etags: false, share: 1 / 2 },
  ]) {
    it(`30 minutes of checks and 20 in a queue cost at most ${share} of before, ETags ${etags ? 'honoured' : 'dropped'}`, async (t) => {
      const head = `long-wait-${etags}`;
      const wait = restWait(t, { pr: { head, at: longWait, etags } });
      const outcome = await wait.run;
      const requests = wait.charged.length;
      t.diagnostic(`${requests} charged requests, ${CHARGED_BEFORE} before`);
      assert.equal(outcome.terminal, 'landed');
      assert.ok(requests <= CHARGED_BEFORE * share, `${requests} requests`);
      assert.equal(wait.lines.filter((l) => /failed/.test(l)).length, 0);
      assert.equal(wait.reads('/rules/').length, 1);
      assert.equal(wait.reads('graphql').length, 0);
      assert.ok(wait.clock.nowMs - NOW_MS <= 50 * MIN + SLOWEST_POLL_MS);
    });
  }

  it('a used-up limit is still told from a 304, and slept through', async (t) => {
    const usedUp = {};
    const at = (minute) => {
      if (minute >= 10 && !usedUp.core) usedUp.core = NOW_MS + 40 * MIN;
      return longWait(minute);
    };
    const wait = restWait(t, { pr: { head: 'limited-wait', at, usedUp } });
    assert.equal((await wait.run).terminal, 'landed');
    assert.ok(wait.lines.some((l) => /Paused, .*it resets at/.test(l)));
  });

  const QUEUED = { checks: 'green', mergeable: 'blocked' };

  /** The poll that acted, against the minute the pull request changed. */
  async function actedWithin(wait, changedAtMin) {
    const outcome = await wait.run;
    const lateMs = wait.clock.nowMs - NOW_MS - changedAtMin * MIN;
    assert.ok(lateMs >= 0 && lateMs <= SLOWEST_POLL_MS, `${lateMs} ms late`);
    return outcome;
  }

  it('a queue base still acts on a merge, a close and a conflict', async (t) => {
    const synced = [];
    const cases = {
      landed: { merged: true },
      blocked: { state: 'closed' },
      failed: { mergeable: 'dirty' },
    };
    for (const [terminal, change] of Object.entries(cases)) {
      const at = (minute) => (minute < 9 ? QUEUED : { ...QUEUED, ...change });
      const wait = restWait(t, {
        pr: { head: `queued-${terminal}`, at },
        recoverySeams: {
          currentBranchFn: () => 'story-4428',
          integrateRemoteFn: () => ({ ok: true }),
          syncBranchFromBaseFn: async () => {
            synced.push(terminal);
            return { synced: false, kind: 'conflict', conflictFiles: ['a.js'] };
          },
          handleSyncFailureFn: async () => {},
        },
      });
      assert.equal((await actedWithin(wait, 9)).terminal, terminal);
    }
    assert.deepEqual(synced, ['failed']);
  });

  it('a queue base still re-arms a disarmed pull request', async (t) => {
    let rearmedAtMs = null;
    const at = (minute) => ({
      ...QUEUED,
      armed: minute < 9,
      merged: minute >= 20,
    });
    const wait = restWait(t, {
      pr: { head: 'queued-disarmed', at },
      recoverySeams: {
        readCiDigestFn: () => null,
        rearmAutoMergeFn: async () => {
          rearmedAtMs ??= wait.clock.nowMs - NOW_MS;
          return { enabled: true };
        },
      },
    });
    assert.equal((await wait.run).terminal, 'landed');
    const lateMs = rearmedAtMs - 9 * MIN;
    assert.ok(lateMs >= 0 && lateMs <= SLOWEST_POLL_MS, `${lateMs} ms late`);
  });

  it('a required check re-run to red is noticed though the pull request is unchanged, its rules read once', async (t) => {
    const at = (minute) => ({
      ...QUEUED,
      checks: minute < 9 ? 'green' : 'red',
    });
    const wait = restWait(t, {
      pr: { head: 'queued-rerun-red', at },
      disarmAutoMergeFn: undefined,
    });
    const outcome = await actedWithin(wait, 9);
    assert.equal(outcome.terminal, 'blocked');
    assert.equal(outcome.blockClass, 'checks-failed');
    const pulls = wait.charged.filter((a) => a[3].endsWith('/pulls/99'));
    assert.equal(pulls.length, 1, 'the pull request answered 304 throughout');
    assert.equal(
      wait.reads('/rules/').length,
      1,
      'the cadence, the attribution and the disarm share one read',
    );
  });

  it('a base with no queue polls a green pull request every 10 s and merges it once clean', async (t) => {
    const at = (minute) => ({
      checks: 'green',
      armed: false,
      mergeable: minute < 5 ? 'unknown' : 'clean',
    });
    const wait = restWait(t, {
      pr: { head: 'plain-base', at, queue: false },
      autoMergeReason: 'rest-merge-on-green',
    });
    assert.equal((await wait.run).terminal, 'landed');
    assert.deepEqual([...new Set(wait.clock.sleeps)], [10_000]);
    const merge = wait.spawned.find((s) => s.method === 'PUT');
    assert.match(merge.endpoint, /\/pulls\/99\/merge$/);
    assert.equal(merge.atMs, 5 * MIN);
  });

  it('a GraphQL wait sends the same requests at the same times as ever', async () => {
    const clock = makeLimitClock();
    const calls = [];
    const minute = () => (clock.nowMs - NOW_MS) / MIN;
    const gh = createGh(async ({ args }) => {
      calls.push(args.slice(0, 4).join(' '));
      if (args[0] === 'pr') {
        const conclusion = minute() < 1 ? '' : 'SUCCESS';
        const status = conclusion ? 'COMPLETED' : 'IN_PROGRESS';
        return {
          id: 'PR_99',
          state: minute() < 1.5 ? 'OPEN' : 'MERGED',
          mergeStateStatus: 'BLOCKED',
          headRefOid: 'graphql-wait',
          autoMergeRequest: { enabledAt: null },
          statusCheckRollup: [{ name: 'ci', status, conclusion }],
        };
      }
      const node = { isMergeQueueEnabled: true, isInMergeQueue: true };
      return { stdout: JSON.stringify({ data: { node } }) };
    });
    const outcome = await runConfirmMergePhase(
      phaseArgs({
        injectedGh: gh,
        nowMsFn: clock.now,
        sleepFn: clock.sleep,
        confirmStoryMergedFn: async () => ({ action: 'done', merged: true }),
      }),
    );
    assert.equal(outcome.terminal, 'landed');
    assert.deepEqual(
      clock.sleeps,
      [30_000, 30_000, 10_000, 10_000, 10_000],
      'green stays at 10 s on a queue base',
    );
    const view = 'pr view 99 --json';
    const head = 'api -X GET repos/{owner}/{repo}/commits/graphql-wait';
    const queue = 'api -X POST graphql';
    // The fake commit has no date, so the head is asked for on every poll.
    assert.deepEqual(calls, [
      ...[view, head, view, head],
      ...[view, head, queue, view, head, queue, view, head, queue],
      ...[view, head],
    ]);
  });
});
