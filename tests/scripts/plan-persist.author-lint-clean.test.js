/**
 * A Story body hand-authored following only the
 * story-author system prompt — the deterministic body-format lints stated
 * example-first — passes `plan-persist --dry-run` on the FIRST attempt, with no
 * fail-retry round-trip. The dry-run exercises the same validator / parser /
 * assemble gates a real persist runs, write-free.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runPlanPersist } from '../../.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js';

/** Minimal write-capturing provider — dry-run must touch none of it. */
function fakeProvider() {
  const created = [];
  return {
    created,
    async createIssue(args) {
      created.push(args);
      return { id: 9000 + created.length, url: 'https://example.test/x' };
    },
    async updateTicket() {},
    async postComment() {
      return { commentId: 1, id: 1 };
    },
    async getTicket(id) {
      return { id, state: 'open', body: '', labels: [] };
    },
    async listIssuesByLabel() {
      return [];
    },
    async getTicketComments() {
      return [];
    },
  };
}

/**
 * A Story authored exactly as the prompt prescribes: `acceptance[]` / `verify[]`
 * at top level, a `body` string with `## Goal` + plain-path `## Changes`
 * bullets, and the matching body sections omitted so
 * persist syncs them in. Every deterministic lint is satisfied up front.
 */
function promptAuthoredStory() {
  const body = [
    '## Goal',
    'Exchange short-lived JWTs so a session survives a server restart.',
    '',
    '## Spec',
    'Add a token-exchange seam behind the existing auth boundary.',
    '',
    '## Changes',
    '- tests/scripts/plan-persist.flat-stories.test.js',
  ].join('\n');

  return {
    slug: 'jwt-exchange',
    type: 'story',
    title: 'Implement JWT token exchange',
    acceptance: ['`npm run validate` exits 0 after the exchange lands'],
    verify: ['npm run validate (validate)'],
    body,
  };
}

describe('AC-3: a prompt-authored Story passes dry-run on the first attempt', () => {
  it('assembles and validates write-free without throwing', async () => {
    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [promptAuthoredStory()] },
      config: {},
      opts: { dryRun: true, skipCleanup: true },
    });

    assert.equal(result.stories.length, 1);
    assert.equal(provider.created.length, 0);
  });

  it('prints no warning and no repair for a correct draft', async () => {
    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [promptAuthoredStory()] },
      config: {},
      opts: { dryRun: true, skipCleanup: true },
    });
    assert.deepEqual(result.repairs, []);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.newPaths, []);
  });

  it('repairs a note beside a path, and reports it', async () => {
    const noted = promptAuthoredStory();
    noted.body += ' (extend it)';
    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [noted] },
      config: {},
      opts: { dryRun: true, skipCleanup: true },
    });
    assert.deepEqual(result.repairs, [
      {
        slug: 'jwt-exchange',
        field: 'changes',
        from: 'tests/scripts/plan-persist.flat-stories.test.js (extend it)',
        path: 'tests/scripts/plan-persist.flat-stories.test.js',
        assumption: null,
      },
    ]);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /repaired to/);
  });

  it('still refuses a `deletes` naming a path absent at base (Story #5342 control)', async () => {
    // A removal of something that is not there is a planning error.
    const broken = promptAuthoredStory();
    broken.body = broken.body.replace(
      '- tests/scripts/plan-persist.flat-stories.test.js',
      '- {"path": "tests/scripts/plan-persist.no-such-file.test.js", "assumption": "deletes"}',
    );

    await assert.rejects(
      () =>
        runPlanPersist({
          provider: fakeProvider(),
          artifacts: { stories: [broken] },
          config: {},
          opts: { dryRun: true, skipCleanup: true },
        }),
      /changes\[\] deletes tests\/scripts\/plan-persist\.no-such-file\.test\.js, which is absent/,
    );
  });

  it('persists a Story with an empty verify[], listing it as a warning (Story #5342 AC-4)', async () => {
    const story = promptAuthoredStory();
    story.verify = [];

    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [story] },
      config: {},
      opts: { dryRun: true, skipCleanup: true },
    });
    assert.equal(result.stories.length, 1);
    assert.ok(
      result.warnings.some((w) => /lists no verify\[\] entry/.test(w)),
      `the empty verify[] is warned about, not refused: ${result.warnings.join('\n')}`,
    );
  });

  it('refuses a Story with an empty acceptance[] (Story #5342 AC-4 control)', async () => {
    const story = promptAuthoredStory();
    story.acceptance = [];

    await assert.rejects(
      () =>
        runPlanPersist({
          provider: fakeProvider(),
          artifacts: { stories: [story] },
          config: {},
          opts: { dryRun: true, skipCleanup: true },
        }),
      /lack an inline acceptance contract/,
    );
  });

  it('persists acceptance quoting a non-conventional subject prefix (Story #5342 AC-5)', async () => {
    // The subject-prefix validator is gone; the commit-msg hook and
    // normalize-pr-title.js are where a bad subject is actually caught.
    const story = promptAuthoredStory();
    story.acceptance = ["Commit subject begins with 'baseline-refresh:'"];

    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [story] },
      config: {},
      opts: { dryRun: true, skipCleanup: true },
    });
    assert.equal(result.stories.length, 1);
  });

  it('still refuses the one Changes shape only the author can resolve (control)', async () => {
    // A bullet with no path-shaped token cannot be salvaged: persist must
    // reject it — proving the dry-run above passes because the format is
    // correct (or repairable), not because the gates are inert.
    const broken = promptAuthoredStory();
    broken.body = broken.body.replace(
      '- tests/scripts/plan-persist.flat-stories.test.js',
      '- tidy up the persist tests',
    );

    await assert.rejects(
      () =>
        runPlanPersist({
          provider: fakeProvider(),
          artifacts: { stories: [broken] },
          config: {},
          opts: { dryRun: true, skipCleanup: true },
        }),
      /is prose, not a path/,
    );
  });
});
