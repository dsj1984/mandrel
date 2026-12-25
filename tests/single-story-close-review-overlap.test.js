/**
 * The Story-scope review as close posts it: the handoff's deposit when its
 * diff is the pushed one, else a review computed once the PR is open.
 *
 * Two layers:
 *   - `review-overlap.js` directly, through its
 *     injected seams (no module mocking, so a bare `node --test` runs them).
 *   - `runSingleStoryClose` end to end, with its git and worktree
 *     collaborators module-mocked. Module mocking needs
 *     `--experimental-test-module-mocks`, which the canonical `npm test`
 *     runner supplies; a bare `node --test` skips that layer.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { storyReviewDepositPath } from '../.agents/scripts/lib/config/temp-paths.js';
import { writeReviewDeposit } from '../.agents/scripts/lib/orchestration/review-deposit.js';
import { reviewAfterPrOpen } from '../.agents/scripts/lib/orchestration/single-story-close/review-overlap.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import './helpers/local-session-env.js';
import { makeFakeGh } from './helpers/fake-gh.js';
import { fakeHandoff, stoppedEnvelope } from './helpers/fake-handoff.js';

const REPO_ROOT = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  .replace(/\\/g, '/');
const moduleUrl = (rel) => pathToFileURL(path.resolve(REPO_ROOT, rel)).href;
const SUT_URL = moduleUrl('.agents/scripts/single-story-close.js');
const GIT_UTILS_URL = moduleUrl('.agents/scripts/lib/git-utils.js');
const WORKTREE_MANAGER_URL = moduleUrl(
  '.agents/scripts/lib/worktree-manager.js',
);

const PINNED_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const MOVED_SHA = 'ffffeeeeddddccccbbbbaaaa9999888877776666';
const PR_URL = 'https://github.com/owner/repo/pull/123';
const CLEAN = { critical: 0, high: 0, medium: 0, suggestion: 0 };

/** Every SHA diffs to the same text: a SHA move alone keeps the digest. */
const SAME_DIFF = () => 'diff --git a/x.js b/x.js\n+const x = 1;';
/** Each head diffs to its own text: a SHA move changes the digest. */
const DIFF_PER_HEAD = (range) => `diff of ${range.split('...')[1]}`;

/**
 * `rev-parse` answers `origin/<base>` always, and the Story branch with the
 * next SHA from `branchShas` (the last one repeats). `diff` answers
 * `diffFor(<range>)`; a `null` text is an unreadable diff.
 */
function gitSpawnStub({ branchShas = [PINNED_SHA], diffFor = SAME_DIFF } = {}) {
  const shas = [...branchShas];
  const calls = [];
  const fn = (_cwd, ...args) => {
    calls.push(args);
    const miss = { status: 1, stdout: '', stderr: '' };
    if (args[0] === 'diff') {
      const text = diffFor(`${args.at(-1)}`);
      return text === null ? miss : { status: 0, stdout: text, stderr: '' };
    }
    if (args[0] !== 'rev-parse') return miss;
    const ref = `${args.at(-1)}`;
    if (ref.startsWith('origin/')) {
      return { status: 0, stdout: 'deadbeef\n', stderr: '' };
    }
    const sha = shas.length > 1 ? shas.shift() : shas[0];
    return sha ? { status: 0, stdout: `${sha}\n`, stderr: '' } : miss;
  };
  fn.calls = calls;
  return fn;
}

function recordingProvider() {
  const posted = [];
  const updates = [];
  let nextId = 7000;
  return {
    posted,
    updates,
    provider: {
      getTicket: async (id) => ({
        id,
        state: 'open',
        title: 'Overlap Story',
        body: '',
        labels: ['agent::executing'],
      }),
      updateTicket: async (ticketId, payload) => {
        updates.push({ ticketId, payload });
      },
      postComment: async (ticketId, payload) => {
        const id = nextId++;
        posted.push({ ticketId, payload, id });
        return { commentId: id };
      },
      getTicketComments: async () => [],
      deleteComment: async () => {},
    },
  };
}

