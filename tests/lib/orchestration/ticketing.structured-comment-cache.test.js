/**
 * The shared comment writer over the real `CommentGateway` and a fake `gh`
 * holding one repository's comments: what an update sends, what survives a
 * refused one, and what the process-level comment cache serves afterwards.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { GhNotFoundError } from '../../../.agents/scripts/lib/gh-exec.js';
import { handleSyncFailure } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/base-sync.js';
import { pendOnFlipFailed } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/merge-wait-block.js';
import { handleOverriddenReviewBlock } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/review-override.js';
import { runWrongTreeGuardPhase } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/wrong-tree-guard.js';
import { structuredCommentMarker } from '../../../.agents/scripts/lib/orchestration/ticketing/reads.js';
import {
  findStructuredComment,
  postStructuredComment,
  upsertStructuredComment,
} from '../../../.agents/scripts/lib/orchestration/ticketing.js';
import { CommentGateway } from '../../../.agents/scripts/providers/github/comments.js';

const STORY = 1795;
const FRICTION_LEAD =
  '⚠️ **Friction**\n\n<!-- ap:structured-comment type="friction" -->\n\n';

/** `gh` prints the status on stderr only; `err.status` stays unset. */
const notFound = () =>
  new GhNotFoundError('gh-exec: GitHub resource not found', {
    stderr: 'gh: Not Found (HTTP 404)',
  });
const refused = () =>
  Object.assign(new Error('gh-exec: gh exited with code 1'), {
    stderr: 'gh: Validation Failed (HTTP 422)',
  });

/** `failOn[METHOD]` builds the error every request of that method throws. */
function makeRepo() {
  let nextId = 1000;
  const repo = { comments: [], requests: [], failOn: {} };
  const answer = (json) => ({ stdout: JSON.stringify(json), stderr: '' });
  const handlers = {
    GET: (ticketId) =>
      answer(repo.comments.filter((c) => c.ticketId === ticketId)),
    POST: (ticketId, { body }) => {
      const comment = { id: nextId++, ticketId, body };
      repo.comments.push(comment);
      return answer(comment);
    },
    PATCH: (id, { body }) => {
      const comment = repo.comments.find((c) => c.id === id);
      if (!comment) throw notFound();
      comment.body = body;
      return answer(comment);
    },
  };
  const api = async ({ method, endpoint, body }) => {
    repo.requests.push(method);
    if (repo.failOn[method]) throw repo.failOn[method]();
    return handlers[method](Number(/\/(\d+)(?:\/|$)/.exec(endpoint)[1]), body);
  };
  /** A provider with cold caches, as a separate process has. */
  repo.connect = () =>
    new CommentGateway({ gh: { api }, owner: 'o', repo: 'r' });
  repo.bodies = () => repo.comments.map((c) => c.body);
  return repo;
}

let repo;
let provider;
beforeEach(() => {
  repo = makeRepo();
  provider = repo.connect();
});

const upsertPlan = (body, on = provider) =>
  upsertStructuredComment(on, STORY, 'story-plan-state', body);
const upsertFriction = (body, on = provider) =>
  upsertStructuredComment(on, STORY, 'friction', body);
const overrideReview = (on) =>
  handleOverriddenReviewBlock({
    provider: on,
    storyId: STORY,
    prUrl: 'https://github.com/o/r/pull/9',
    criticalCount: 1,
    reason: 'false positive',
    emitFrictionFn: async () => {},
  });
const blockOnSync = (on) =>
  handleSyncFailure({
    provider: on,
    storyId: STORY,
    syncCwd: '/nowhere',
    baseBranch: 'main',
    storyBranch: `story-${STORY}`,
    result: { kind: 'conflict', conflictFiles: ['a.js'] },
    handBack: true,
    progress: () => {},
  });

describe('upsertStructuredComment — edit in place', () => {
  it('sends one edit, no delete and no create, and the comment keeps its id', async () => {
    const first = await upsertPlan('v1');
    repo.requests.length = 0;
    const second = await upsertPlan('v2');
    assert.deepEqual(repo.requests, ['PATCH']);
    assert.equal(second.commentId, first.commentId);
    assert.equal(repo.comments.length, 1);
    assert.match(repo.comments[0].body, /v2$/);
  });

  it('finds the comment an earlier process posted', async () => {
    await upsertPlan('v1', repo.connect());
    repo.requests.length = 0;
    await upsertPlan('v2');
    assert.deepEqual(repo.requests, ['GET', 'PATCH']);
  });

  it('serves the edited body to the next lookup without a request', async () => {
    await upsertPlan('v1');
    await upsertPlan('v2');
    repo.requests.length = 0;
    const row = await findStructuredComment(
      provider,
      STORY,
      'story-plan-state',
    );
    assert.deepEqual(repo.requests, []);
    assert.equal(row.id, repo.comments[0].id);
    assert.match(row.body, /v2$/);
  });

  it('keeps the badge a posted comment of the type gets', async () => {
    await upsertStructuredComment(provider, STORY, 'progress', 'v1');
    await upsertStructuredComment(provider, STORY, 'progress', 'v2');
    assert.deepEqual(repo.bodies(), [
      `🔄 **Progress**\n\n${structuredCommentMarker('progress')}\n\nv2`,
    ]);
  });

  it('a refused edit throws, leaving the old comment and no second copy', async () => {
    await upsertPlan('v1');
    const before = repo.bodies();
    repo.failOn.PATCH = refused;
    await assert.rejects(() => upsertPlan('v2'), /exited with code 1/);
    assert.deepEqual(repo.bodies(), before);
    assert.equal(repo.requests.filter((m) => m === 'POST').length, 1);
  });

  it('posts once again when the comment was deleted by hand', async () => {
    await upsertPlan('v1');
    repo.comments.length = 0;
    await upsertPlan('v2');
    assert.equal(repo.comments.length, 1);
    assert.match(repo.comments[0].body, /v2$/);
  });

  it('forgets a deleted comment even when the post that replaces it fails', async () => {
    await upsertPlan('v1');
    repo.comments.length = 0;
    repo.failOn.POST = refused;
    await assert.rejects(() => upsertPlan('v2'));
    assert.equal(
      await findStructuredComment(provider, STORY, 'story-plan-state'),
      null,
    );
  });

  it('distinct attrs do not share a comment or a cache slot', async () => {
    for (const wave of [1, 2]) {
      await upsertStructuredComment(
        provider,
        STORY,
        'progress',
        `wave-${wave} body`,
        { wave },
      );
    }
    assert.equal(repo.comments.length, 2);
    assert.deepEqual(repo.requests, ['GET', 'POST', 'GET', 'POST']);
  });
});

