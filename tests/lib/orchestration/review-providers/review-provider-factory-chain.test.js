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
  listRegisteredProviders,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';

const DELIVERY_SCHEMA_PROVIDERS_DEFAULT =
  CODE_REVIEW_SCHEMA.properties.providers.default;

function inlineRegistry(map) {
  return Object.freeze(map);
}

function stubInline(findings = []) {
  return { runReview: async () => findings };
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

test('default chain: unset config with the claude CLI runs llm-review alone, through code-review', async () => {
  const order = [];
  const provider = createReviewProvider(undefined, {
    inlineRegistry: defaultChainRegistry({ cliPresent: true, order }),
  });
  assert.deepEqual(
    provider.chain.inline.map((e) => e.name),
    ['llm-review'],
  );
  assert.deepEqual(await provider.runReview(STORY_INPUT), []);
  assert.deepEqual(order, ['code-review']);
  assert.deepEqual(provider.reviewedBy(), ['llm-review']);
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
  });
  assert.deepEqual(await provider.runReview(STORY_INPUT), []);
  const degradations = await provider.getDegradations();
  assert.equal(degradations.length, 1);
  assert.equal(degradations[0].tool, 'code-review');
  assert.equal(degradations[0].surface, 'model-bug-review');
  assert.deepEqual(provider.reviewedBy(), [], 'no verdict, so no reviewer');
});

test('default chain: with neither CLI llm-review is skipped and nothing reviews', async () => {
  const order = [];
  const warnings = [];
  const provider = createReviewProvider(
    { providers: [] },
    {
      inlineRegistry: defaultChainRegistry({ cliPresent: false, order }),
      logger: { warn: (m) => warnings.push(m) },
    },
  );
  assert.deepEqual(
    provider.chain.inline.map((e) => e.name),
    [],
  );
  assert.deepEqual(await provider.runReview(STORY_INPUT), []);
  assert.deepEqual(order, []);
  assert.deepEqual(provider.reviewedBy(), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /llm-review unavailable/);
});

test('default chain: the factory fallback is the shared DEFAULT_REVIEW_PROVIDERS constant', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_REVIEW_PROVIDERS)), [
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
    },
  );
  assert.equal(typeof provider.runReview, 'function');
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
    { inlineRegistry: inline },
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
  const provider = createReviewProvider(
    {
      providers: [{ name: 'broken', optional: true }, { name: 'ok' }],
    },
    {
      inlineRegistry: inlineRegistry({
        broken: explodes,
        ok: () => stubInline([]),
      }),
      logger: { warn: (m) => warnings.push(m) },
    },
  );
  assert.equal(provider.chain.inline.length, 1);
  assert.equal(provider.chain.inline[0].name, 'ok');
  assert.ok(warnings.some((m) => /broken.*skipping/i.test(m)));

  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{ name: 'broken' }] },
        {
          inlineRegistry: inlineRegistry({ broken: explodes }),
        },
      ),
    /plugin missing/,
  );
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
    { inlineRegistry: inline },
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

test('chain: unknown inline provider throws with supported-list remediation', () => {
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{ name: 'gemini' }] },
        {
          inlineRegistry: inlineRegistry({ codex: () => stubInline([]) }),
        },
      ),
    /Unknown provider "gemini".*Supported values: codex\./,
  );
});

test('chain: entry missing `name` throws', () => {
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{}] },
        {
          inlineRegistry: inlineRegistry({}),
        },
      ),
    /missing required `name`/,
  );
});

test('createChainProvider: an empty chain returns no findings and names no reviewer', async () => {
  const provider = createChainProvider({ inline: [] });
  const findings = await provider.runReview(INPUT);
  assert.deepEqual(findings, []);
  assert.deepEqual(provider.reviewedBy(), []);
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
        providers: [{ name: 'code-review', scopes: ['story'], optional: true }],
      },
    },
  });
  assert.equal(ok, true, JSON.stringify(validate.errors));
});

test('listRegisteredProviders: the three model reviewers and nothing else', () => {
  assert.deepEqual(listRegisteredProviders(), [
    'code-review',
    'codex',
    'llm-review',
  ]);
});

test('chain: a reviewer gated off, or left without a verdict, is not named as having reviewed', async () => {
  const noVerdict = {
    runReview: async () => [],
    getDegradations: () => [
      { surface: 's', kind: 'verdict-missing', reason: 'logged out' },
    ],
  };
  const partial = {
    runReview: async () => [],
    getDegradations: () => [
      { surface: 's', kind: 'coverage-partial', reason: 'one file' },
    ],
  };
  const provider = createReviewProvider(
    {
      providers: [
        { name: 'off', when: { label: 'absent' } },
        { name: 'silent' },
        { name: 'partial' },
        { name: 'broken' },
      ],
    },
    {
      inlineRegistry: inlineRegistry({
        off: () => stubInline([]),
        silent: () => noVerdict,
        partial: () => partial,
        broken: () => ({
          runReview: async () => [],
          getDegradations: () => {
            throw new Error('boom');
          },
        }),
      }),
    },
  );
  await provider.runReview(STORY_INPUT);
  assert.deepEqual(provider.reviewedBy(), ['partial', 'broken']);
  assert.deepEqual(
    provider.getDegradations().map((d) => d.reason),
    ['logged out', 'one file'],
  );
  await provider.runReview({ ...STORY_INPUT, labels: ['absent'] });
  assert.deepEqual(provider.reviewedBy(), ['off', 'partial', 'broken']);
  assert.equal(provider.getDegradations().length, 2, 'one run, not two');
});

test('#5982 AC-2: with neither CLI the default chain records one verdict-missing naming llm-review', async () => {
  const provider = createReviewProvider(undefined, {
    inlineRegistry: defaultChainRegistry({ cliPresent: false, order: [] }),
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
        { name: 'here' },
        { name: 'ghost', optional: true, scopes: ['story'] },
        { name: 'gone', optional: true, when: { label: 'needs::llm' } },
      ],
    },
    {
      inlineRegistry: inlineRegistry({
        here: () => stubInline([]),
        gone: () => {
          throw new Error('no CLI');
        },
      }),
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
  assert.deepEqual(provider.reviewedBy(), ['here']);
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

test('a pinned reviewer honours optional, scopes and when, and is named only when it ran', async () => {
  const PINNED = {
    scopes: ['story'],
    optional: true,
    when: { labelAny: ['risk::high', 'needs::llm'] },
  };
  for (const name of ['code-review', 'codex']) {
    const build = (ctor) =>
      createReviewProvider(
        { providers: [{ name, ...PINNED }] },
        { inlineRegistry: inlineRegistry({ [name]: ctor }) },
      );
    const present = build(() =>
      stubInline([{ severity: 'high', title: 't', body: 'b' }]),
    );
    const labelled = { ...STORY_INPUT, labels: ['needs::llm'] };
    const [found] = await present.runReview(labelled);
    assert.equal(found.provider, name);
    assert.deepEqual(present.reviewedBy(), [name]);

    for (const input of [
      { ...STORY_INPUT, labels: [] },
      { ...labelled, scope: 'epic' },
    ]) {
      assert.deepEqual(await present.runReview(input), []);
      assert.deepEqual(present.reviewedBy(), []);
      assert.deepEqual(present.getDegradations(), []);
    }

    const absent = build(() => {
      throw new Error('no CLI');
    });
    await absent.runReview(labelled);
    assert.deepEqual(absent.reviewedBy(), []);
    assert.equal(absent.getDegradations()[0].kind, 'verdict-missing');
  }
});
