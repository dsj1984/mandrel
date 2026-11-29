/**
 * Chain-shape tests for `review-provider-factory.js` — Story #2871.
 *
 * Verifies AC-1, AC-4, AC-5 of the story contract:
 *   - `codeReview.providers` array shape produces a `ChainProvider`
 *     that fans out `runReview` and `getPromptMessages`.
 *   - Inline entries merge `Finding[]` in declaration order.
 *   - `optional: true` skips a construction-throw entry; non-optional
 *     surfaces the error verbatim.
 *   - `manualPrompt: true` routes the entry to the prompt registry;
 *     suggestions never affect severity counts.
 *   - `when.label` and `when.labelAny` gate invocation against the
 *     ticket label set carried on the ReviewInput.
 *   - `scopes` filters by current invocation scope.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REVIEW_PROVIDERS } from '../../../../.agents/scripts/lib/config/review-chain-default.js';
import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-settings-schema.js';
import { CODE_REVIEW_SCHEMA } from '../../../../.agents/scripts/lib/config-settings-schema-quality.js';
import { createCodeReviewProviderForRegistry } from '../../../../.agents/scripts/lib/orchestration/review-providers/code-review.js';
import { createLlmReviewProvider } from '../../../../.agents/scripts/lib/orchestration/review-providers/llm-review.js';
import {
  buildProviderChain,
  createChainProvider,
  createReviewProvider,
  listInlineProviders,
  listPromptProviders,
  listRegisteredProviders,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';

const DELIVERY_SCHEMA_PROVIDERS_DEFAULT =
  CODE_REVIEW_SCHEMA.properties.providers.default;

function inlineRegistry(map) {
  return Object.freeze(map);
}
function promptRegistry(map) {
  return Object.freeze(map);
}

function stubInline(findings = []) {
  return { runReview: async () => findings };
}
function stubPrompt(message) {
  return { renderPrompt: async () => ({ message }) };
}

const INPUT = {
  scope: 'epic',
  ticketId: 42,
  baseRef: 'main',
  headRef: 'epic/42',
  labels: ['risk::high'],
};

/** The gate `buildProviderChain` builds for one entry's `when` / `scopes`. */
function gateOf(entry) {
  const chain = buildProviderChain([{ name: 'p', ...entry }], {
    inlineRegistry: inlineRegistry({ p: () => stubInline() }),
    promptRegistry: promptRegistry({}),
  });
  return chain.inline[0].gate;
}
const buildGate = (when) => gateOf({ when });
const isScopeApplicable = (scopes, scope) =>
  gateOf({ scopes })({ scope, labels: [] });

test('buildGate: no `when` clause → always-true', () => {
  const gate = buildGate(undefined);
  assert.equal(gate({ scope: 'epic', labels: [] }), true);
});

test('buildGate: when.label matches when label present', () => {
  const gate = buildGate({ label: 'risk::high' });
  assert.equal(gate({ scope: 'epic', labels: ['risk::high'] }), true);
  assert.equal(gate({ scope: 'epic', labels: ['risk::medium'] }), false);
  assert.equal(gate({ scope: 'epic', labels: [] }), false);
});

test('buildGate: when.labelAny matches when ANY label present', () => {
  const gate = buildGate({ labelAny: ['risk::high', 'risk::critical'] });
  assert.equal(gate({ scope: 'epic', labels: ['risk::high'] }), true);
  assert.equal(gate({ scope: 'epic', labels: ['risk::critical'] }), true);
  assert.equal(gate({ scope: 'epic', labels: ['risk::low'] }), false);
});

test('isScopeApplicable: undefined / empty fires on both scopes', () => {
  assert.equal(isScopeApplicable(undefined, 'epic'), true);
  assert.equal(isScopeApplicable([], 'story'), true);
});

test('isScopeApplicable: filters by declared list', () => {
  assert.equal(isScopeApplicable(['epic'], 'epic'), true);
  assert.equal(isScopeApplicable(['epic'], 'story'), false);
  assert.equal(isScopeApplicable(['story', 'epic'], 'story'), true);
});

/**
 * The real `llm-review` → `code-review` constructors over injected
 * probe/diff/invoke seams — no test spawns the `claude` or `codex` binary.
 */
