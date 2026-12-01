/**
 * tests/single-story-close-review.test.js — contract tests for the
 * Story-scope review step injected into `single-story-close.js` by
 * Story #2839 (Epic #2815, Pluggable Code Review).
 *
 * The review step runs after `gh pr create` and:
 *   - invokes `runCodeReview` with `{ scope: 'story', baseRef: 'origin/main',
 *     headRef: 'story-<id>', commentTargetId: <prNumber> }` — the remote-tracking
 *     ref base-sync merged from, never the bare local branch (Story #5325),
 *   - posts the structured findings comment to the PR (not the Story),
 *   - posts a one-line cross-reference comment back on the Story issue,
 *   - fails the close non-zero when any `critical` Finding is present
 *     (and skips auto-merge enablement in that case).
 *
 * These behaviours are covered by the contract suite below. The
 * `runStoryScopeReview` helper is exercised directly (pure-ish surface)
 * and through `runSingleStoryClose` orchestration (the halt path).
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASELINES_GATE_NAMES as REAL_BASELINES_GATE_NAMES } from '../.agents/scripts/lib/close-validation/gates.js';

const REPO_ROOT = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  .replace(/\\/g, '/');

const SUT_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/single-story-close.js'),
).href;
const GIT_UTILS_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/git-utils.js'),
).href;
const CLOSE_VALIDATION_GATES_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/gates.js'),
).href;
const CLOSE_VALIDATION_RUNNER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/runner.js'),
).href;

/**
 * Apply a close-validation mock across the split modules (Story #3994):
 * `buildDefaultGates` now lives in `close-validation/gates.js` and
 * `runCloseValidation` in `close-validation/runner.js`, so a single
 * legacy-shaped `{ namedExports }` bag is fanned out to both URLs.
 */
function mockCloseValidation(t, { namedExports }) {
  const { buildDefaultGates, runCloseValidation } = namedExports;
  t.mock.module(CLOSE_VALIDATION_GATES_URL, {
    namedExports: {
      // Story #5172 — `single-story-close/runner.js` statically imports the
      // split baselines gate names alongside the builder, so a mock that
      // omits them fails to link the module under test.
      BASELINES_GATE_NAMES: REAL_BASELINES_GATE_NAMES,
      buildDefaultGates,
    },
  });
  t.mock.module(CLOSE_VALIDATION_RUNNER_URL, {
    namedExports: { runCloseValidation },
  });
}
const FAILED_TERMINAL_URL = pathToFileURL(
  path.resolve(
    REPO_ROOT,
    '.agents/scripts/lib/orchestration/single-story-close/failed-terminal.js',
  ),
).href;
const WORKTREE_MANAGER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/worktree-manager.js'),
).href;

/**
 * Story #2990: see
 * `tests/single-story-close-orchestration.test.js#makeFakeGh` for the
 * full contract.
 */
function makeFakeGh(handler) {
  const dispatch = async (args) => {
    const wantsJson = Array.isArray(args) && args.includes('--json');
    const raw = handler(args);
    if (wantsJson) return raw ?? [];
    const text = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
    return { stdout: text, stderr: '', code: 0 };
  };
  return {
    pr: {
      list: (flags = [], fields) =>
        dispatch([
          'pr',
          'list',
          ...flags,
          ...(Array.isArray(fields) && fields.length
            ? ['--json', fields.join(',')]
            : []),
        ]),
      create: (flags = []) => dispatch(['pr', 'create', ...flags]),
      merge: (id, flags = []) =>
        dispatch(['pr', 'merge', String(id), ...flags]),
    },
  };
}

/**
 * A `gitSpawn` stub for the review phase's base-ref resolution (Story #5325).
 *
 * `resolveBase: false` models the fail-safe state — a `--skip-sync` close or a
 * remote-less checkout where `origin/<base>` was never fetched. `diff` maps a
 * `<base>...<head>` range to the file list `git diff --name-only` would print
 * for it, so a test can give the stale local ref and the remote ref *different*
 * change sets and assert which one the review actually scored.
 */
function gitSpawnStub({ resolveBase = true, diff = {} } = {}) {
  return (_cwd, ...args) => {
    const miss = { status: 1, stdout: '', stderr: '' };
    if (args[0] === 'rev-parse') {
      return resolveBase
        ? { status: 0, stdout: 'deadbeefdeadbeef\n', stderr: '' }
        : miss;
    }
    if (args[0] === 'diff' && args[1] === '--name-only') {
      const files = diff[args[2]];
      if (!files) return miss;
      return { status: 0, stdout: `${files.join('\n')}\n`, stderr: '' };
    }
    return miss;
  };
}

