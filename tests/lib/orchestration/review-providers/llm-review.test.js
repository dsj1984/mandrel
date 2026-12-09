/**
 * `llm-review` — the default chain's first-available LLM review. Every CLI is
 * behind an injected probe or spawn seam; no test spawns
 * `claude` or `codex`, so the assertions hold on every platform.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { probeOrderFor } from '../../../../.agents/scripts/lib/config/review-provider-clis.js';
import { storyReviewSelectionPath } from '../../../../.agents/scripts/lib/config/temp-paths.js';
import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-settings-schema.js';
import { CODE_REVIEW_SCHEMA } from '../../../../.agents/scripts/lib/config-settings-schema-quality.js';
import { createCodeReviewProviderForRegistry } from '../../../../.agents/scripts/lib/orchestration/review-providers/code-review.js';
import { createCodexProvider } from '../../../../.agents/scripts/lib/orchestration/review-providers/codex.js';
import { invokeCodexExec } from '../../../../.agents/scripts/lib/orchestration/review-providers/codex-cli.js';
import {
  buildLlmReviewUnavailableError,
  createLlmReviewProvider,
  resolveLlmReviewDelegate,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/llm-review.js';
import { createLlmReviewProviderForStory } from '../../../../.agents/scripts/lib/orchestration/review-providers/llm-review-selection.js';
import { renderExhaustiveDirective } from '../../../../.agents/scripts/lib/orchestration/review-providers/review-depth.js';
import { createReviewProvider } from '../../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';
import { createSecurityReviewProvider } from '../../../../.agents/scripts/lib/orchestration/review-providers/security-review.js';
import { buildUltrareviewMessage } from '../../../../.agents/scripts/lib/orchestration/review-providers/ultrareview.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const STORY_INPUT = Object.freeze({
  scope: 'story',
  ticketId: 42,
  baseRef: 'main',
  headRef: 'story-42',
  labels: [],
});

/**
 * The real delegates over spawn seams; `calls` records which CLI reviewed.
 *
 * @param {{ claude: boolean, codex: boolean, calls: string[], logs?: string[] }} host
 */
function llmReviewOn({ claude, codex, calls, logs = [] }) {
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  return createLlmReviewProvider({
    env: {},
    probeClaudeFn: () => claude,
    probeCodexFn: () => codex,
    logger,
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
          stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
          stderr: '',
        }),
        spawnFn: () => {
          calls.push('claude --print');
          return {
            status: 0,
            stdout: JSON.stringify({
              subtype: 'success',
              is_error: false,
              structured_output: { findings: [] },
            }),
            stderr: '',
          };
        },
      }),
    createCodexFn: (deps) =>
      createCodexProvider({
        ...deps,
        invokeFn: () => {
          calls.push('codex exec');
          return { status: 0, stdout: '[]', stderr: '' };
        },
      }),
  });
}

/** The default chain (no `codeReview.providers`) on a host with these CLIs. */
function defaultChainOn(host, warnings = []) {
  return createReviewProvider(undefined, {
    inlineRegistry: Object.freeze({
      native: () => ({ runReview: async () => [] }),
      'llm-review': () => llmReviewOn(host),
    }),
    promptRegistry: Object.freeze({}),
    logger: { info: () => {}, warn: (m) => warnings.push(m) },
  });
}

test('AC-1: only codex on PATH → the default chain reviews through codex exec', async () => {
  const calls = [];
  await defaultChainOn({ claude: false, codex: true, calls }).runReview(
    STORY_INPUT,
  );
  assert.deepEqual(calls, ['codex exec']);
});

test('AC-1: only claude on PATH → the default chain reviews through claude --print', async () => {
  const calls = [];
  await defaultChainOn({ claude: true, codex: false, calls }).runReview(
    STORY_INPUT,
  );
  assert.deepEqual(calls, ['claude --print']);
});

test('AC-1: both CLIs → exactly one LLM review runs, claude first', async () => {
  const calls = [];
  await defaultChainOn({ claude: true, codex: true, calls }).runReview(
    STORY_INPUT,
  );
  assert.deepEqual(calls, ['claude --print']);
});