function defaultChainRegistry({ cliPresent, order, reviewStatus = 0 }) {
  return inlineRegistry({
    native: () => ({
      runReview: async () => {
        order.push('native');
        return [];
      },
    }),
    'llm-review': () =>
      createLlmReviewProvider({
        probeClaudeFn: () => cliPresent,
        probeCodexFn: () => false,
        createCodeReviewFn: (deps) =>
          createCodeReviewProviderForRegistry({
            ...deps,
            gitSpawnFn: () => ({
              status: 0,
              stdout: 'diff --git a/x b/x\n',
              stderr: '',
            }),
            authSpawnFn: () => ({
              status: 0,
              stdout: JSON.stringify({
                loggedIn: true,
                authMethod: 'claude.ai',
              }),
              stderr: '',
            }),
            spawnFn: () => {
              order.push('code-review');
              return {
                status: reviewStatus,
                stdout: JSON.stringify({
                  subtype: 'success',
                  is_error: false,
                  structured_output: { findings: [] },
                }),
                stderr: '',
              };
            },
          }),
      }),
  });
}

const STORY_INPUT = { ...INPUT, scope: 'story', headRef: 'story-42' };

test('default chain: unset config with the claude CLI runs native then llm-review through code-review', async () => {
  const order = [];
  const provider = createReviewProvider(undefined, {
    inlineRegistry: defaultChainRegistry({ cliPresent: true, order }),
    promptRegistry: promptRegistry({}),
  });
  assert.deepEqual(
    provider.chain.inline.map((e) => e.name),
    ['native', 'llm-review'],
  );
  assert.deepEqual(await provider.runReview(STORY_INPUT), []);
  assert.deepEqual(order, ['native', 'code-review']);
  assert.deepEqual(await provider.getDegradations(), []);
});

test('default chain: a code-review run with no verdict surfaces one chain degradation, not a finding (Story #5663)', async () => {
  const order = [];
  const provider = createReviewProvider(undefined, {
    inlineRegistry: defaultChainRegistry({
      cliPresent: true,
      order,
      reviewStatus: 1,
    }),
    promptRegistry: promptRegistry({}),
  });
  assert.deepEqual(await provider.runReview(STORY_INPUT), []);
  const degradations = await provider.getDegradations();
  assert.equal(degradations.length, 1);
  assert.equal(degradations[0].tool, 'code-review');
  assert.equal(degradations[0].surface, 'model-bug-review');
});

test('default chain: with neither CLI llm-review is skipped and native runs alone', async () => {
  const order = [];
  const warnings = [];
  const provider = createReviewProvider(
    { providers: [] },
    {
      inlineRegistry: defaultChainRegistry({ cliPresent: false, order }),
      promptRegistry: promptRegistry({}),
      logger: { warn: (m) => warnings.push(m) },
    },
  );
  assert.deepEqual(
    provider.chain.inline.map((e) => e.name),
    ['native'],
  );
  await provider.runReview(STORY_INPUT);
  assert.deepEqual(order, ['native']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /llm-review unavailable/);
});

test('default chain: the factory fallback is the shared DEFAULT_REVIEW_PROVIDERS constant', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_REVIEW_PROVIDERS)), [
    { name: 'native' },
    { name: 'llm-review', scopes: ['story'], optional: true },
  ]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(DELIVERY_SCHEMA_PROVIDERS_DEFAULT)),
    JSON.parse(JSON.stringify(DEFAULT_REVIEW_PROVIDERS)),
  );
});

test('createReviewProvider: providers chain returns ChainProvider', async () => {
  const inline = inlineRegistry({
    fake: () => stubInline([{ severity: 'medium', title: 't', body: 'b' }]),
  });
  const provider = createReviewProvider(
    { providers: [{ name: 'fake' }] },
    {
      inlineRegistry: inline,
      promptRegistry: promptRegistry({}),
    },
  );
  assert.equal(typeof provider.runReview, 'function');
  assert.equal(typeof provider.getPromptMessages, 'function');
  const findings = await provider.runReview(INPUT);
  assert.equal(findings.length, 1);
});

test('chain: inline providers run in declaration order, findings merged', async () => {
  const order = [];
  const inline = inlineRegistry({
    a: () => ({
      runReview: async () => {
        order.push('a');
        return [{ severity: 'medium', title: 'A1', body: 'b' }];
      },
    }),
    b: () => ({
      runReview: async () => {
        order.push('b');
        return [{ severity: 'high', title: 'B1', body: 'b' }];
      },
    }),
  });
  const provider = createReviewProvider(
    { providers: [{ name: 'a' }, { name: 'b' }] },
    { inlineRegistry: inline, promptRegistry: promptRegistry({}) },
  );
  const findings = await provider.runReview(INPUT);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].title, 'A1');
  assert.equal(findings[1].title, 'B1');
  assert.deepEqual(
    findings.map((f) => f.provider),
    ['a', 'b'],
    'each merged finding names the entry that raised it',
  );
});