function fakeProviderRecorder() {
  const postedComments = [];
  const updates = [];
  let nextId = 5000;
  return {
    postedComments,
    updates,
    provider: {
      getTicket: async () => ({
        id: 2839,
        state: 'open',
        title: 'Story scope review test',
        labels: ['agent::executing'],
      }),
      updateTicket: async (ticketId, payload) => {
        updates.push({ ticketId, payload });
      },
      postComment: async (ticketId, payload) => {
        const id = nextId++;
        postedComments.push({ ticketId, payload, id });
        return { commentId: id };
      },
      getTicketComments: async () => [],
      deleteComment: async () => {},
    },
  };
}

function fakeConfig() {
  return {
    agentSettings: { baseBranch: 'main', commands: {} },
    project: { baseBranch: 'main' },
    delivery: { codeReview: { providers: [{ name: 'native' }] } },
    orchestration: {
      worktreeIsolation: {
        enabled: true,
        root: '.no-such-worktree-root',
        reapOnSuccess: false,
      },
    },
  };
}

function gitUtilsMock() {
  return {
    namedExports: {
      getStoryBranch: (s) => `story-${Number(s)}`,
      gitSync: () => ({ status: 0, stdout: '', stderr: '' }),
      // refs #3685 — single-story-close reaches base-sync / changed-files
      // through the lazily-imported runner, i.e. only after this mock is
      // installed. Surface every git-utils export the chain imports at load
      // time (sync retries + the createGitInterface seam) or the loader throws.
      gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      // Story #4543 — the shared land tail (`phases/post-land.js`) reaps the
      // local story ref and fast-forwards the base in-process, putting
      // `gitSpawn` in the close import graph. Same rule as the retries above:
      // the static import resolves whether or not the tail runs, so the mock
      // must surface it. status:1 = "ref absent" (the tail's no-op path).
      //
      // Story #5325 — the review phase now resolves `origin/<base>` through
      // this same export before it will score anything, so the one probe that
      // must succeed is that `rev-parse`; everything else keeps the
      // "ref absent" answer the tail expects.
      gitSpawn: (_cwd, ...args) =>
        args[0] === 'rev-parse' && `${args.at(-1)}`.startsWith('origin/')
          ? { status: 0, stdout: 'deadbeefdeadbeef\n', stderr: '' }
          : { status: 1, stdout: '', stderr: '' },
      createGitInterface: () => ({
        gitSync: () => '',
        gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }),
        gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
        gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      }),
    },
  };
}

function closeValidationMock() {
  return {
    namedExports: {
      buildDefaultGates: () => [],
      runCloseValidation: async () => ({ ok: true, failed: [] }),
    },
  };
}

function worktreeManagerMock() {
  return {
    namedExports: {
      WorktreeManager: class {
        async reap() {}
      },
      // Story #4543 — the land tail's fast-forward probes
      // (`git-cleanup/phases/git-probes.js`) statically import this, so it is
      // now in the close import graph and the mock must surface it.
      parseWorktreePorcelain: () => [],
    },
  };
}

