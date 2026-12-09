/**
 * The init-time review-readiness probe. Every CLI sits behind an injected
 * registry, probe or spawn seam, so no test reaches a `claude` on PATH.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createCodeReviewProviderForRegistry } from '../../../../.agents/scripts/lib/orchestration/review-providers/code-review.js';
import { resolveNoVerdictHalt } from '../../../../.agents/scripts/lib/orchestration/review-providers/degraded-gates.js';
import { createLlmReviewProvider } from '../../../../.agents/scripts/lib/orchestration/review-providers/llm-review.js';
import { createLlmReviewProviderForStory } from '../../../../.agents/scripts/lib/orchestration/review-providers/llm-review-selection.js';
import {
  buildConfiguredChain,
  createReviewProvider,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';
import { probeReviewReadiness } from '../../../../.agents/scripts/lib/orchestration/review-providers/review-readiness.js';

const BLOCK = 'block';

const missingCli = () => {
  throw new Error('`claude` CLI not on PATH');
};

/** A provider whose preflight answers `auth`; it never reviews. */
const withPreflight = (auth, calls = []) => ({
  async runReview() {
    return [];
  },
  async preflight() {
    calls.push('preflight');
    return typeof auth === 'function' ? auth() : auth;
  },
});

/** The factory's own chain build, over a stub inline registry. */
const chainOver = (inlineRegistry) => (codeReview) =>
  buildConfiguredChain(codeReview, { inlineRegistry, promptRegistry: {} });

/** A code-review provider whose `claude auth status` returns `result`. */
const codeReviewAnswering = (result) => () =>
  createCodeReviewProviderForRegistry({
    probeFn: () => true,
    authSpawnFn: async () => result,
    platform: 'linux',
  });

describe('probeReviewReadiness — off unless onNoVerdict is block', () => {
  for (const codeReview of [undefined, null, {}, { onNoVerdict: 'report' }]) {
    it(`builds no chain for ${JSON.stringify(codeReview)}`, async () => {
      let built = 0;
      const result = await probeReviewReadiness(codeReview, {
        buildChain: () => {
          built += 1;
          return { inline: [], prompts: [], skipped: [] };
        },
      });
      assert.deepEqual(result, { outcome: 'off' });
      assert.equal(built, 0);
    });
  }
});

describe('probeReviewReadiness — availability', () => {
  it('is not ready when an applicable optional entry was skipped, with the handoff fix', async () => {
    const codeReview = {
      onNoVerdict: BLOCK,
      providers: [{ name: 'code-review', optional: true }],
    };
    const result = await probeReviewReadiness(codeReview, {
      buildChain: chainOver({ 'code-review': missingCli }),
    });

    assert.equal(result.outcome, 'not-ready');
    assert.match(result.message, /"code-review"/);
    assert.match(result.message, /unavailable on this host/);
    assert.match(result.message, /delivery\.codeReview\.onNoVerdict: block/);

    // The handoff's halt over the same skipped row names the same fix.
    const review = createReviewProvider(codeReview, {
      inlineRegistry: { 'code-review': missingCli },
      promptRegistry: {},
    });
    await review.runReview({ scope: 'story', labels: [] });
    const halt = resolveNoVerdictHalt({
      degradations: await review.getDegradations(),
      onNoVerdict: BLOCK,
      storyId: 1,
    });
    const handoffFix = halt.blockerReason.match(/ — ([^.;]+)\./)[1];
    assert.equal(handoffFix, 'install the `claude` or `codex` CLI');
    assert.ok(result.message.includes(handoffFix));
  });

  it('ignores a skipped entry gated off for the Story labels', async () => {
    const result = await probeReviewReadiness(
      {
        onNoVerdict: BLOCK,
        providers: [
          { name: 'native' },
          {
            name: 'security-review',
            optional: true,
            when: { label: 'risk::high' },
          },
        ],
      },
      {
        labels: ['type::story'],
        buildChain: chainOver({
          native: () => ({ runReview: async () => [] }),
          'security-review': missingCli,
        }),
      },
    );
    assert.equal(result.outcome, 'ready');
    assert.match(result.message, /native will review/);
  });

  it('ignores a skipped entry scoped away from story', async () => {
    const result = await probeReviewReadiness(
      {
        onNoVerdict: BLOCK,
        providers: [{ name: 'code-review', optional: true, scopes: ['epic'] }],
      },
      { buildChain: chainOver({ 'code-review': missingCli }) },
    );
    assert.equal(result.outcome, 'ready');
    assert.match(result.message, /no inline review provider applies/);
  });

  it('lets a non-optional construction failure throw the factory message', async () => {
    await assert.rejects(
      probeReviewReadiness(
        { onNoVerdict: BLOCK, providers: [{ name: 'code-review' }] },
        { buildChain: chainOver({ 'code-review': missingCli }) },
      ),
      /`claude` CLI not on PATH/,
    );
  });
});

