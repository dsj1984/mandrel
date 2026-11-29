/**
 * Guard and degrade paths of the plan-persist story modules: the identity
 * helpers, the best-effort GitHub I/O, and the fail-closed entry guards.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ensurePersistLabel,
  findOpenStoryByPlanFingerprint,
  indexExistingStories,
  mirrorNativeDependencyEdges,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/story-github.js';
import {
  derivePlanRunId,
  extractPlanFingerprint,
  normalizePlanRunId,
  planFingerprintMarker,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/story-identity.js';
import {
  assemblePlanStories,
  createStoryIssues,
  foldSpecIntoStoryBody,
  markStoriesReady,
  normalizeStoryTicket,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';

describe('story-identity', () => {
  it('rejects an absent plan-run id', () => {
    assert.throws(() => normalizePlanRunId(undefined), /non-empty planRunId/);
  });

  it('derives a stable id from a non-array input', () => {
    assert.equal(derivePlanRunId(null), derivePlanRunId([]));
  });

  it('reads back the marker it renders, and nothing from a non-string', () => {
    assert.equal(
      extractPlanFingerprint(planFingerprintMarker('abc123')),
      'abc123',
    );
    assert.equal(extractPlanFingerprint(42), null);
  });
});

describe('story-github', () => {
  it('skips listed issues that carry no integer id', async () => {
    const { byFingerprint, idsByTitle } = await indexExistingStories({
      listIssuesByLabel: async () => [
        { title: 'no id', body: planFingerprintMarker('ff') },
      ],
    });
    assert.equal(byFingerprint.size, 0);
    assert.equal(idsByTitle.size, 0);
  });

  it('answers null for an empty fingerprint without listing', async () => {
    let listed = false;
    const found = await findOpenStoryByPlanFingerprint({
      provider: {
        listIssuesByLabel: async () => {
          listed = true;
          return [];
        },
      },
      fingerprint: '',
    });
    assert.equal(found, null);
    assert.equal(listed, false);
  });

  it('degrades to null when the dependency write context throws', async () => {
    const summary = await mirrorNativeDependencyEdges({
      provider: {
        getDependencyWriteContext: () => {
          throw new Error('no context');
        },
        getTicket: async () => ({}),
      },
      stories: [{ slug: 'b', depends_on: ['a'] }],
      idBySlug: new Map([
        ['a', 1],
        ['b', 2],
      ]),
    });
    assert.equal(summary, null);
  });

  it('drops a label the remote reports missing', async () => {
    const apply = await ensurePersistLabel({
      provider: { ensureLabels: async () => ({ missing: ['plan-run::x'] }) },
      label: 'plan-run::x',
      color: '#000000',
      description: 'd',
      role: 'cohort',
    });
    assert.equal(apply, false);
  });
});

describe('story-ops guards', () => {
  it('rejects a non-object ticket and a ticket with no slug', () => {
    assert.throws(() => normalizeStoryTicket(null), /must be an object/);
    assert.throws(() => normalizeStoryTicket({ title: 'x' }), /non-empty slug/);
  });

  it('builds the body from top-level fields and defaults the title', () => {
    const n = normalizeStoryTicket({ slug: 'solo' });
    assert.equal(n.title, 'Story solo');
    assert.deepEqual(n.depends_on, []);
  });

  it('gives a body with no references an empty list', () => {
    const { bodyObject } = foldSpecIntoStoryBody({ spec: '' }, 'solo');
    assert.deepEqual(bodyObject.references, []);
  });

  it('rejects an empty payload and a dependency cycle', () => {
    assert.throws(() => assemblePlanStories([]), /non-empty array/);
    assert.throws(
      () =>
        assemblePlanStories([
          { slug: 'a', depends_on: ['b'] },
          { slug: 'b', depends_on: ['a'] },
        ]),
      /dependency cycle/,
    );
  });

  it('fails closed on a provider that cannot create or relabel', async () => {
    await assert.rejects(
      createStoryIssues({ provider: {}, stories: [] }),
      /does not expose createIssue/,
    );
    await assert.rejects(
      markStoriesReady({ provider: {}, created: [] }),
      /does not expose updateTicket/,
    );
  });

  it('rejects a create that returns no numeric id', async () => {
    const { stories } = assemblePlanStories([{ slug: 'solo' }]);
    await assert.rejects(
      createStoryIssues({
        provider: { createIssue: async () => ({ url: 'u' }) },
        stories,
      }),
      /did not return a numeric id/,
    );
  });
});