describe('runStoryScopeReview (direct)', () => {
  it('invokes runCodeReview with story-scope envelope and posts cross-ref on Story', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const seen = { runReview: null };
    const recorder = fakeProviderRecorder();
    const runCodeReviewFn = async (opts) => {
      seen.runReview = {
        scope: opts.scope,
        ticketId: opts.ticketId,
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        commentTargetId: opts.commentTargetId,
      };
      // Story #4542 — depth is derived inside runCodeReview from the diff, so
      // the review input MUST NOT carry a planner-authored risk envelope.
      seen.hasPlanningRisk = 'planningRisk' in opts;
      // Simulate that runCodeReview already posted to the PR.
      return {
        status: 'ok',
        severity: { critical: 0, high: 1, medium: 2, suggestion: 0 },
        posted: true,
        postedCommentId: 9001,
        commentTargetId: opts.commentTargetId,
        halted: false,
        blockerReason: null,
      };
    };
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      runCodeReviewFn,
      progress: () => {},
    });

    assert.deepEqual(seen.runReview, {
      scope: 'story',
      ticketId: 2839,
      baseRef: 'origin/main',
      headRef: 'story-2839',
      commentTargetId: 123,
    });
    assert.equal(
      seen.hasPlanningRisk,
      false,
      'Story-scope review input must not carry a planningRisk envelope (Story #4542)',
    );
    assert.equal(out.halted, false);
    assert.equal(out.crossRefPosted, true);
    // Cross-ref must land on the Story issue, not the PR.
    assert.equal(recorder.postedComments.length, 1);
    const [{ ticketId, payload }] = recorder.postedComments;
    assert.equal(ticketId, 2839);
    assert.equal(payload.type, 'notification');
    assert.match(payload.body, /#issuecomment-9001/);
    assert.match(payload.body, /pull\/123/);
  });

  it('flags halted=true when critical findings present and still posts cross-ref', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      runCodeReviewFn: async () => ({
        status: 'ok',
        severity: { critical: 2, high: 0, medium: 0, suggestion: 0 },
        posted: true,
        postedCommentId: 7777,
        commentTargetId: 123,
        halted: true,
        blockerReason: '2 critical blocker(s)',
      }),
      progress: () => {},
    });
    assert.equal(out.halted, true);
    assert.equal(out.severity.critical, 2);
    assert.equal(out.crossRefPosted, true);
    assert.match(recorder.postedComments[0].payload.body, /critical:2/);
  });

  it('never reads the story-plan-state checkpoint to resolve depth', async () => {
    // Story #4542: the close path used to load `planningRisk` off the Story's
    // checkpoint and thread it into the review depth. Depth is now derived from
    // the diff, so the review must not round-trip the ticket for it at all —
    // and must not resurrect the envelope even when a legacy checkpoint with
    // risk fields is still sitting on the issue.
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    let commentsRead = false;
    recorder.provider.getTicketComments = async () => {
      commentsRead = true;
      return [
        {
          body: [
            '<!-- ap:structured-comment type="story-plan-state" -->',
            '### story-plan-state',
            '',
            '```json',
            JSON.stringify({
              version: 2,
              storyId: 2839,
              planningRisk: { overallLevel: 'high', axes: [] },
            }),
            '```',
          ].join('\n'),
        },
      ];
    };
    let seenOpts = null;
    await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      runCodeReviewFn: async (opts) => {
        seenOpts = opts;
        return {
          severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
          posted: false,
          halted: false,
        };
      },
      progress: () => {},
    });
    assert.equal(commentsRead, false, 'no checkpoint read on the depth path');
    assert.equal('planningRisk' in seenOpts, false);
  });

  it('skips when prNumber is null', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    let ran = false;
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://example.com/not-a-pr',
      prNumber: null,
      provider: recorder.provider,
      runCodeReviewFn: async () => {
        ran = true;
        return { halted: false };
      },
      progress: () => {},
    });
    assert.equal(out.skipped, true);
    assert.equal(out.halted, false);
    assert.deepEqual(
      out.degradations.map((d) => [d.kind, d.reason]),
      [['verdict-missing', 'pr-number-unparseable']],
    );
    assert.equal(ran, false);
    assert.equal(recorder.postedComments.length, 0);
  });

  it('a null prNumber halts as no-verdict under onNoVerdict: block', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://example.com/not-a-pr',
      prNumber: null,
      provider: fakeProviderRecorder().provider,
      runCodeReviewFn: async () => ({ halted: false }),
      progress: () => {},
      config: { delivery: { codeReview: { onNoVerdict: 'block' } } },
    });
    assert.equal(out.halted, true);
    assert.equal(out.haltCause, 'no-verdict');
    assert.match(out.blockerReason, /pr-number-unparseable/);
  });

  it('does not post cross-ref when the PR-side comment failed to post', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub(),
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      runCodeReviewFn: async () => ({
        status: 'ok',
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        posted: false,
        postedCommentId: null,
        commentTargetId: 123,
        halted: false,
        blockerReason: null,
      }),
      progress: () => {},
    });
    assert.equal(out.crossRefPosted, false);
    assert.equal(recorder.postedComments.length, 0);
  });
});

