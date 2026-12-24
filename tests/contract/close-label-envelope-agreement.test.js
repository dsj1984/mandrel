/**
 * The close label contract: close and confirm flip `agent::blocked` if and
 * only if they emit a `blocked` envelope whose `recovery` is `operator`. Every
 * block class and every failing close phase is driven through its real
 * producer against a recording provider, and the label writes it made are
 * compared with the envelope it reported.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { setGraphqlAvailability } from '../../.agents/scripts/lib/gh-exec.js';
import { BLOCK_CLASS_RECOVERY } from '../../.agents/scripts/lib/orchestration/block-class-recovery.js';
import { LIGHT_RECEIPT_MARKER } from '../../.agents/scripts/lib/orchestration/light-suitability.js';
import { MERGE_UNLANDED_BLOCK_CLASSES } from '../../.agents/scripts/lib/orchestration/merge-block-class.js';
import { failedTerminalFor } from '../../.agents/scripts/lib/orchestration/single-story-close/failed-terminal.js';
import { runBaseSyncPhase } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/base-sync.js';
import { runBranchCheckPhase } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/branch-check.js';
import { runGraphqlPreflight } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/graphql-preflight.js';
import {
  blockOnUnlanded,
  pendOnFlipFailed,
} from '../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-block.js';
import { resolveReviewHalt } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/review-halt.js';
import { preflightBlockedResult } from '../../.agents/scripts/lib/orchestration/single-story-close/result.js';
import {
  NEXT_COMMANDS,
  terminalFromWaitOutcome,
} from '../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { runStoryHandoff } from '../../.agents/scripts/lib/orchestration/story-handoff.js';
import {
  holdForCiRatchet,
  ratchetWaitOutcome,
} from '../../.agents/scripts/lib/single-story/ci-ratchet-gate.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const STORY = 6243;
const PR = 77;
const PR_URL = `https://github.com/o/r/pull/${PR}`;
const SCHEMA_PHASES = [
  'init',
  'wrong-tree-guard',
  'close-validation',
  'base-sync',
  'push',
  'pull-request',
  'code-review',
  'auto-merge',
  'confirm-merge',
  'post-land',
  'done',
];

const tempRoot = makeTempDir('close-label-agreement-');
const config = {
  project: { baseBranch: 'main', paths: { tempRoot } },
  delivery: {},
};
after(() => {
  setGraphqlAvailability(null);
  rmSync(tempRoot, { recursive: true, force: true });
});

function recordingProvider(body = '') {
  let labels = ['agent::closing'];
  const updates = [];
  return {
    getTicket: async () => ({ id: STORY, title: 'agreement', body, labels }),
    getTicketComments: async () => [],
    postComment: async () => ({ id: 1 }),
    deleteComment: async () => {},
    updateTicket: async (_id, patch) => {
      updates.push(patch);
      const remove = patch?.labels?.remove ?? [];
      labels = [
        ...labels.filter((l) => !remove.includes(l)),
        ...(patch?.labels?.add ?? []),
      ];
    },
    flippedBlocked: () =>
      updates.some((u) => u?.labels?.add?.includes('agent::blocked')),
  };
}

const quiet = () => {};
const exercised = new Set();

function assertAgreement(label, provider, envelope) {
  const operatorBlocked =
    envelope.status === 'blocked' && envelope.blocked.recovery === 'operator';
  assert.equal(
    provider.flippedBlocked(),
    operatorBlocked,
    `${label}: flipped=${provider.flippedBlocked()} but envelope is ${envelope.status}` +
      `${envelope.blocked ? ` (recovery ${envelope.blocked.recovery})` : ''}`,
  );
  if (envelope.blocked) exercised.add(envelope.blocked.blockClass);
}

const waitTerminal = (waitOutcome) =>
  terminalFromWaitOutcome({
    waitOutcome,
    prNumber: PR,
    prUrl: PR_URL,
    autoMergeEnabled: true,
    storyId: STORY,
    elapsedSeconds: 0,
  });

describe('close label ↔ envelope agreement', () => {
  for (const blockClass of MERGE_UNLANDED_BLOCK_CLASSES) {
    it(`merge wait: ${blockClass}`, async () => {
      const provider = recordingProvider();
      const outcome = await blockOnUnlanded({
        storyId: STORY,
        prNumber: PR,
        prUrl: PR_URL,
        prProbe: { state: 'OPEN', checksStatus: 'failure' },
        budget: { elapsedSeconds: 1 },
        provider,
        progress: quiet,
        blockClassOverride: blockClass,
        reasonOverride: `${blockClass} reason`,
      });
      assertAgreement(blockClass, provider, waitTerminal(outcome));
    });
  }

  it('merged, agent::done flip failed: pending on the confirm, no flip', async () => {
    const provider = recordingProvider();
    const outcome = await pendOnFlipFailed({
      storyId: STORY,
      prNumber: PR,
      prUrl: PR_URL,
      reason: 'labels API 500',
      elapsedSeconds: 3,
      provider,
      progress: quiet,
      prProbe: { state: 'MERGED' },
    });
    const envelope = waitTerminal(outcome);
    assert.equal(envelope.status, 'pending');
    assert.equal(envelope.nextCommand, NEXT_COMMANDS.confirmMerge(STORY));
    assertAgreement('merged-flip-failed', provider, envelope);
    exercised.add('merged-flip-failed');
  });

  it('post-merge CI ratchet red: blocked, recovery operator, flipped', async () => {
    const provider = recordingProvider();
    const confirmation = await holdForCiRatchet({
      config: {
        delivery: {
          quality: { gates: { coverage: { ciRatchetCheck: 'ratchet' } } },
        },
      },
      prNumber: PR,
      storyId: STORY,
      provider,
      gh: {
        pr: {
          view: async () => ({
            body: 'Coverage-deferred: suite-of-record-ci',
            statusCheckRollup: [
              { name: 'ratchet', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
          }),
        },
      },
    });
    const envelope = waitTerminal(
      ratchetWaitOutcome(confirmation, { prProbe: {}, elapsedSeconds: 0 }),
    );
    assert.equal(envelope.blocked.blockClass, 'ci-ratchet-red');
    assertAgreement('ci-ratchet-red', provider, envelope);
  });

  it('GraphQL preflight auth failure: blocked, recovery operator, flipped', async (t) => {
    const provider = recordingProvider();
    const preflight = await runGraphqlPreflight({
      storyId: STORY,
      provider,
      progress: quiet,
      probe: async () => ({
        verdict: 'auth-failed',
        available: false,
        reason: 'auth',
      }),
    });
    t.mock.method(process.stdout, 'write', () => true);
    const { terminal } = await preflightBlockedResult({
      storyId: STORY,
      preflight,
      config,
      startedAtMs: Date.now(),
    });
    t.mock.restoreAll();
    assert.equal(terminal.blocked.blockClass, 'graphql-auth');
    assertAgreement('graphql-auth', provider, terminal);
  });

  for (const [label, result, baseConfirmed] of [
    ['fetch failure', { kind: 'fetch-failed', stderr: 'boom' }, true],
    ['fetch failure, unconfirmed base', { kind: 'fetch-failed' }, false],
    [
      'conflict, confirmed base',
      { kind: 'conflict', conflictFiles: ['a'] },
      true,
    ],
    [
      'conflict, unconfirmed base',
      { kind: 'conflict', conflictFiles: ['a'] },
      false,
    ],
    ['merge failure', { kind: 'merge-failed', stderr: 'boom' }, true],
    [
      'missing merge driver',
      { kind: 'merge-driver-missing', stderr: 'x' },
      true,
    ],
  ]) {
    it(`base sync: ${label}`, async () => {
      const provider = recordingProvider();
      const err = await runBaseSyncPhase({
        cwd: '/repo',
        worktreePath: null,
        baseBranch: 'main',
        baseConfirmed,
        storyBranch: `story-${STORY}`,
        storyId: STORY,
        provider,
        injectedSync: async () => ({ synced: false, ...result }),
        progress: quiet,
      }).then(
        () => assert.fail('a failed sync throws'),
        (e) => e,
      );
      err.closePhase ??= 'base-sync';
      const envelope = failedTerminalFor(err, { storyId: STORY });
      assert.equal(envelope.phase, 'base-sync');
      assert.equal(envelope.nextCommand, NEXT_COMMANDS.close(STORY));
      assertAgreement(label, provider, envelope);
    });
  }

  /** The branch check over a branch git reports by `answers`, keyed by argv. */
  async function branchCheck(provider, answers) {
    const branch = `story-${STORY}`;
    const known = {
      'branch --show-current': branch,
      'rev-parse HEAD': 'c'.repeat(40),
      [`diff --numstat origin/main...${branch}`]: '9000\t0\tsrc/a.js',
      [`diff --name-only origin/main...${branch}`]: 'src/a.js',
      ...answers,
    };
    const git = (_cwd, ...args) => ({
      status: 0,
      stdout: known[args.join(' ')] ?? '',
      stderr: '',
    });
    const err = await runBranchCheckPhase({
      cwd: tempRoot,
      storyId: STORY,
      storyBranch: branch,
      baseBranch: 'main',
      config,
      baseSync: null,
      gitSpawn: git,
      provider,
      reviewOverridden: false,
      onRevalidation: quiet,
      progress: quiet,
      runHandoff: (input, deps) =>
        runStoryHandoff(input, {
          ...deps,
          git,
          runCommand: () => assert.fail('a refused precheck spawns nothing'),
          emitFriction: async () => true,
        }),
    }).then(
      () => assert.fail('a handoff that is not ready throws'),
      (e) => e,
    );
    err.closePhase = 'close-validation';
    return failedTerminalFor(err, { storyId: STORY });
  }

  it('handoff blocks: blocked, recovery operator, flipped, its own next command', async () => {
    const provider = recordingProvider(LIGHT_RECEIPT_MARKER);
    const envelope = await branchCheck(provider, {});
    assert.equal(envelope.blocked.blockClass, 'handoff-blocked');
    assert.equal(envelope.nextCommand, `/mandrel-plan ${STORY}`);
    assertAgreement('handoff-blocked', provider, envelope);
  });

  it('handoff finds something to fix: failed, no flip', async () => {
    const provider = recordingProvider();
    const envelope = await branchCheck(provider, {
      'branch --show-current': 'main',
    });
    assert.equal(envelope.status, 'failed');
    assertAgreement('fix-required', provider, envelope);
  });

  const critical = {
    severity: { critical: 1 },
    halted: true,
    haltCause: 'critical',
  };
  // The hard stop: 4 × the default maxRounds of 2 CRITICAL rounds.
  const capped = {
    runs: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
      headSha: `s${n}`,
      findings: [{ id: `c${n}`, severity: 'critical', instances: [] }],
    })),
    overridden: [],
  };
  for (const [label, reviewOutcome, history] of [
    ['CRITICAL below the cap', critical, { runs: [], overridden: [] }],
    ['CRITICAL at the cap', critical, capped],
    [
      'no verdict under onNoVerdict: block',
      { severity: { critical: 0 }, halted: true, haltCause: 'no-verdict' },
      { runs: [], overridden: [] },
    ],
  ]) {
    it(`code review: ${label}`, async () => {
      const provider = recordingProvider();
      const err = await resolveReviewHalt(
        { storyId: STORY, options: {} },
        { provider, config, readReviewHistory: () => history },
        { prUrl: PR_URL, prNumber: PR, reviewOutcome },
      ).then(
        () => assert.fail('a halt throws'),
        (e) => e,
      );
      const envelope = failedTerminalFor(err, { storyId: STORY });
      assert.equal(envelope.phase, 'code-review');
      assert.equal(envelope.nextCommand, NEXT_COMMANDS.close(STORY));
      assertAgreement(label, provider, envelope);
    });
  }

  for (const phase of SCHEMA_PHASES) {
    it(`a phase that throws untagged fails without a flip: ${phase}`, () => {
      const err = Object.assign(new Error(`${phase} crashed`), {
        closePhase: phase,
      });
      const envelope = failedTerminalFor(err, { storyId: STORY });
      assert.equal(envelope.status, 'failed');
      assert.equal(envelope.blocked, null);
    });
  }

  it('every block class in the recovery table was produced above', () => {
    assert.deepEqual(
      [...exercised].sort(),
      Object.keys(BLOCK_CLASS_RECOVERY).sort(),
    );
  });
});