test('chain: optional construction throw → skip + warn; non-optional → throw', () => {
  const explodes = () => {
    throw new Error('plugin missing');
  };
  const warnings = [];
  // Optional path — chain proceeds, builds with one entry.
  const provider = createReviewProvider(
    {
      providers: [{ name: 'broken', optional: true }, { name: 'ok' }],
    },
    {
      inlineRegistry: inlineRegistry({
        broken: explodes,
        ok: () => stubInline([]),
      }),
      promptRegistry: promptRegistry({}),
      logger: { warn: (m) => warnings.push(m) },
    },
  );
  assert.equal(provider.chain.inline.length, 1);
  assert.equal(provider.chain.inline[0].name, 'ok');
  assert.ok(warnings.some((m) => /broken.*skipping/i.test(m)));

  // Non-optional path — bubbles up.
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{ name: 'broken' }] },
        {
          inlineRegistry: inlineRegistry({ broken: explodes }),
          promptRegistry: promptRegistry({}),
        },
      ),
    /plugin missing/,
  );
});

test('chain: manualPrompt routes to prompt registry, contributes suggestions', async () => {
  const provider = createReviewProvider(
    {
      providers: [{ name: 'a' }, { name: 'p', manualPrompt: true }],
    },
    {
      inlineRegistry: inlineRegistry({
        a: () => stubInline([{ severity: 'medium', title: 't', body: 'b' }]),
      }),
      promptRegistry: promptRegistry({ p: () => stubPrompt('🟢 try it') }),
    },
  );
  const findings = await provider.runReview(INPUT);
  const messages = await provider.getPromptMessages(INPUT);
  assert.equal(findings.length, 1);
  assert.deepEqual(messages, ['🟢 try it']);
});

test('chain: scopes filter — entry scoped to "epic" does not fire on a Story-scope input', async () => {
  const inline = inlineRegistry({
    a: () => stubInline([{ severity: 'medium', title: 'A', body: 'b' }]),
    e: () => stubInline([{ severity: 'high', title: 'E', body: 'b' }]),
  });
  const provider = createReviewProvider(
    {
      providers: [{ name: 'a' }, { name: 'e', scopes: ['epic'] }],
    },
    { inlineRegistry: inline, promptRegistry: promptRegistry({}) },
  );
  const storyFindings = await provider.runReview({
    ...INPUT,
    scope: 'story',
  });
  assert.equal(storyFindings.length, 1);
  assert.equal(storyFindings[0].title, 'A');
});

test('chain: when.label gating — present runs, absent skips', async () => {
  const provider = createReviewProvider(
    {
      providers: [{ name: 'a', when: { label: 'risk::high' } }],
    },
    {
      inlineRegistry: inlineRegistry({
        a: () => stubInline([{ severity: 'medium', title: 'A', body: 'b' }]),
      }),
      promptRegistry: promptRegistry({}),
    },
  );
  const withLabel = await provider.runReview({
    ...INPUT,
    labels: ['risk::high'],
  });
  const withoutLabel = await provider.runReview({
    ...INPUT,
    labels: ['risk::low'],
  });
  assert.equal(withLabel.length, 1);
  assert.equal(withoutLabel.length, 0);
});

test('chain: manual-prompt provider throw is caught (never blocks chain)', async () => {
  const provider = createReviewProvider(
    { providers: [{ name: 'p', manualPrompt: true }] },
    {
      inlineRegistry: inlineRegistry({}),
      promptRegistry: promptRegistry({
        p: () => ({
          renderPrompt: async () => {
            throw new Error('boom');
          },
        }),
      }),
    },
  );
  const messages = await provider.getPromptMessages(INPUT);
  assert.deepEqual(messages, []);
});

test('chain: unknown inline provider throws with supported-list remediation', () => {
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{ name: 'gemini' }] },
        {
          inlineRegistry: inlineRegistry({ native: () => stubInline([]) }),
          promptRegistry: promptRegistry({}),
        },
      ),
    /Unknown inline provider "gemini"/,
  );
});

test('chain: entry missing `name` throws', () => {
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{}] },
        {
          inlineRegistry: inlineRegistry({}),
          promptRegistry: promptRegistry({}),
        },
      ),
    /missing required `name`/,
  );
});