describe('shared base ref (Story #5325)', () => {
  const STORY_FILE = '.agents/scripts/lib/orchestration/code-review.js';
  const FOREIGN_FILE = 'docs/someone-elses-landed-change.md';

  /** Records what the review was handed, plus a clean envelope. */
  function recordingReview(seen) {
    return async (opts) => {
      seen.baseRef = opts.baseRef;
      seen.changedFiles = opts.changedFiles;
      return {
        status: 'ok',
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        posted: true,
        postedCommentId: 9001,
        commentTargetId: opts.commentTargetId,
        halted: false,
        blockerReason: null,
      };
    };
  }

  it('diffs against the remote base ref base-sync merged from, and says so', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    const seen = {};
    const lines = [];
    await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      gitSpawnFn: gitSpawnStub({
        diff: { 'origin/main...story-2839': [STORY_FILE] },
      }),
      runCodeReviewFn: recordingReview(seen),
      progress: (_tag, msg) => lines.push(msg),
    });

    assert.equal(seen.baseRef, 'origin/main');
    // AC-3: the progress line names the ref the diff actually used.
    assert.ok(
      lines.some((m) => m.includes('origin/main...story-2839')),
      'the REVIEW progress line names the resolved base ref',
    );
  });

  it('a local base branch behind its remote does not widen the reviewed file set', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    const seen = {};
    await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      // The defect's exact shape: local `main` is behind `origin/main`, so
      // diffing the bare branch name drags in a file someone else landed.
      gitSpawnFn: gitSpawnStub({
        diff: {
          'main...story-2839': [FOREIGN_FILE, STORY_FILE],
          'origin/main...story-2839': [STORY_FILE],
        },
      }),
      runCodeReviewFn: recordingReview(seen),
      progress: () => {},
    });

    assert.deepEqual(
      seen.changedFiles,
      [STORY_FILE],
      "the review scores the Story's own change set, not the stale local diff",
    );
    assert.ok(
      !seen.changedFiles.includes(FOREIGN_FILE),
      'a commit this Story never made must not reach the review',
    );
  });

  it('records a degradation and raises nothing when the remote base cannot be resolved', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    let reviewRan = false;
    const lines = [];
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      // `--skip-sync`, or a checkout with no origin: nothing fetched the ref.
      gitSpawnFn: gitSpawnStub({
        resolveBase: false,
        diff: { 'main...story-2839': [FOREIGN_FILE, STORY_FILE] },
      }),
      runCodeReviewFn: async () => {
        reviewRan = true;
        return { halted: false };
      },
      progress: (_tag, msg) => lines.push(msg),
    });

    assert.equal(reviewRan, false, 'nothing is scored against the local ref');
    assert.equal(out.halted, false);
    assert.equal(out.severity.critical, 0);
    assert.equal(out.degraded, true);
    assert.deepEqual(out.degradations, [
      {
        tool: 'story-scope-review',
        gate: 'base-ref-resolution',
        surface: 'origin/main',
        kind: 'verdict-missing',
        reason: 'remote-base-ref-unresolved',
      },
    ]);
    assert.equal(recorder.postedComments.length, 0);
    assert.ok(
      lines.some((m) => m.includes('origin/main')),
      'the operator is told which ref could not be resolved',
    );
  });
});

describe('Story-scope lens pass retired (Story #5416)', () => {
  it('writes no lens prompt artifacts, prints no lens roster, and drops localLensReview', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const recorder = fakeProviderRecorder();
    const lines = [];
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      gitSpawnFn: gitSpawnStub({
        diff: { 'origin/main...story-2839': ['lib/util.js'] },
      }),
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: recorder.provider,
      runCodeReviewFn: async () => ({
        status: 'ok',
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        posted: true,
        postedCommentId: 9001,
        commentTargetId: 123,
        halted: false,
        blockerReason: null,
      }),
      progress: (_tag, msg) => lines.push(msg),
    });

    assert.equal('localLensReview' in out, false, 'envelope drops the field');
    assert.ok(
      !lines.some((m) => /lens prompts materialized|audit-story-/i.test(m)),
      `no lens roster or artifact line, got ${JSON.stringify(lines)}`,
    );
  });

  it('ships no close-time lens module', () => {
    const lensModule = path.resolve(
      REPO_ROOT,
      '.agents/scripts/lib/orchestration/story-close/phases/local-lens-review.js',
    );
    assert.equal(existsSync(lensModule), false);
  });
});