describe('friction comments are a log', () => {
  it('adds each note, the later one last, whichever function writes it', async () => {
    await upsertFriction('one');
    await postStructuredComment(provider, STORY, 'friction', 'two');
    await upsertFriction('three');
    assert.deepEqual(repo.bodies(), [
      `${FRICTION_LEAD}one`,
      `${FRICTION_LEAD}two`,
      `${FRICTION_LEAD}three`,
    ]);
    assert.ok(!repo.requests.includes('PATCH'));
  });

  it('skips the note the newest one already holds and answers its id', async () => {
    const first = await upsertFriction('same\n');
    const again = await upsertFriction('same\n');
    const rerun = repo.connect();
    const later = await upsertFriction('same\n', rerun);
    const posted = await postStructuredComment(
      rerun,
      STORY,
      'friction',
      'same\n',
    );
    for (const out of [again, later, posted]) {
      assert.equal(out.commentId, first.commentId);
    }
    assert.equal(repo.comments.length, 1);
  });

  it('repeats a text that is no longer the newest, also when another process added the note between', async () => {
    await upsertFriction('one');
    await upsertFriction('two', repo.connect());
    await upsertFriction('one');
    assert.deepEqual(
      repo.bodies().map((b) => b.slice(FRICTION_LEAD.length)),
      ['one', 'two', 'one'],
    );
  });

  it('a re-run that reports disjoint dirt and then stops on the same sync block adds nothing', async () => {
    const close = async () => {
      const on = repo.connect();
      await runWrongTreeGuardPhase({
        cwd: '/repo',
        worktreePath: '/repo/.worktrees/story-1795',
        storyId: STORY,
        provider: on,
        progress: () => {},
        // Only the main checkout is dirty, on a path outside the Story diff.
        gitSpawn: (cwd, verb) => {
          if (verb !== 'status') return { status: 0, stdout: 'src/a.js\n' };
          return { status: 0, stdout: cwd === '/repo' ? ' M other.js\n' : '' };
        },
      });
      await blockOnSync(on);
    };
    await close();
    const before = repo.bodies();
    assert.equal(before.length, 2);
    await close();
    assert.deepEqual(repo.bodies(), before);
  });

  it('a re-run that repeats an override and then the same block adds nothing', async () => {
    for (const on of [repo.connect(), repo.connect()]) {
      await overrideReview(on);
      await blockOnSync(on);
    }
    assert.equal(repo.comments.length, 2);
  });

  it('still posts the note when the earlier ones cannot be read', async () => {
    repo.failOn.GET = refused;
    await upsertFriction('one');
    assert.deepEqual(repo.bodies(), [`${FRICTION_LEAD}one`]);
  });

  it("an operator's review override is still there after a later base-sync block", async () => {
    await overrideReview(provider);
    const [override] = repo.bodies();
    await blockOnSync(provider);
    assert.equal(repo.comments.length, 2);
    assert.equal(repo.comments[0].body, override);
    assert.match(override, /false positive/);
    assert.match(repo.comments[1].body, /a\.js/);
  });

  it('the merge-wait and wrong-tree notes carry the marker under the badge', async () => {
    const pended = await pendOnFlipFailed({
      storyId: STORY,
      prUrl: 'https://github.com/o/r/pull/9',
      reason: 'label write refused',
      elapsedSeconds: 1,
      provider,
    });
    await assert.rejects(() =>
      runWrongTreeGuardPhase({
        cwd: '/repo',
        worktreePath: '/repo/.worktrees/story-1795',
        storyId: STORY,
        provider,
        progress: () => {},
        gitSpawn: (_cwd, verb) =>
          verb === 'status'
            ? { status: 0, stdout: ' M src/a.js\n' }
            : { status: 0, stdout: 'src/a.js\n' },
      }),
    );
    assert.equal(repo.comments.length, 2);
    for (const body of repo.bodies()) assert.ok(body.startsWith(FRICTION_LEAD));
    assert.equal(pended.frictionCommentId, String(repo.comments[0].id));
  });
});

describe('postStructuredComment — type marker', () => {
  it('writes the marker and lets the next lookup find the comment', async () => {
    assert.equal(
      await findStructuredComment(provider, STORY, 'notification'),
      null,
    );
    await postStructuredComment(provider, STORY, 'notification', 'hi');
    assert.deepEqual(repo.bodies(), [
      `📢 **Notification**\n\n${structuredCommentMarker('notification')}\n\nhi`,
    ]);
    const row = await findStructuredComment(provider, STORY, 'notification');
    assert.equal(row.id, repo.comments[0].id);
  });

  it('leaves a body that opens with its own marker as it is', async () => {
    const body = `${structuredCommentMarker('coordination-event', { kind: 'landed' })}\nvisible`;
    await postStructuredComment(provider, STORY, 'coordination-event', body);
    assert.deepEqual(repo.bodies(), [body]);
  });
});