test('buildProviderChain: classifies inline vs prompt by `manualPrompt`', () => {
  const chain = buildProviderChain(
    [{ name: 'i' }, { name: 'p', manualPrompt: true }],
    {
      inlineRegistry: inlineRegistry({ i: () => stubInline([]) }),
      promptRegistry: promptRegistry({ p: () => stubPrompt('m') }),
    },
  );
  assert.equal(chain.inline.length, 1);
  assert.equal(chain.prompts.length, 1);
  assert.equal(chain.inline[0].name, 'i');
  assert.equal(chain.prompts[0].name, 'p');
});

test('createChainProvider: empty chain returns empty findings + empty messages', async () => {
  const provider = createChainProvider({ inline: [], prompts: [] });
  const findings = await provider.runReview(INPUT);
  const messages = await provider.getPromptMessages(INPUT);
  assert.deepEqual(findings, []);
  assert.deepEqual(messages, []);
});

test('createChainProvider: inline returning non-array throws TypeError', async () => {
  const provider = createChainProvider({
    inline: [
      {
        name: 'bad',
        provider: { runReview: async () => 'not-an-array' },
        gate: () => true,
      },
    ],
    prompts: [],
  });
  await assert.rejects(() => provider.runReview(INPUT), TypeError);
});

test('runtime .agentrc validator accepts a codeReview.providers block naming code-review', () => {
  const validate = getAgentrcValidator();
  const ok = validate({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    delivery: {
      codeReview: {
        providers: [
          { name: 'native' },
          { name: 'code-review', scopes: ['story'], optional: true },
        ],
      },
    },
  });
  assert.equal(ok, true, JSON.stringify(validate.errors));
});

test('listInlineProviders: includes native + code-review + codex + security-review', () => {
  const names = listInlineProviders();
  assert.ok(names.includes('native'));
  assert.ok(names.includes('code-review'));
  assert.ok(names.includes('codex'));
  assert.ok(names.includes('security-review'));
});

test('listPromptProviders: includes ultrareview', () => {
  const names = listPromptProviders();
  assert.ok(names.includes('ultrareview'));
});

test('listRegisteredProviders: unions inline + prompt names', () => {
  const all = listRegisteredProviders();
  assert.ok(all.includes('native'));
  assert.ok(all.includes('ultrareview'));
  assert.ok(all.includes('security-review'));
});

// Story #5982 — a skipped optional reviewer cannot read as having reviewed.

test('#5982 AC-2: with neither CLI the default chain records one verdict-missing naming llm-review', async () => {
  const provider = createReviewProvider(undefined, {
    inlineRegistry: defaultChainRegistry({ cliPresent: false, order: [] }),
    promptRegistry: promptRegistry({}),
  });
  await provider.runReview(STORY_INPUT);
  const rows = await provider.getDegradations();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'verdict-missing');
  assert.equal(rows[0].surface, 'llm-review');
  assert.match(
    rows[0].reason,
    /"llm-review" skipped: unavailable on this host/,
  );
});

test('#5982 AC-2: a skipped optional entry whose scope or label gate excludes the run records nothing', async () => {
  const provider = createReviewProvider(
    {
      providers: [
        { name: 'native' },
        { name: 'ghost', optional: true, scopes: ['story'] },
        { name: 'gone', optional: true, when: { label: 'needs::llm' } },
      ],
    },
    {
      inlineRegistry: inlineRegistry({
        native: () => stubInline([]),
        gone: () => {
          throw new Error('no CLI');
        },
      }),
      promptRegistry: promptRegistry({}),
    },
  );
  await provider.runReview(INPUT);
  assert.deepEqual(await provider.getDegradations(), []);
  await provider.runReview({ ...STORY_INPUT, labels: ['needs::llm'] });
  assert.deepEqual(
    (await provider.getDegradations()).map((d) => [d.surface, d.kind]),
    [
      ['ghost', 'verdict-missing'],
      ['gone', 'verdict-missing'],
    ],
  );
});

test('#5982 AC-9: delivery.codeReview.onNoVerdict validates as report or block only', () => {
  const validate = getAgentrcValidator();
  const config = (onNoVerdict) => ({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    delivery: { codeReview: { onNoVerdict } },
  });
  for (const value of ['report', 'block']) {
    assert.equal(
      validate(config(value)),
      true,
      JSON.stringify(validate.errors),
    );
  }
  for (const value of ['warn', true, 1]) {
    assert.equal(validate(config(value)), false, String(value));
  }
  assert.equal(CODE_REVIEW_SCHEMA.properties.onNoVerdict.default, 'report');
});