function reviewDouble({ severity = CLEAN, onCall = () => {} } = {}) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    await onCall(opts);
    return {
      status: 'ok',
      severity,
      report: `report for ${opts.headRef}`,
      posted: opts.deferPost ? false : true,
      postedCommentId: opts.deferPost ? null : 4242,
      commentTargetId: opts.commentTargetId ?? opts.ticketId,
      halted: severity.critical > 0,
      blockerReason: null,
    };
  };
  fn.calls = calls;
  return fn;
}

function depositRecorder() {
  const deposits = [];
  const fn = (deposit) => {
    deposits.push(deposit);
    return 'recorded';
  };
  fn.deposits = deposits;
  return fn;
}

function reviewArgs(overrides = {}) {
  return {
    cwd: '/repo',
    storyId: 5473,
    storyBranch: 'story-5473',
    baseBranch: 'main',
    provider: recordingProvider().provider,
    progress: () => {},
    readDepositFn: () => null,
    writeDepositFn: depositRecorder(),
    ...overrides,
  };
}

const sha256 = (text) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

function workerDeposit({
  diffText = SAME_DIFF(),
  headSha = PINNED_SHA,
  severity = CLEAN,
  storyId = 5473,
} = {}) {
  return {
    kind: 'story-review-deposit',
    storyId,
    headSha,
    baseRef: 'origin/main',
    diffDigest: sha256(diffText),
    createdAt: '2026-09-26T00:00:00.000Z',
    provider: 'chain[native,code-review]',
    severity,
    halted: severity.critical > 0,
    criticalByProvider:
      severity.critical > 0 ? { 'code-review': severity.critical } : {},
    findings: [],
    report: `worker report for ${headSha}`,
    degraded: false,
    degradations: [],
    blockerReason: null,
  };
}

/** Close's call once the pull request is open; `order` logs deposit writes and posts. */
function afterPr(overrides = {}) {
  const recorder = recordingProvider();
  const order = [];
  const postCalls = [];
  const lines = [];
  const runCodeReviewFn = overrides.runCodeReviewFn ?? reviewDouble();
  const args = reviewArgs({
    prUrl: PR_URL,
    prNumber: 123,
    provider: recorder.provider,
    gitSpawnFn: gitSpawnStub(),
    progress: (tag, msg) => lines.push(`${tag} ${msg}`),
    postReportFn: async (post) => {
      order.push(`post ${post.report}`);
      postCalls.push(post);
      return { posted: true, postedCommentId: 9100 };
    },
    writeDepositFn: (deposit) => order.push(deposit),
    ...overrides,
    runCodeReviewFn,
  });
  return {
    run: () => reviewAfterPrOpen(args),
    recorder,
    order,
    postCalls,
    lines,
    calls: runCodeReviewFn.calls,
  };
}