describe('probeReviewReadiness — login preflight', () => {
  const run = (inlineRegistry, labels = []) =>
    probeReviewReadiness(
      { onNoVerdict: BLOCK, providers: [{ name: 'code-review' }] },
      { labels, buildChain: chainOver(inlineRegistry) },
    );

  it('is not ready when the code-review auth status says logged out', async () => {
    const result = await run({
      'code-review': codeReviewAnswering({
        status: 0,
        stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }),
        stderr: '',
      }),
    });
    assert.equal(result.outcome, 'not-ready');
    assert.match(result.message, /claude CLI is not logged in/);
    assert.match(result.message, /run `claude auth login`/);
  });

  it('is ready, naming the provider, when auth status says logged in', async () => {
    const result = await run({
      'code-review': codeReviewAnswering({
        status: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
        stderr: '',
      }),
    });
    assert.equal(result.outcome, 'ready');
    assert.match(result.message, /code-review will review/);
  });

  for (const [label, answer] of [
    ['a timeout', { status: null, stdout: '', stderr: 'timed out' }],
    ['a spawn error', { status: null, stdout: '', stderr: 'spawn ENOENT' }],
    ['unparseable output', { status: 0, stdout: 'garbage', stderr: '' }],
  ]) {
    it(`is indeterminate on ${label}`, async () => {
      const result = await run({ 'code-review': codeReviewAnswering(answer) });
      assert.equal(result.outcome, 'indeterminate');
      assert.match(result.message, /⚠️ .*"code-review".*could not be checked/);
    });
  }

  it('is indeterminate when a preflight throws', async () => {
    const result = await run({
      'code-review': () =>
        withPreflight(() => {
          throw new Error('boom');
        }),
    });
    assert.equal(result.outcome, 'indeterminate');
    assert.match(result.message, /boom/);
  });

  it('lets a later logged-out entry win over an earlier indeterminate one', async () => {
    const result = await probeReviewReadiness(
      {
        onNoVerdict: BLOCK,
        providers: [{ name: 'first' }, { name: 'second' }],
      },
      {
        buildChain: chainOver({
          first: () =>
            withPreflight({ ok: false, reason: 'x', retryable: true }),
          second: () =>
            withPreflight({ ok: false, reason: 'claude CLI is not logged in' }),
        }),
      },
    );
    assert.equal(result.outcome, 'not-ready');
    assert.match(result.message, /"second"/);
  });

  it('skips the preflight of an entry gated off for the Story', async () => {
    const calls = [];
    const result = await probeReviewReadiness(
      {
        onNoVerdict: BLOCK,
        providers: [{ name: 'code-review', when: { label: 'risk::high' } }],
      },
      {
        buildChain: chainOver({
          'code-review': () =>
            withPreflight({ ok: false, reason: 'not logged in' }, calls),
        }),
      },
    );
    assert.equal(result.outcome, 'ready');
    assert.deepEqual(calls, []);
  });

  it('reads the llm-review delegate preflight and names the delegate', async () => {
    const calls = [];
    const result = await probeReviewReadiness(
      { onNoVerdict: BLOCK, providers: [{ name: 'llm-review' }] },
      {
        buildChain: chainOver({
          'llm-review': () =>
            createLlmReviewProvider({
              probeClaudeFn: () => true,
              createCodeReviewFn: () =>
                withPreflight({ ok: true, detail: 'authMethod: x' }, calls),
            }),
        }),
      },
    );
    assert.equal(result.outcome, 'ready');
    assert.deepEqual(calls, ['preflight']);
    assert.match(result.message, /llm-review \(code-review\) will review/);
  });

  it('declares no preflight for a delegate without one', () => {
    const provider = createLlmReviewProvider({
      probeClaudeFn: () => false,
      probeCodexFn: () => true,
      createCodexFn: () => ({ runReview: async () => [] }),
    });
    assert.equal(provider.delegate, 'codex');
    assert.equal('preflight' in provider, false);
  });
});

describe('probeReviewReadiness — the Story’s recorded llm-review selection', () => {
  /** The real llm-review constructor over stubbed probes and delegates. */
  const llmChain =
    ({ claude, codex, probed }) =>
    (codeReview, opts) =>
      buildConfiguredChain(codeReview, {
        ...opts,
        promptRegistry: {},
        inlineRegistry: {
          native: () => ({ runReview: async () => [] }),
          'llm-review': (o) =>
            createLlmReviewProviderForStory({
              ...o,
              env: { CLAUDECODE: '1' },
              probeClaudeFn: () => probed.push('claude') > 0 && claude,
              probeCodexFn: () => probed.push('codex') > 0 && codex,
              createCodeReviewFn: () => withPreflight({ ok: true }),
              createCodexFn: () => withPreflight({ ok: true }),
            }),
        },
      });
  const codexSelection = {
    host: 'codex',
    hostSource: 'MANDREL_HOST',
    delegate: 'codex',
  };

  it('checks the recorded delegate even when the environment says the other host', async () => {
    const probed = [];
    const result = await probeReviewReadiness(
      { onNoVerdict: BLOCK },
      {
        llmReview: { storyId: 90, selection: codexSelection },
        buildChain: llmChain({ claude: true, codex: true, probed }),
      },
    );
    assert.equal(result.outcome, 'ready');
    assert.match(result.message, /llm-review \(codex\)/);
    assert.deepEqual(probed, ['codex']);
  });

  it('is not-ready when the recorded CLI is missing, naming it and the record', async () => {
    const probed = [];
    const result = await probeReviewReadiness(
      { onNoVerdict: BLOCK },
      {
        llmReview: { storyId: 91, selection: codexSelection },
        buildChain: llmChain({ claude: true, codex: false, probed }),
      },
    );
    assert.equal(result.outcome, 'not-ready');
    assert.match(result.message, /recorded reviewer `codex`/);
    assert.match(
      result.message,
      /story-review-selection-91\.json to re-select/,
    );
    assert.match(result.message, /fix the recorded reviewer’s CLI/);
    assert.deepEqual(probed, ['codex']);
  });
});
