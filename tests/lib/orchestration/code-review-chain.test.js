import assert from 'node:assert/strict';
import test from 'node:test';

import { runCodeReview } from '../../../.agents/scripts/lib/orchestration/code-review.js';
import { reviewGateValue } from '../../../.agents/scripts/lib/orchestration/review-providers/degraded-gates.js';
import {
  createChainProvider,
  createReviewProvider,
} from '../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';

function noopUpsert() {
  return async () => {};
}
function recordingUpsert() {
  const calls = [];
  return {
    calls,
    fn: async (...args) => {
      calls.push(args);
    },
  };
}
function baseConfig() {
  return {
    project: { baseBranch: 'main' },
    delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
  };
}

test('runCodeReview: ticketLabels opt is forwarded into ReviewInput.labels', async () => {
  const seen = [];
  const adapter = {
    runReview: async (input) => {
      seen.push(input.labels);
      return [];
    },
  };
  await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    reviewProvider: adapter,
    resolveConfigFn: baseConfig,
    upsertCommentFn: noopUpsert(),
    ticketLabels: ['risk::high', 'meta::framework-gap'],
  });
  assert.deepEqual(seen[0], ['risk::high', 'meta::framework-gap']);
});

test('runCodeReview: chain critical finding triggers halted=true', async () => {
  const chain = createChainProvider({
    inline: [
      {
        name: 'a',
        provider: { runReview: async () => [] },
        gate: () => true,
      },
      {
        name: 'b',
        provider: {
          runReview: async () => [
            { severity: 'critical', title: 'kaboom', body: 'b' },
          ],
        },
        gate: () => true,
      },
    ],
  });
  const out = await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    reviewProvider: chain,
    resolveConfigFn: baseConfig,
    upsertCommentFn: noopUpsert(),
  });
  assert.equal(out.halted, true);
  assert.equal(out.severity.critical, 1);
  assert.match(out.blockerReason, /1 critical/);
});

/**
 * One review over the real factory and `config`'s chain. `registry` replaces
 * the reviewers, so no CLI is probed or spawned.
 */
async function reviewThrough(codeReview, registry, extra = {}) {
  const upsert = recordingUpsert();
  const out = await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    changedFiles: ['a.js'],
    resolveConfigFn: () => ({
      project: { baseBranch: 'main' },
      ...(codeReview ? { delivery: { codeReview } } : {}),
    }),
    createReviewProviderFn: (cfg, opts) =>
      createReviewProvider(cfg, { ...opts, inlineRegistry: registry }),
    verifier: { host: 'claude', probeFn: () => false },
    historyDeps: { fsImpl: memoryFs() },
    upsertCommentFn: upsert.fn,
    ...extra,
  });
  return { out, body: upsert.calls[0][3] };
}

/** An empty review history whose writes go nowhere. */
const memoryFs = () => ({
  readFileSync: () => {
    throw new Error('ENOENT');
  },
  mkdirSync: () => {},
  writeFileSync: () => {},
  renameSync: () => {},
  rmSync: () => {},
});

const reviewer =
  (findings = []) =>
  () => ({ runReview: async () => findings });
const noCli = () => {
  throw new Error('CLI not on PATH');
};
const verdictMissing = (out) =>
  out.degradations
    .filter((d) => d.kind === 'verdict-missing')
    .map((d) => d.surface);

test('with no providers set, the model reviewer alone reviews and is named', async () => {
  const { out, body } = await reviewThrough(null, {
    'llm-review': reviewer([{ severity: 'medium', title: 't', body: 'b' }]),
  });
  assert.match(body, /^\*\*Provider\*\*: `llm-review`$/m);
  assert.deepEqual(
    out.findings.map((f) => f.provider),
    ['llm-review'],
  );
});

test('with neither CLI the review completes, names no provider and records both missing verdicts', async () => {
  const acceptance = { criteria: ['it works'], waivers: [] };
  const { out, body } = await reviewThrough(
    null,
    { 'llm-review': noCli },
    { acceptance },
  );
  assert.equal(out.status, 'ok');
  assert.equal(out.halted, false);
  assert.equal(out.providerName, 'none');
  assert.match(body, /^\*\*Provider\*\*: `none`$/m);
  assert.deepEqual(verdictMissing(out), ['llm-review', 'acceptance']);
  assert.equal(out.degradations.length, 2);
  assert.equal(reviewGateValue(out.degradations), 'unreviewed');
  assert.doesNotMatch(body, /✅ No findings/);
});

test('a pinned optional reviewer whose CLI is missing is not named as having reviewed', async () => {
  const pinned = [{ name: 'codex', optional: true }, { name: 'code-review' }];
  const both = await reviewThrough(
    { providers: pinned },
    { codex: noCli, 'code-review': reviewer() },
  );
  assert.match(both.body, /^\*\*Provider\*\*: `code-review`$/m);
  assert.deepEqual(verdictMissing(both.out), ['codex']);

  const alone = await reviewThrough(
    { providers: pinned.slice(0, 1) },
    { codex: noCli },
  );
  assert.match(alone.body, /^\*\*Provider\*\*: `none`$/m);
});

test('a reviewer that ran without a verdict is not named, and several that gave one are', async () => {
  const loggedOut = () => ({
    runReview: async () => [],
    getDegradations: () => [
      { surface: 's', kind: 'verdict-missing', reason: 'not logged in' },
    ],
  });
  const silent = await reviewThrough(null, { 'llm-review': loggedOut });
  assert.equal(silent.out.providerName, 'none');

  const pair = await reviewThrough(
    { providers: [{ name: 'code-review' }, { name: 'codex' }] },
    { 'code-review': reviewer(), codex: reviewer() },
  );
  assert.match(pair.body, /`chain\[code-review,codex\]`/);
});