describe('a review the handoff left', () => {
  it('is posted to the PR and cross-referenced on the Story when its diff is the pushed one', async () => {
    const reads = [];
    const h = afterPr({
      readDepositFn: (id) => {
        reads.push(id);
        return workerDeposit();
      },
    });
    const outcome = await h.run();
    assert.deepEqual(reads, [5473]);
    assert.equal(h.calls.length, 0, 'no review computed');
    assert.deepEqual(
      h.order,
      [`post worker report for ${PINNED_SHA}`],
      'an adopted review is not rewritten',
    );
    assert.equal(h.postCalls[0].commentTargetId, 123, 'posts to the PR');
    assert.equal(outcome.halted, false);
    assert.equal(outcome.postedCommentId, 9100);
    assert.equal(outcome.crossRefPosted, true);
    assert.equal(h.recorder.posted[0].ticketId, 5473, 'Story cross-reference');
    assert.match(h.recorder.posted[0].payload.body, /issuecomment-9100/);
  });

  it('survives a base merge that leaves the diff text unchanged', async () => {
    // HEAD moved (the merge commit) but the three-dot diff text did not.
    const h = afterPr({
      gitSpawnFn: gitSpawnStub({ branchShas: [MOVED_SHA] }),
      readDepositFn: () => workerDeposit(),
    });
    await h.run();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.order, [`post worker report for ${PINNED_SHA}`]);
  });

  it('of another diff never posts: close reviews the pushed tree', async () => {
    const h = afterPr({
      gitSpawnFn: gitSpawnStub({
        branchShas: [MOVED_SHA],
        diffFor: DIFF_PER_HEAD,
      }),
      readDepositFn: () =>
        workerDeposit({ diffText: DIFF_PER_HEAD(`x...${PINNED_SHA}`) }),
    });
    await h.run();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].headRef, MOVED_SHA);
    assert.equal(h.order.at(-1), `post report for ${MOVED_SHA}`);
  });

  it('is not read when the diff is unreadable', async () => {
    const reads = [];
    const h = afterPr({
      gitSpawnFn: gitSpawnStub({ diffFor: () => null }),
      readDepositFn: () => {
        reads.push(1);
        return workerDeposit();
      },
    });
    await h.run();
    assert.deepEqual(reads, []);
    assert.equal(h.calls.length, 1);
  });

  // The digest drops linguist-generated sections, so a seat commit that only
  // writes baselines keeps the deposit adoptable.
  it('outlives a commit of generated paths; a reviewed path voids it', async () => {
    const SRC = 'diff --git a/x.js b/x.js\n+const x = 1;\n';
    const SEAT =
      'diff --git a/baselines/crap.json b/baselines/crap.json\n+{"rows":1}\n';
    const SRC2 = 'diff --git a/y.js b/y.js\n+const y = 2;\n';
    const attr = (args) => ({
      status: 0,
      stdout: args
        .slice(args.indexOf('--') + 1)
        .map(
          (p) =>
            `${p}\0linguist-generated\0${p.startsWith('baselines/') ? 'true' : 'unspecified'}\0`,
        )
        .join(''),
      stderr: '',
    });
    const closeWith = async (diff) => {
      const stub = gitSpawnStub({
        branchShas: [MOVED_SHA],
        diffFor: () => diff,
      });
      const h = afterPr({
        gitSpawnFn: (cwd, ...args) =>
          args[0] === 'check-attr' ? attr(args) : stub(cwd, ...args),
        readDepositFn: () => workerDeposit({ diffText: SRC.trimEnd() }),
      });
      await h.run();
      return h;
    };
    assert.equal((await closeWith(`${SRC}${SEAT}`)).calls.length, 0);
    const edited = await closeWith(`${SRC}${SEAT}${SRC2}`);
    assert.equal(edited.calls.length, 1, 'the deposit is void');
    assert.equal(edited.postCalls[0].report, `report for ${MOVED_SHA}`);
  });

  it('is adopted while the acceptance items are the ones it judged, else close reviews again', async () => {
    const closeWith = async (ticket) => {
      const { provider } = recordingProvider();
      const h = afterPr({
        provider: { ...provider, getTicket: ticket },
        readDepositFn: () => ({
          ...workerDeposit(),
          acceptanceItems: ['it holds'],
        }),
      });
      await h.run();
      return h;
    };
    const listing = (item) => async () => ({
      body: `## Acceptance\n- [ ] AC-1: ${item}\n`,
    });
    assert.equal((await closeWith(listing('it holds'))).calls.length, 0);
    const reworded = await closeWith(listing('it holds twice'));
    assert.equal(reworded.calls.length, 1);
    assert.deepEqual(reworded.calls[0].acceptance.criteria, ['it holds twice']);
    const unreadable = await closeWith(async () => {
      throw new Error('no answer');
    });
    assert.equal(unreadable.calls.length, 0);
  });

  it('still halts on its CRITICAL', async () => {
    const h = afterPr({
      readDepositFn: () =>
        workerDeposit({ severity: { ...CLEAN, critical: 1 } }),
    });
    const outcome = await h.run();
    assert.equal(outcome.halted, true);
    assert.equal(outcome.severity.critical, 1);
    assert.deepEqual(outcome.criticalByProvider, { 'code-review': 1 });
  });
});

