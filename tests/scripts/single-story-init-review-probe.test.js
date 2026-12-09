/**
 * Init's review-readiness probe under `delivery.codeReview.onNoVerdict`.
 * The chain is built over stub registries and the lease is a sentinel, so no
 * test spawns `claude` or touches git.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { setLevel } from '../../.agents/scripts/lib/Logger.js';
import { buildConfiguredChain } from '../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';
import { probeReviewReadiness } from '../../.agents/scripts/lib/orchestration/review-providers/review-readiness.js';
import { runSingleStoryInit } from '../../.agents/scripts/single-story-init.js';

const LEASE_REACHED = 'lease reached';

const missingCli = () => {
  throw new Error('`claude` CLI not on PATH');
};

const loggedIn = (preflights) => () => ({
  async runReview() {
    return [];
  },
  async preflight() {
    preflights.push('preflight');
    return { ok: true, detail: 'authMethod: claude.ai' };
  },
});

const withAuth = (auth) => () => ({
  async runReview() {
    return [];
  },
  async preflight() {
    return auth;
  },
});

/**
 * One init run whose lease throws a sentinel; `mutations` records every
 * write that would follow the probe.
 */
function harness({ codeReview, registry, labels = ['type::story'] }) {
  const mutations = [];
  const built = [];
  const probe = (cfg, opts) =>
    probeReviewReadiness(cfg, {
      ...opts,
      buildChain: (c) => {
        built.push(c);
        return buildConfiguredChain(c, {
          inlineRegistry: registry ?? {},
          promptRegistry: {},
        });
      },
    });
  const args = {
    storyId: 6227,
    reviewerInput: {
      probes: { probeClaudeFn: () => false, probeCodexFn: () => false },
    },
    injectedConfig: {
      project: { baseBranch: 'main' },
      github: { operatorHandle: '@op' },
      delivery: codeReview === undefined ? {} : { codeReview },
    },
    injectedProvider: {
      async getTicket() {
        return { labels, title: 'S', body: '## Goal\nx', state: 'open' };
      },
      async updateTicket(...a) {
        mutations.push(['updateTicket', a]);
      },
    },
    injectedVerifyRemote: () => ({ remoteVerified: true, detail: 'ok' }),
    injectedAcquireLease: async () => {
      mutations.push(['lease']);
      throw new Error(LEASE_REACHED);
    },
    injectedMaterialize: async () => mutations.push(['materialize']),
    injectedSeedBranch: () => mutations.push(['seed']),
    injectedProvisionWorktree: async () => mutations.push(['worktree']),
    injectedReviewProbe: probe,
  };
  return { args, mutations, built };
}

describe('single-story-init — review probe under onNoVerdict: block', () => {
  let errors;

  beforeEach(() => {
    setLevel('info');
    errors = mock.method(console, 'error', () => {});
  });

  afterEach(() => {
    errors.mock.restore();
    setLevel(null);
  });

  const lines = () => errors.mock.calls.map((c) => String(c.arguments[0]));
  const reviewLines = () => lines().filter((l) => l.includes('[REVIEW]'));

  it('stops before the lease when an applicable provider was skipped as unavailable', async () => {
    const { args, mutations } = harness({
      codeReview: {
        onNoVerdict: 'block',
        providers: [{ name: 'code-review', optional: true }],
      },
      registry: { 'code-review': missingCli },
    });

    await assert.rejects(runSingleStoryInit(args), (err) => {
      assert.match(err.message, /Story #6227/);
      assert.match(err.message, /"code-review"/);
      assert.match(err.message, /unavailable on this host/);
      assert.match(err.message, /install the `claude` or `codex` CLI/);
      assert.match(err.message, /delivery\.codeReview\.onNoVerdict: block/);
      return true;
    });
    assert.deepEqual(mutations, []);
  });

  it('stops the same way when the auth preflight reports logged out', async () => {
    const { args, mutations } = harness({
      codeReview: { onNoVerdict: 'block', providers: [{ name: 'llm' }] },
      registry: {
        llm: withAuth({ ok: false, reason: 'claude CLI is not logged in' }),
      },
    });

    await assert.rejects(
      runSingleStoryInit(args),
      /"llm".*not logged in.*run `claude auth login`.*onNoVerdict: block/s,
    );
    assert.deepEqual(mutations, []);
  });

  it('stops a --dry-run the same way', async () => {
    const { args, mutations } = harness({
      codeReview: {
        onNoVerdict: 'block',
        providers: [{ name: 'code-review', optional: true }],
      },
      registry: { 'code-review': missingCli },
    });

    await assert.rejects(
      runSingleStoryInit({ ...args, dryRun: true }),
      /"code-review".*onNoVerdict: block/s,
    );
    assert.deepEqual(mutations, []);
  });

  it('warns once and continues to the lease when the probe cannot run', async () => {
    const { args, mutations } = harness({
      codeReview: { onNoVerdict: 'block', providers: [{ name: 'llm' }] },
      registry: {
        llm: withAuth({ ok: false, reason: 'timed out', retryable: true }),
      },
    });

    await assert.rejects(runSingleStoryInit(args), new RegExp(LEASE_REACHED));
    assert.deepEqual(mutations, [['lease']]);
    assert.equal(reviewLines().length, 1);
    assert.match(reviewLines()[0], /⚠️ .*"llm".*could not be checked/);
  });

  it('continues past a provider gated off for the Story, naming the reviewer', async () => {
    const preflights = [];
    const { args, mutations } = harness({
      codeReview: {
        onNoVerdict: 'block',
        providers: [
          { name: 'reviewer' },
          {
            name: 'security-review',
            optional: true,
            when: { label: 'risk::high' },
          },
        ],
      },
      registry: {
        reviewer: loggedIn(preflights),
        'security-review': missingCli,
      },
    });

    await assert.rejects(runSingleStoryInit(args), new RegExp(LEASE_REACHED));
    assert.deepEqual(mutations, [['lease']]);
    assert.deepEqual(preflights, ['preflight']);
    assert.equal(reviewLines().length, 1);
    assert.match(reviewLines()[0], /reviewer will review/);
  });

  for (const [label, codeReview] of [
    ['report', { onNoVerdict: 'report', providers: [{ name: 'x' }] }],
    ['unset', undefined],
  ]) {
    it(`builds no chain and probes nothing under ${label}`, async () => {
      const { args, mutations, built } = harness({
        codeReview,
        registry: { x: missingCli },
      });

      await assert.rejects(runSingleStoryInit(args), new RegExp(LEASE_REACHED));
      assert.deepEqual(built, []);
      assert.deepEqual(mutations, [['lease']]);
      assert.deepEqual(reviewLines(), []);
    });
  }
});