test('the review log line names the delegate that reviewed', async () => {
  const logs = [];
  const provider = llmReviewOn({ claude: false, codex: true, calls: [], logs });
  assert.equal(provider.delegate, 'codex');
  await provider.runReview(STORY_INPUT);
  assert.ok(logs.some((m) => /\[llm-review\] Reviewing through codex/.test(m)));
});

test('resolveLlmReviewDelegate prefers claude and stops probing at the first hit', () => {
  const probed = [];
  const chosen = resolveLlmReviewDelegate({
    probeClaudeFn: () => probed.push('claude') > 0,
    probeCodexFn: () => probed.push('codex') > 0,
  });
  assert.equal(chosen.name, 'code-review');
  assert.deepEqual(probed, ['claude']);
  assert.equal(
    resolveLlmReviewDelegate({
      probeClaudeFn: () => false,
      probeCodexFn: () => false,
    }),
    null,
  );
});

test('resolveLlmReviewDelegate probes in the shared provider-to-CLI order (Story #5756)', () => {
  const probed = [];
  resolveLlmReviewDelegate({
    probeClaudeFn: () => probed.push('claude') < 0,
    probeCodexFn: () => probed.push('codex') < 0,
  });
  assert.deepEqual(probed, probeOrderFor('llm-review'));
  assert.deepEqual(probed, ['claude', 'codex']);
  assert.ok(Object.isFrozen(probeOrderFor('llm-review')));
});

test('AC-2: neither CLI → native closes alone with one warning naming both remedies', async () => {
  const warnings = [];
  const calls = [];
  const provider = defaultChainOn(
    { claude: false, codex: false, calls },
    warnings,
  );
  assert.deepEqual(
    provider.chain.inline.map((e) => e.name),
    ['native'],
  );
  await provider.runReview(STORY_INPUT);
  assert.deepEqual(calls, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /llm-review unavailable/);
  assert.match(warnings[0], /Claude Code CLI/);
  assert.match(warnings[0], /@openai\/codex/);
});

test('AC-2: a non-optional llm-review entry with neither CLI hard-fails at construction', () => {
  assert.throws(
    () =>
      createReviewProvider(
        { providers: [{ name: 'llm-review' }] },
        {
          inlineRegistry: Object.freeze({
            'llm-review': () =>
              createLlmReviewProvider({
                env: {},
                probeClaudeFn: () => false,
                probeCodexFn: () => false,
              }),
          }),
        },
      ),
    (err) => err.message === buildLlmReviewUnavailableError().message,
  );
});

test('getDegradations passes the delegate degradations through', () => {
  const provider = createLlmReviewProvider({
    env: {},
    probeClaudeFn: () => true,
    createCodeReviewFn: () => ({
      runReview: async () => [],
      getDegradations: () => [{ tool: 'code-review', reason: 'x' }],
    }),
  });
  assert.deepEqual(provider.getDegradations(), [
    { tool: 'code-review', reason: 'x' },
  ]);
  const bare = createLlmReviewProvider({
    env: {},
    probeClaudeFn: () => false,
    probeCodexFn: () => true,
    createCodexFn: () => ({ runReview: async () => [] }),
  });
  assert.deepEqual(bare.getDegradations(), []);
});

test('schema: llm-review is an accepted codeReview.providers name', () => {
  const names = CODE_REVIEW_SCHEMA.properties.providers.items.properties.name;
  assert.ok(names.enum.includes('llm-review'));
  const validate = getAgentrcValidator();
  const ok = validate({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    delivery: {
      codeReview: {
        providers: [
          { name: 'native' },
          { name: 'llm-review', scopes: ['story'], optional: true },
        ],
      },
    },
  });
  assert.equal(ok, true, JSON.stringify(validate.errors));
});