describe('a review close computes', () => {
  /** Fails every `origin/<base>` lookup: the review base is unresolvable. */
  const noBase =
    (stub) =>
    (cwd, ...args) =>
      args[0] === 'rev-parse' && `${args.at(-1)}`.startsWith('origin/')
        ? { status: 1, stdout: '', stderr: '' }
        : stub(cwd, ...args);

  it('reviews the pushed SHA, not the ref, and deposits it before posting', async () => {
    const h = afterPr();
    await h.run();
    const [opts] = h.calls;
    assert.equal(opts.headRef, PINNED_SHA);
    assert.equal(opts.baseRef, 'origin/main');
    assert.equal(opts.deferPost, true, 'computes without posting');
    const [deposit, post] = h.order;
    assert.equal(deposit.headSha, PINNED_SHA);
    assert.equal(deposit.baseRef, 'origin/main');
    assert.equal(deposit.storyId, 5473);
    assert.equal(deposit.diffDigest, sha256(SAME_DIFF()));
    assert.equal(post, `post report for ${PINNED_SHA}`);

    const retry = afterPr({ readDepositFn: () => deposit });
    await retry.run();
    assert.equal(retry.calls.length, 0, 'the retry computed nothing');
  });

  it('halts on a CRITICAL, which is deposited too', async () => {
    const h = afterPr({
      runCodeReviewFn: reviewDouble({ severity: { ...CLEAN, critical: 2 } }),
    });
    const outcome = await h.run();
    assert.equal(outcome.halted, true);
    assert.equal(outcome.severity.critical, 2);
    assert.equal(h.order[0].halted, true);
  });

  it('that throws posts nothing', async () => {
    const h = afterPr({
      runCodeReviewFn: async () => {
        throw new Error('review provider down');
      },
    });
    await assert.rejects(h.run(), /review provider down/);
    assert.deepEqual(h.order, []);
  });

  it('routes the post logger through close progress', async () => {
    const h = afterPr({
      postReportFn: async ({ logger }) => {
        logger.info('posted ok');
        logger.warn('upsert slow');
        return { posted: false, postedCommentId: null };
      },
    });
    const outcome = await h.run();
    assert.equal(outcome.posted, false);
    assert.ok(h.lines.includes('REVIEW posted ok'));
    assert.ok(h.lines.includes('REVIEW ⚠️ upsert slow'));
  });

  it('is not deposited when degraded, over an unreadable diff or an unresolvable base', async () => {
    const degraded = async (opts) => ({
      ...(await reviewDouble()(opts)),
      degraded: true,
      degradations: [{ tool: 'code-review', gate: 'quota' }],
    });
    for (const overrides of [
      { runCodeReviewFn: degraded },
      { gitSpawnFn: gitSpawnStub({ diffFor: () => null }) },
      { gitSpawnFn: noBase(gitSpawnStub()) },
    ]) {
      const writeDepositFn = depositRecorder();
      await afterPr({ ...overrides, writeDepositFn }).run();
      assert.deepEqual(writeDepositFn.deposits, []);
    }
  });

  it('is skipped when the PR number is unparseable', async () => {
    const h = afterPr({ prNumber: null });
    const outcome = await h.run();
    assert.equal(outcome.skipped, true);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.order, []);
  });

  it('whose deposit cannot be written is one REVIEW warning, never a failure', async () => {
    const h = afterPr({
      writeDepositFn: () => {
        throw new Error('disk full');
      },
    });
    const outcome = await h.run();
    assert.equal(outcome.posted, true);
    assert.equal(outcome.halted, false);
    assert.deepEqual(
      h.lines.filter((l) => /Could not deposit/.test(l)),
      ['REVIEW ⚠️ Could not deposit the Story-scope review: disk full'],
    );
  });
});

let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-review-overlap-');
});
afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function fakeConfig() {
  return {
    project: { baseBranch: 'main', commands: {}, paths: { tempRoot } },
    delivery: {
      // Off: with isolation on, close would recreate the missing worktree.
      worktreeIsolation: {
        enabled: false,
        root: '.no-such-worktree-root',
        reapOnSuccess: false,
      },
    },
  };
}