describe('runSingleStoryClose review-halt orchestration', () => {
  /** A CRITICAL review outcome and a close run around it. */
  function criticalCloseArgs(t, ghCalls, extra = {}) {
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/444\n';
      }
      if (args[1] === 'merge') {
        throw new Error('gh merge must not run when review halts');
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    return {
      storyId: 2839,
      noWaitForMerge: true,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedReadReviewHistory: () => ({ runs: [], overridden: [] }),
      injectedRunCodeReview: async (opts) => {
        // Sanity: the closer must invoke with the canonical envelope.
        assert.equal(opts.scope, 'story');
        assert.equal(opts.baseRef, 'origin/main');
        assert.equal(opts.headRef, 'story-2839');
        assert.equal(opts.commentTargetId, 444);
        return {
          status: 'ok',
          severity: { critical: 1, high: 0, medium: 0, suggestion: 0 },
          posted: true,
          postedCommentId: 8888,
          commentTargetId: 444,
          halted: true,
          blockerReason: '1 critical blocker(s)',
        };
      },
      ...extra,
    };
  }

  /** `ceiling` CRITICAL rounds: 2 × the default maxRounds of 2. */
  const CAPPED_HISTORY = Object.freeze({
    runs: [1, 2, 3, 4].map((n) => ({
      headSha: `sha${n}`,
      findings: [
        {
          id: `crit-${n}`,
          severity: 'critical',
          title: `bug ${n}`,
          instances: [],
        },
      ],
    })),
    overridden: [],
  });

  it('a CRITICAL below the review cap fails at code-review, labels unchanged, re-running close', async (t) => {
    if (typeof t.mock?.module !== 'function') {
      // Module mocking needs `--experimental-test-module-mocks`, which the
      // canonical `npm test` runner (run-tests.js) supplies.
      t.skip(
        'module mocking unavailable without --experimental-test-module-mocks',
      );
      return;
    }
    const ghCalls = [];
    const recorder = fakeProviderRecorder();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=halt`);
    const { failedTerminalFor } = await import(FAILED_TERMINAL_URL);
    let thrown;
    await assert.rejects(
      runSingleStoryClose(
        criticalCloseArgs(t, ghCalls, { injectedProvider: recorder.provider }),
      ),
      (err) => {
        thrown = err;
        return /Story-scope review reported 1 critical blocker/i.test(
          err.message,
        );
      },
    );
    assert.equal(
      ghCalls.find((c) => c[1] === 'merge'),
      undefined,
      'auto-merge gh call must be skipped on review halt',
    );
    assert.equal(recorder.updates.length, 0, 'labels unchanged');
    assert.equal(thrown.closeBlock, undefined);
    const terminal = failedTerminalFor(thrown, { storyId: 2839 });
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.phase, 'code-review');
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-close.js --story 2839',
    );
  });

  it('a CRITICAL at the shared review cap blocks with recovery operator and flips agent::blocked', async (t) => {
    if (typeof t.mock?.module !== 'function') {
      t.skip(
        'module mocking unavailable without --experimental-test-module-mocks',
      );
      return;
    }
    const ghCalls = [];
    const recorder = fakeProviderRecorder();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=halt-cap`);
    const { failedTerminalFor } = await import(FAILED_TERMINAL_URL);
    let thrown;
    await assert.rejects(
      runSingleStoryClose(
        criticalCloseArgs(t, ghCalls, {
          injectedProvider: recorder.provider,
          injectedReadReviewHistory: () => CAPPED_HISTORY,
        }),
      ),
      (err) => {
        thrown = err;
        return true;
      },
    );
    // Routed through the canonical `transitionTicketState` mutator, so assert
    // the transition's meaning rather than the mutator's payload shape.
    const lastUpdate = recorder.updates.at(-1);
    assert.equal(lastUpdate.ticketId, 2839);
    assert.deepEqual(lastUpdate.payload.labels.add, ['agent::blocked']);
    for (const cleared of ['agent::executing', 'agent::ready']) {
      assert.ok(
        lastUpdate.payload.labels.remove.includes(cleared),
        `the transition clears ${cleared}`,
      );
    }
    const body = recorder.postedComments.at(-1).payload.body;
    assert.match(body, /Code review blocked delivery/);
    assert.match(body, /review cap is reached/);
    const terminal = failedTerminalFor(thrown, { storyId: 2839 });
    assert.equal(terminal.status, 'blocked');
    assert.equal(terminal.phase, 'code-review');
    assert.equal(terminal.blocked.blockClass, 'review-cap');
    assert.equal(terminal.blocked.recovery, 'operator');
    assert.match(terminal.blocked.reason, /ceiling 4/);
  });

  /**
   * The sanctioned override.
   *
   * The forced choice this replaces: on Story #5007 / PR #5022 a FALSE critical
   * blocker (an exempt-by-config schema module the ratchet correctly ignored)
   * halted close, and `--help` offered no flag that overrides a review verdict.
   * The only way to land was a hand-run `gh pr merge`, which bypasses the gate
   * with no record of what was overridden or why. The bar here: the override
   * arms auto-merge, never parks the Story at `agent::blocked`, and leaves a
   * trail on both the Story and the PR.
   */
  it('--override-review-block lands the PR, records the reason, and never blocks the Story', async (t) => {
    if (typeof t.mock?.module !== 'function') {
      t.skip(
        'module mocking unavailable without --experimental-test-module-mocks',
      );
      return;
    }
    const REASON =
      'exempt schema blob per gates.maintainability.ignoreGlobs; ratchet passed';
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/555\n';
      }
      if (args[1] === 'merge') return '';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=override`);
    const recorder = fakeProviderRecorder();
    const outcome = await runSingleStoryClose({
      storyId: 2839,
      noWaitForMerge: true,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      overrideReviewBlock: REASON,
      injectedProvider: recorder.provider,
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedRunCodeReview: async () => ({
        status: 'ok',
        severity: { critical: 1, high: 0, medium: 0, suggestion: 0 },
        posted: true,
        postedCommentId: 9999,
        commentTargetId: 555,
        halted: true,
        blockerReason: '1 critical blocker(s)',
      }),
    });

    // The PR was armed — the whole point of the flag.
    assert.ok(
      ghCalls.find((c) => c[1] === 'merge'),
      'auto-merge must be armed when the blocker is overridden',
    );
    // The Story is proceeding, so it must NOT be parked at agent::blocked.
    for (const u of recorder.updates) {
      assert.equal(
        (u.payload?.labels?.add ?? []).includes('agent::blocked'),
        false,
        'an overridden run must never transition the Story to agent::blocked',
      );
    }
    // The trail: the reason is recorded verbatim, on the Story AND on the PR.
    const overrideRecords = recorder.postedComments.filter((c) =>
      /Code-review blocker overridden by operator/.test(c.payload.body),
    );
    assert.equal(
      overrideRecords.length,
      2,
      'the override is recorded on both the Story and the PR',
    );
    for (const record of overrideRecords) {
      assert.ok(record.payload.body.includes(REASON));
      assert.match(record.payload.body, /1 critical blocker\(s\)/);
    }
    assert.deepEqual(
      overrideRecords.map((c) => c.ticketId).sort((a, b) => a - b),
      [555, 2839].sort((a, b) => a - b),
    );
    // The envelope says `overridden`, never `passed` — the review DID fail.
    assert.equal(outcome.terminal.gates.codeReview, 'overridden');
  });

  /**
   * Story #5663 / #5982: a review that produced no verdict must not read as
   * `passed`. Precedence is `overridden` > `unreviewed` > `partial` >
   * `degraded` > `passed`, derived from the degradation kinds, and under the
   * default `onNoVerdict: report` none blocks — the PR still arms.
   */
  const degradation = (kind, surface = 'model-bug-review') => ({
    tool: 'code-review',
    gate: 'codeReview',
    surface,
    kind,
    reason: 'the claude CLI account is out of quota (usage limit reached)',
  });
  for (const { label, halted, kinds, override, expected } of [
    { label: 'clean', halted: false, kinds: [], expected: 'passed' },
    {
      label: 'context-reduced',
      halted: false,
      kinds: ['context-reduced'],
      expected: 'degraded',
    },
    {
      label: 'partial',
      halted: false,
      kinds: ['context-reduced', 'coverage-partial'],
      expected: 'partial',
    },
    {
      label: 'unreviewed',
      halted: false,
      kinds: ['coverage-partial', 'verdict-missing'],
      expected: 'unreviewed',
    },
    {
      label: 'overridden-and-degraded',
      halted: true,
      kinds: ['verdict-missing'],
      override: 'false positive; reviewed by hand',
      expected: 'overridden',
    },
  ]) {
    it(`gates.codeReview is "${expected}" for a ${label} review outcome (Story #5663)`, async (t) => {
      if (typeof t.mock?.module !== 'function') {
        t.skip(
          'module mocking unavailable without --experimental-test-module-mocks',
        );
        return;
      }
      const ghCalls = [];
      const gh = makeFakeGh((args) => {
        ghCalls.push(args.slice());
        if (args[1] === 'list') return [];
        if (args[1] === 'create') {
          return 'https://github.com/owner/repo/pull/556\n';
        }
        if (args[1] === 'merge') return '';
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      });
      t.mock.module(GIT_UTILS_URL, gitUtilsMock());
      mockCloseValidation(t, closeValidationMock());
      t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());

      const { runSingleStoryClose } = await import(
        `${SUT_URL}?t=gate-${label}`
      );
      const recorder = fakeProviderRecorder();
      const outcome = await runSingleStoryClose({
        storyId: 2839,
        noWaitForMerge: true,
        cwd: '/repo',
        skipValidation: true,
        skipSync: true,
        ...(override ? { overrideReviewBlock: override } : {}),
        injectedProvider: recorder.provider,
        injectedConfig: fakeConfig(),
        injectedGh: gh,
        injectedRunCodeReview: async () => ({
          status: 'ok',
          severity: {
            critical: halted ? 1 : 0,
            high: 0,
            medium: 0,
            suggestion: 0,
          },
          posted: true,
          postedCommentId: 9999,
          commentTargetId: 556,
          halted,
          degraded: kinds.length > 0,
          degradations: kinds.map((kind) => degradation(kind)),
          ...(halted ? { blockerReason: '1 critical blocker(s)' } : {}),
        }),
      });

      assert.ok(
        ghCalls.find((c) => c[1] === 'merge'),
        'a degraded review is reported, not blocking: the PR still arms',
      );
      assert.equal(outcome.terminal.gates.codeReview, expected);
    });
  }

  /** `landed`: the branch is gone, so the run short-circuits before any push. */
  function landedGitUtilsMock() {
    const mock = gitUtilsMock();
    const { gitSpawn } = mock.namedExports;
    mock.namedExports.gitSpawn = (cwd, ...args) =>
      args[0] === 'ls-remote'
        ? { status: 2, stdout: '', stderr: '' }
        : gitSpawn(cwd, ...args);
    return mock;
  }
  for (const [label, gitMock] of [
    ['merged before the PR phase', gitUtilsMock],
    ['landed with its branch reaped', landedGitUtilsMock],
  ]) {
    it(`gates.codeReview is "skipped" when the PR had already ${label}`, async (t) => {
      if (typeof t.mock?.module !== 'function') {
        t.skip(
          'module mocking unavailable without --experimental-test-module-mocks',
        );
        return;
      }
      const gh = makeFakeGh((args) => {
        if (args[1] === 'list') {
          return [
            {
              url: 'https://github.com/owner/repo/pull/557',
              state: 'MERGED',
              mergedAt: '2026-07-30T10:00:00Z',
            },
          ];
        }
        if (args[1] === 'merge') return '';
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      });
      t.mock.module(GIT_UTILS_URL, gitMock());
      mockCloseValidation(t, closeValidationMock());
      t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
      const { runSingleStoryClose } = await import(
        `${SUT_URL}?t=gate-${label.replaceAll(' ', '-')}`
      );
      let reviewed = false;
      const outcome = await runSingleStoryClose({
        storyId: 2839,
        noWaitForMerge: true,
        cwd: '/repo',
        skipValidation: true,
        skipSync: true,
        injectedProvider: fakeProviderRecorder().provider,
        injectedConfig: fakeConfig(),
        injectedGh: gh,
        injectedRunCodeReview: async () => {
          reviewed = true;
          return { halted: false };
        },
      });
      assert.equal(reviewed, false);
      assert.equal(outcome.terminal.gates.codeReview, 'skipped');
    });
  }

  it('a reasonless override is rejected before any phase runs', async () => {
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=override-bare`);
    await assert.rejects(
      runSingleStoryClose({
        storyId: 2839,
        cwd: '/repo',
        // A bare `--override-review-block` reaches the parser as `true`.
        overrideReviewBlock: true,
      }),
      /--override-review-block requires a reason of at least 12 characters/,
    );
  });
});

// Story #5982 — a no-verdict halt under `onNoVerdict: block` at close.
describe('runSingleStoryClose no-verdict halt (Story #5982)', () => {
  const BLOCKER =
    'code-review produced no verdict for part or all of the diff ' +
    '(delivery.codeReview.onNoVerdict: block): llm-review [verdict-missing]: ' +
    'optional provider "llm-review" skipped: unavailable on this host — ' +
    'install the `claude` or `codex` CLI. Then re-run ' +
    '`node .agents/scripts/story-review-compute.js --story 2839`.';
  const NO_VERDICT_REVIEW = Object.freeze({
    status: 'ok',
    severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
    posted: true,
    postedCommentId: 7777,
    commentTargetId: 557,
    halted: true,
    haltCause: 'no-verdict',
    blockerReason: BLOCKER,
    degraded: true,
    degradations: [
      {
        tool: 'review-provider-factory',
        gate: 'codeReview',
        surface: 'llm-review',
        kind: 'verdict-missing',
        reason:
          'optional provider "llm-review" skipped: unavailable on this host',
      },
    ],
  });

  function closeArgs(t, ghCalls, extra = {}) {
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/557\n';
      }
      if (args[1] === 'merge') return '';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, gitUtilsMock());
    mockCloseValidation(t, closeValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, worktreeManagerMock());
    return {
      storyId: 2839,
      noWaitForMerge: true,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedRunCodeReview: async () => ({ ...NO_VERDICT_REVIEW }),
      ...extra,
    };
  }

  it('AC-7: refuses to arm auto-merge, blocks the Story, and names the cause and re-run command', async (t) => {
    if (typeof t.mock?.module !== 'function') {
      t.skip(
        'module mocking unavailable without --experimental-test-module-mocks',
      );
      return;
    }
    const ghCalls = [];
    const recorder = fakeProviderRecorder();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=no-verdict`);
    await assert.rejects(
      runSingleStoryClose(
        closeArgs(t, ghCalls, { injectedProvider: recorder.provider }),
      ),
      (err) => {
        assert.match(err.message, /produced no verdict/);
        assert.match(err.message, /story-review-compute\.js --story 2839/);
        assert.doesNotMatch(err.message, /critical blocker/);
        assert.equal(err.closeBlock.blockClass, 'review-no-verdict');
        return true;
      },
    );
    assert.equal(
      ghCalls.find((c) => c[1] === 'merge'),
      undefined,
      'auto-merge must not arm on a no-verdict halt',
    );
    assert.deepEqual(recorder.updates.at(-1).payload.labels.add, [
      'agent::blocked',
    ]);
    const body = recorder.postedComments.at(-1).payload.body;
    assert.match(body, /Code review blocked delivery/);
    assert.match(body, /no verdict/);
    assert.match(body, /install the `claude` or `codex` CLI/);
    assert.match(body, /story-review-compute\.js --story 2839/);
    assert.doesNotMatch(body, /critical blocker/);
  });

  it('AC-7: --override-review-block proceeds, records the override, and reports overridden', async (t) => {
    if (typeof t.mock?.module !== 'function') {
      t.skip(
        'module mocking unavailable without --experimental-test-module-mocks',
      );
      return;
    }
    const ghCalls = [];
    const recorder = fakeProviderRecorder();
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=no-verdict-override`
    );
    const outcome = await runSingleStoryClose(
      closeArgs(t, ghCalls, {
        injectedProvider: recorder.provider,
        overrideReviewBlock: 'reviewed by hand; no CLI on this host',
      }),
    );
    assert.ok(ghCalls.find((c) => c[1] === 'merge'));
    const records = recorder.postedComments.filter((c) =>
      /Code-review blocker overridden by operator/.test(c.payload.body),
    );
    assert.equal(records.length, 2);
    assert.match(records[0].payload.body, /no verdict/);
    assert.equal(outcome.terminal.gates.codeReview, 'overridden');
  });
});

describe('Story-scope review outcome under an unresolvable base (Story #5982)', () => {
  it('halts with haltCause no-verdict when onNoVerdict is block', async () => {
    const { runStoryScopeReview } = await import(SUT_URL);
    const out = await runStoryScopeReview({
      cwd: '/repo',
      storyId: 2839,
      storyBranch: 'story-2839',
      baseBranch: 'main',
      prUrl: 'https://github.com/owner/repo/pull/123',
      prNumber: 123,
      provider: fakeProviderRecorder().provider,
      gitSpawnFn: gitSpawnStub({ resolveBase: false }),
      runCodeReviewFn: async () => ({ halted: false }),
      progress: () => {},
      config: { delivery: { codeReview: { onNoVerdict: 'block' } } },
    });
    assert.equal(out.halted, true);
    assert.equal(out.haltCause, 'no-verdict');
    assert.match(out.blockerReason, /fetch the base ref/);
  });
});