/** The prompt each LLM-backed provider renders for `input`, by provider. */
async function renderedPrompts(t, input) {
  const prompts = {};
  await createCodeReviewProviderForRegistry({
    probeFn: () => true,
    gitSpawnFn: () => ({ status: 0, stdout: 'diff --git a/x b/x\n' }),
    authSpawnFn: () => ({
      status: 0,
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    }),
    spawnFn: (_file, _args, options) => {
      prompts['code-review'] = options.input;
      return {
        status: 0,
        stdout: JSON.stringify({ structured_output: { findings: [] } }),
      };
    },
  }).runReview(input);
  const tempRoot = makeTempDir('exhaustive-codex-');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  await createCodexProvider({
    probeFn: () => true,
    invokeFn: (args) =>
      invokeCodexExec(args, {
        tempRoot,
        cwd: tempRoot,
        run: async (_file, argv, options) => {
          prompts['codex-cli'] = options.input;
          fs.writeFileSync(argv[argv.indexOf('-o') + 1], '{"findings":[]}');
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
  }).runReview(input);
  await createSecurityReviewProvider({
    probeFn: () => true,
    spawnFn: (_file, argv) => {
      prompts['security-review'] = argv[1];
      return { status: 0, stdout: '[]', stderr: '' };
    },
  }).runReview(input);
  prompts.ultrareview = buildUltrareviewMessage(input);
  return prompts;
}

test('AC-2: every LLM-backed provider renders the exhaustive directive on a first pass only', async (t) => {
  const EXHAUSTIVE_DIRECTIVE = renderExhaustiveDirective(true);
  const first = await renderedPrompts(t, {
    ...STORY_INPUT,
    depth: 'deep',
    exhaustive: true,
  });
  const later = await renderedPrompts(t, { ...STORY_INPUT, depth: 'deep' });
  const providers = [
    'code-review',
    'codex-cli',
    'security-review',
    'ultrareview',
  ];
  assert.deepEqual(Object.keys(first).sort(), providers);
  for (const name of providers) {
    assert.ok(first[name].includes(EXHAUSTIVE_DIRECTIVE), name);
    assert.ok(!later[name].includes(EXHAUSTIVE_DIRECTIVE), name);
  }
});

/** Both CLIs on PATH; `probed` records each probe in order. */
function bothOnPath(probed = []) {
  return {
    probeClaudeFn: () => probed.push('claude') > 0,
    probeCodexFn: () => probed.push('codex') > 0,
  };
}

/** Delegates that record which CLI reviewed and never spawn. */
const stubDelegates = (calls = []) => ({
  createCodeReviewFn: () => ({
    runReview: async () => calls.push('claude --print') && [],
    getDegradations: () => [],
  }),
  createCodexFn: () => ({
    runReview: async () => calls.push('codex exec') && [],
    getDegradations: () => [],
  }),
});

function storyConfig(t) {
  const tempRoot = makeTempDir('llm-review-selection-');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  return { project: { paths: { tempRoot } } };
}

const readRecord = (storyId, config) => {
  try {
    return JSON.parse(
      fs.readFileSync(storyReviewSelectionPath(storyId, config), 'utf8'),
    );
  } catch {
    return null;
  }
};

function seedRecord(storyId, config, selection) {
  const target = storyReviewSelectionPath(storyId, config);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ storyId, ...selection }));
}

/** A Story's first review: selects from `env`, records, returns the record. */
function firstReview(t, env, probes, logger) {
  const config = storyConfig(t);
  const provider = createLlmReviewProviderForStory({
    storyId: 70,
    config,
    env,
    logger,
    ...probes,
    ...stubDelegates(),
  });
  return { provider, record: readRecord(70, config) };
}

test('host-first: with both CLIs, each host reviews through its own CLI', (t) => {
  for (const [env, delegate, probedFirst] of [
    [{ MANDREL_HOST: 'codex' }, 'codex', 'codex'],
    [{ CLAUDECODE: '1' }, 'code-review', 'claude'],
    [{ CLAUDECODE: '1', MANDREL_HOST: 'codex' }, 'codex', 'codex'],
  ]) {
    const probed = [];
    const { provider, record } = firstReview(t, env, bothOnPath(probed));
    assert.equal(provider.delegate, delegate, JSON.stringify(env));
    assert.equal(record.delegate, delegate);
    assert.equal(probed[0], probedFirst);
    assert.ok(!probed.includes(probedFirst === 'claude' ? 'codex' : 'claude'));
  }
});

test('no host signal keeps the claude-then-codex order', (t) => {
  const probed = [];
  const { record } = firstReview(t, {}, bothOnPath(probed));
  assert.deepEqual(
    {
      host: record.host,
      hostSource: record.hostSource,
      delegate: record.delegate,
    },
    { host: null, hostSource: null, delegate: 'code-review' },
  );
  assert.equal(probed[0], 'claude');
});