function mockCollaborators(t, gitSpawn = gitSpawnStub()) {
  t.mock.module(GIT_UTILS_URL, {
    namedExports: {
      getStoryBranch: (s) => `story-${Number(s)}`,
      isStoryBranch: (name) => /^story-\d+$/.test(name),
      parseStoryBranch: (name) =>
        Number(/^story-(\d+)$/.exec(name)?.[1]) || null,
      gitSync: () => ({ status: 0, stdout: '', stderr: '' }),
      gitSyncWithEnv: () => '',
      gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      gitSpawn,
      createGitInterface: () => ({
        gitSync: () => '',
        gitSpawn: () => ({ status: 0, stdout: '', stderr: '' }),
        gitFetchWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
        gitPullWithRetry: async () => ({ status: 0, stdout: '', stderr: '' }),
      }),
    },
  });
  t.mock.module(WORKTREE_MANAGER_URL, {
    namedExports: {
      WorktreeManager: class {
        async reap() {}
      },
      parseWorktreePorcelain: () => [],
    },
  });
}

function skipWithoutModuleMocks(t) {
  if (typeof t.mock?.module === 'function') return false;
  t.skip('module mocking unavailable without --experimental-test-module-mocks');
  return true;
}

function closeArgs({ recorder, events, runCodeReview, ...rest }) {
  return {
    storyId: 5473,
    cwd: '/repo',
    skipValidation: false,
    skipSync: true,
    waitForMerge: false,
    injectedProvider: recorder.provider,
    injectedConfig: fakeConfig(),
    injectedGh: makeFakeGh((args) => {
      events.push(`gh ${args[1]}`);
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return `${PR_URL}\n`;
      if (args[1] === 'merge') return '';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    }),
    injectedRunCodeReview: runCodeReview,
    injectedRunHandoff: fakeHandoff(),
    ...rest,
  };
}

const prComments = (recorder) =>
  recorder.posted.filter((c) => c.ticketId === 123);

describe('runSingleStoryClose — the review follows the open pull request', () => {
  it('is computed once, after the PR exists, and timed as its own phase', async (t) => {
    if (skipWithoutModuleMocks(t)) return;
    const events = [];
    mockCollaborators(t);
    const runCodeReview = reviewDouble({
      onCall: async () => {
        events.push('review');
        await new Promise((r) => setTimeout(r, 250));
      },
    });
    const recorder = recordingProvider();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=overlap-ok`);
    const { success, terminal } = await runSingleStoryClose(
      closeArgs({ recorder, events, runCodeReview }),
    );

    assert.equal(success, true);
    assert.equal(runCodeReview.calls.length, 1, 'one review, not two');
    assert.equal(runCodeReview.calls[0].headRef, PINNED_SHA);
    assert.ok(events.indexOf('gh create') < events.indexOf('review'));
    assert.ok(events.indexOf('review') < events.indexOf('gh merge'));
    const [reviewComment] = prComments(recorder);
    assert.match(reviewComment.payload.body, new RegExp(PINNED_SHA));
    const reviewSeconds = terminal.phaseDurations['code-review'];
    assert.ok(reviewSeconds >= 0.2, `review wall time ${reviewSeconds}s`);
    const { validateTerminalEnvelope } = await import(
      '../.agents/scripts/lib/orchestration/story-deliver-terminal.js'
    );
    assert.equal(validateTerminalEnvelope(terminal).valid, true);
  });

  it('a close whose handoff stopped, or waited in vain for the lock, reviews and posts nothing', async (t) => {
    if (skipWithoutModuleMocks(t)) return;
    mockCollaborators(t);
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=overlap-fail`);
    const closeWith = async (envelope) => {
      const events = [];
      const recorder = recordingProvider();
      const runCodeReview = reviewDouble();
      const settled = await runSingleStoryClose(
        closeArgs({
          recorder,
          events,
          runCodeReview,
          injectedRunHandoff: fakeHandoff(envelope),
        }),
      ).catch((err) => err);
      assert.equal(runCodeReview.calls.length, 0);
      assert.equal(prComments(recorder).length, 0);
      assert.equal(events.includes('gh create'), false, 'no pull request');
      return settled;
    };
    const stopped = await closeWith(stoppedEnvelope({ name: 'preflight' }));
    assert.equal(stopped.closePhase, 'close-validation');
    const lockWait = { waitedSeconds: 900, expired: true };
    const { terminal } = await closeWith(
      stoppedEnvelope(
        { name: 'credited-run' },
        { cause: 'lock-wait-expired', lockWait },
      ),
    );
    assert.equal(terminal.status, 'pending');
  });

  it('a CRITICAL blocks the arm; the override arms and records the reason on Story and PR', async (t) => {
    if (skipWithoutModuleMocks(t)) return;
    const critical = { ...CLEAN, critical: 1 };
    mockCollaborators(t);
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=overlap-critical`
    );

    const blockedEvents = [];
    const blocked = recordingProvider();
    await assert.rejects(
      runSingleStoryClose(
        closeArgs({
          recorder: blocked,
          events: blockedEvents,
          runCodeReview: reviewDouble({ severity: critical }),
        }),
      ),
      /reported 1 critical blocker/,
    );
    assert.equal(blockedEvents.includes('gh merge'), false, 'never armed');
    assert.equal(prComments(blocked).length, 1, 'findings still posted');

    const REASON = 'false positive: exempt generated schema module';
    const overriddenEvents = [];
    const overridden = recordingProvider();
    const { terminal } = await runSingleStoryClose(
      closeArgs({
        recorder: overridden,
        events: overriddenEvents,
        runCodeReview: reviewDouble({ severity: critical }),
        overrideReviewBlock: REASON,
      }),
    );
    assert.ok(overriddenEvents.includes('gh merge'), 'the override arms');
    const records = overridden.posted.filter((c) =>
      c.payload.body.includes(REASON),
    );
    assert.deepEqual(
      records.map((c) => c.ticketId).sort((a, b) => a - b),
      [123, 5473],
    );
    assert.equal(terminal.gates.codeReview, 'overridden');
  });

  it('adopts a matching worker deposit: no review computed, the deposit posts, a CRITICAL blocks and the override records its reason', async (t) => {
    if (skipWithoutModuleMocks(t)) return;
    mockCollaborators(t);
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=overlap-deposit`
    );
    const config = fakeConfig();
    writeReviewDeposit(workerDeposit({ severity: { ...CLEAN, critical: 1 } }), {
      config,
    });
    assert.ok(
      existsSync(storyReviewDepositPath(5473, config)),
      'deposit written',
    );

    const blockedEvents = [];
    const blocked = recordingProvider();
    const blockedReview = reviewDouble();
    await assert.rejects(
      runSingleStoryClose(
        closeArgs({
          recorder: blocked,
          events: blockedEvents,
          runCodeReview: blockedReview,
          injectedConfig: config,
        }),
      ),
      /reported 1 critical blocker/,
    );
    assert.equal(blockedReview.calls.length, 0, 'close computed nothing');
    assert.equal(blockedEvents.includes('gh merge'), false, 'never armed');
    const [posted] = prComments(blocked);
    assert.match(posted.payload.body, /worker report for/);

    const REASON = 'false positive: reviewed by the operator';
    const overriddenEvents = [];
    const overridden = recordingProvider();
    const overriddenReview = reviewDouble();
    const { terminal } = await runSingleStoryClose(
      closeArgs({
        recorder: overridden,
        events: overriddenEvents,
        runCodeReview: overriddenReview,
        injectedConfig: config,
        overrideReviewBlock: REASON,
      }),
    );
    assert.equal(overriddenReview.calls.length, 0);
    assert.ok(overriddenEvents.includes('gh merge'), 'the override arms');
    assert.equal(terminal.gates.codeReview, 'overridden');
    assert.ok(
      overridden.posted.some((c) => c.payload.body.includes(REASON)),
      'the override reason is recorded',
    );
  });

  it('--skip-validation still reviews the pushed tree', async (t) => {
    if (skipWithoutModuleMocks(t)) return;
    const events = [];
    mockCollaborators(t);
    const runCodeReview = reviewDouble();
    const recorder = recordingProvider();
    const runHandoff = fakeHandoff();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=overlap-skip`);
    await runSingleStoryClose(
      closeArgs({
        recorder,
        events,
        runCodeReview,
        injectedRunHandoff: runHandoff,
        skipValidation: true,
      }),
    );
    assert.deepEqual(runHandoff.calls, [], 'nothing is checked');
    assert.equal(runCodeReview.calls.length, 1);
    assert.equal(runCodeReview.calls[0].headRef, PINNED_SHA);
    assert.equal(prComments(recorder).length, 1, 'posted to the PR');
  });
});