test("the host's CLI missing falls back to the other with exactly one warning", (t) => {
  const warnings = [];
  const { provider, record } = firstReview(
    t,
    { MANDREL_HOST: 'codex' },
    { probeClaudeFn: () => true, probeCodexFn: () => false },
    { warn: (m) => warnings.push(m) },
  );
  assert.equal(provider.delegate, 'code-review');
  assert.equal(record.host, 'codex');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /`codex` CLI is not on PATH/);
  assert.match(warnings[0], /host codex/);
});

test('a Story with no record resolves at first review and records it; a later round reuses it', async (t) => {
  const config = storyConfig(t);
  const calls = [];
  const first = createLlmReviewProviderForStory({
    storyId: 77,
    config,
    env: { MANDREL_HOST: 'codex' },
    ...bothOnPath(),
    ...stubDelegates(calls),
  });
  assert.equal(first.delegate, 'codex');
  assert.deepEqual(readRecord(77, config), {
    storyId: 77,
    host: 'codex',
    hostSource: 'MANDREL_HOST',
    delegate: 'codex',
  });

  const later = createLlmReviewProviderForStory({
    storyId: 77,
    config,
    env: { CLAUDECODE: '1' },
    ...bothOnPath(),
    ...stubDelegates(calls),
  });
  await later.runReview(STORY_INPUT);
  assert.equal(later.delegate, 'codex');
  assert.deepEqual(calls, ['codex exec']);
});

test('a recorded delegate whose CLI is missing is reported, never swapped for the other', (t) => {
  const config = storyConfig(t);
  seedRecord(78, config, {
    host: 'codex',
    hostSource: 'MANDREL_HOST',
    delegate: 'codex',
  });
  const probed = [];
  assert.throws(
    () =>
      createLlmReviewProviderForStory({
        storyId: 78,
        config,
        env: { CLAUDECODE: '1' },
        probeClaudeFn: () => probed.push('claude') > 0,
        probeCodexFn: () => probed.push('codex') < 0,
      }),
    (err) => {
      assert.match(err.message, /recorded reviewer `codex`/);
      assert.match(err.message, /selected for host codex/);
      assert.match(err.message, /story-review-selection-78\.json/);
      assert.match(err.skipReason, /recorded reviewer `codex`.*re-select/);
      return true;
    },
  );
  assert.deepEqual(probed, ['codex']);
});

test('a recorded delegate names the way out on a non-retryable preflight failure and a missing verdict', async () => {
  const provider = createLlmReviewProviderForStory({
    storyId: 79,
    selection: {
      host: 'claude',
      hostSource: 'CLAUDECODE',
      delegate: 'code-review',
    },
    probeClaudeFn: () => true,
    probeCodexFn: () => assert.fail('the other CLI is never probed'),
    createCodeReviewFn: () => ({
      runReview: async () => [],
      preflight: async () => ({
        ok: false,
        reason: 'claude CLI is not logged in',
      }),
      getDegradations: () => [
        { kind: 'verdict-missing', reason: 'claude CLI is not logged in' },
        { kind: 'context-reduced', reason: 'trimmed' },
      ],
    }),
  });
  const auth = await provider.preflight();
  assert.match(
    auth.reason,
    /^claude CLI is not logged in \(recorded reviewer `claude`/,
  );
  assert.match(
    auth.reason,
    /delete temp[\\/]orchestration[\\/]story-review-selection-79\.json to re-select/,
  );
  const [missing, reduced] = provider.getDegradations();
  assert.match(missing.reason, /recorded reviewer `claude`/);
  assert.equal(reduced.reason, 'trimmed');
});

test('a malformed selection record reads as absent and is re-selected', (t) => {
  const config = storyConfig(t);
  seedRecord(80, config, {
    host: 'cursor',
    hostSource: 'x',
    delegate: 'codex',
  });
  const provider = createLlmReviewProviderForStory({
    storyId: 80,
    config,
    env: {},
    ...bothOnPath(),
    ...stubDelegates(),
  });
  assert.equal(provider.delegate, 'code-review');
  assert.equal(readRecord(80, config).delegate, 'code-review');
});

test('an unrecognised MANDREL_HOST fails the first review, naming the accepted values', (t) => {
  assert.throws(
    () => firstReview(t, { MANDREL_HOST: 'cursor' }, bothOnPath()),
    /MANDREL_HOST must be one of claude, codex/,
  );
});
