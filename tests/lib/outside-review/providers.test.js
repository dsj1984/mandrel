import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  missingRequired,
  parseOptions,
  usageFlags,
} from '../../../.agents/scripts/lib/outside-review/options.js';
import {
  callProvider,
  loadPresets,
  readApiKey,
  resolveProvider,
} from '../../../.agents/scripts/lib/outside-review/providers.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { writeFiles } from '../../fixtures/git-fixture.js';
import {
  chatReply,
  fakeFetch,
  response,
  TEST_KEY,
} from '../../helpers/outside-review.js';

const LOCAL_PRESETS_FILE = '.agents/local/outside-review/providers.json';
const SHIPPED_PRESETS = loadPresets(makeTempDir('outside-no-presets-'));
const ctx = { providers: SHIPPED_PRESETS };
const hostOf = (baseUrl) =>
  resolveProvider({ baseUrl, apiKeyEnv: 'K', model: 'm' }, SHIPPED_PRESETS)
    .host;
const provider = resolveProvider({ provider: 'openai' }, SHIPPED_PRESETS);
const messages = [{ role: 'user', content: 'hi' }];
const schema = { name: 's', schema: { type: 'object' } };

function call(queue, extra = {}) {
  const { fetchImpl, calls } = fakeFetch(queue);
  const sleeps = [];
  const result = callProvider({
    provider,
    apiKey: TEST_KEY,
    messages,
    schema,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { result, calls, sleeps };
}

describe('option registry', () => {
  it('declares every run input once, each with a flag and prompt text', () => {
    const rows = usageFlags();
    assert.deepEqual(
      rows.map(([flag]) => flag.split(' ')[0]),
      [
        '--mode',
        '--provider',
        '--model',
        '--base-url',
        '--api-key-env',
        '--scope',
        '--since',
        '--exclude',
        '--effort',
        '--challenge-provider',
        '--by-dimension',
        '--budget-tokens',
        '--concurrency',
        '--resume',
        '--context-tokens',
        '--send',
        '--verdicts',
        '--api-key-stdin',
        '--questions',
      ],
    );
    for (const [, prompt] of rows) assert.ok(prompt.length > 0);
  });

  it('parses flags into values keyed by option id, with defaults', () => {
    const { values, apiKeyGiven } = parseOptions(
      ['--provider', 'gemini', '--exclude', 'a/**', '--exclude', 'b', '--send'],
      ctx,
    );
    assert.equal(values.provider, 'gemini');
    assert.deepEqual(values.exclude, ['a/**', 'b']);
    assert.equal(values.send, true);
    assert.equal(values.scope, 'full');
    assert.equal(values.effort, null);
    assert.equal(apiKeyGiven, false);
    assert.deepEqual(values.providers, ['gemini']);
    assert.equal(values.mode, 'quick');
    assert.equal(values.budgetTokens, null);
    assert.equal(values.concurrency, '4');
    assert.equal(values.byDimension, false);
    assert.equal(values.resume, null);
  });

  it('lets --provider repeat: the first is the provider, all are the providers', () => {
    const { values, supplied } = parseOptions(
      ['--provider', 'gemini', '--provider', 'openai', '--mode', 'fleet'],
      ctx,
    );
    assert.equal(values.provider, 'gemini');
    assert.deepEqual(values.providers, ['gemini', 'openai']);
    assert.ok(supplied.has('provider'));
    assert.deepEqual(parseOptions([], ctx).values.providers, []);
    assert.equal(parseOptions([], ctx).values.provider, null);
    assert.throws(
      () => parseOptions(['--provider', 'gemini', '--provider', 'nope'], ctx),
      /--provider must be one of/,
    );
    assert.throws(
      () => parseOptions(['--mode', 'huge'], ctx),
      /--mode must be one of quick, standard, fleet/,
    );
  });

  it('requires a token budget only to send in a partitioned mode', () => {
    const missing = (argv) => missingRequired(parseOptions(argv, ctx).values);
    const base = ['--provider', 'openai'];
    assert.deepEqual(missing([...base, '--mode', 'standard']), []);
    assert.deepEqual(missing([...base, '--send']), []);
    assert.deepEqual(missing([...base, '--mode', 'fleet', '--send']), [
      '--budget-tokens',
    ]);
    assert.deepEqual(
      missing([...base, '--mode', 'fleet', '--send', '--budget-tokens', '9']),
      [],
    );
  });

  it('rejects a select value outside its choices and an unknown flag', () => {
    assert.throws(
      () => parseOptions(['--provider', 'nope'], ctx),
      /--provider must be one of openai, gemini, openrouter/,
    );
    assert.throws(() => parseOptions(['--effort', 'huge'], ctx), /--effort/);
    assert.throws(() => parseOptions(['--bogus'], ctx));
  });

  it('reports --api-key without returning its value', () => {
    const parsed = parseOptions(['--api-key', TEST_KEY], ctx);
    assert.equal(parsed.apiKeyGiven, true);
    assert.ok(!JSON.stringify(parsed).includes(TEST_KEY));
  });
});

describe('presets', () => {
  it('resolves the three shipped presets to their documented endpoints', () => {
    const expected = {
      openai: ['https://api.openai.com/v1', 'OPENAI_API_KEY'],
      gemini: [
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'GEMINI_API_KEY',
      ],
      openrouter: ['https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'],
    };
    for (const [name, [baseUrl, apiKeyEnv]] of Object.entries(expected)) {
      const resolved = resolveProvider({ provider: name }, SHIPPED_PRESETS);
      assert.equal(resolved.baseUrl, baseUrl);
      assert.equal(resolved.apiKeyEnv, apiKeyEnv);
      assert.equal(resolved.wire, 'openai-chat');
      assert.ok(resolved.model.length > 0);
      assert.ok(resolved.contextTokens > 0);
    }
  });

  it('runs an unlisted endpoint from base URL, key variable and model alone', () => {
    const resolved = resolveProvider(
      {
        baseUrl: 'https://llm.example.com/v1',
        apiKeyEnv: 'MY_KEY',
        model: 'm1',
      },
      SHIPPED_PRESETS,
    );
    assert.equal(resolved.host, 'llm.example.com');
    assert.equal(resolved.apiKeyEnv, 'MY_KEY');
    assert.equal(resolved.model, 'm1');
    assert.throws(
      () => resolveProvider({ baseUrl: 'https://x.example' }, SHIPPED_PRESETS),
      /--base-url, --api-key-env and --model/,
    );
  });

  it('lets flags override a preset, --context-tokens included', () => {
    const resolved = resolveProvider(
      { provider: 'openai', model: 'other', contextTokens: '5000' },
      SHIPPED_PRESETS,
    );
    assert.equal(resolved.model, 'other');
    assert.equal(resolved.contextTokens, 5000);
    assert.throws(
      () =>
        resolveProvider(
          { provider: 'openai', contextTokens: 'lots' },
          SHIPPED_PRESETS,
        ),
      /--context-tokens must be a positive integer/,
    );
  });

  it('loads a local preset by name and refuses a shipped name or a bad shape', () => {
    const root = makeTempDir('outside-presets-');
    const local = {
      baseUrl: 'https://llm.internal.example/v1',
      apiKeyEnv: 'INTERNAL_KEY',
      defaultModel: 'house-1',
      contextTokens: 64000,
    };
    const write = (providers) =>
      writeFiles(root, {
        [LOCAL_PRESETS_FILE]: JSON.stringify({ providers }),
      });

    assert.deepEqual(Object.keys(loadPresets(root)), [
      'openai',
      'gemini',
      'openrouter',
    ]);

    write({ house: local });
    const presets = loadPresets(root);
    const resolved = resolveProvider({ provider: 'house' }, presets);
    assert.equal(resolved.model, 'house-1');
    assert.equal(resolved.wire, 'openai-chat');
    assert.equal(
      parseOptions(['--provider', 'house'], { providers: presets }).values
        .provider,
      'house',
    );

    write({ openai: local });
    assert.throws(() => loadPresets(root), /may not redefine.*"openai"/);

    write({ house: { ...local, contextTokens: 'big' } });
    assert.throws(() => loadPresets(root), /providers\.json is invalid/);
    assert.ok(path.isAbsolute(root));
  });
});

describe('transport invariants', () => {
  it('refuses plain http on a non-loopback host and allows loopback', () => {
    assert.throws(
      () => hostOf('http://llm.example.com/v1'),
      /must be https unless the host is loopback/,
    );
    assert.throws(() => hostOf('ftp://localhost/v1'), /must be https/);
    assert.throws(() => hostOf('not a url'), /not a valid URL/);
    assert.equal(hostOf('http://localhost:11434/v1'), 'localhost:11434');
    assert.equal(hostOf('http://127.0.0.1:8080'), '127.0.0.1:8080');
    assert.equal(hostOf('http://[::1]:8080'), '[::1]:8080');
    assert.equal(hostOf('https://api.openai.com/v1'), 'api.openai.com');
  });

  it('reads the key only from the named variable', () => {
    assert.equal(readApiKey(provider, { OPENAI_API_KEY: TEST_KEY }), TEST_KEY);
    assert.throws(
      () => readApiKey(provider, { OTHER: TEST_KEY }),
      /set OPENAI_API_KEY in the environment/,
    );
  });
});

describe('openai-chat wire and the retrying call', () => {
  it('posts to chat/completions with a bearer key and a json_schema format', async () => {
    const { result, calls } = call([chatReply({ ok: true })]);
    const reply = await result;
    assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${TEST_KEY}`);
    assert.equal(calls[0].body.response_format.type, 'json_schema');
    assert.equal(calls[0].body.response_format.json_schema.name, 's');
    assert.ok(!('reasoning_effort' in calls[0].body));
    assert.equal(reply.text, '{"ok":true}');
    assert.deepEqual(reply.usage, { input: 100, output: 20 });
  });

  it('sends reasoning_effort only when an effort is given', async () => {
    const { result, calls } = call([chatReply({})], { effort: 'high' });
    await result;
    assert.equal(calls[0].body.reasoning_effort, 'high');
  });

  it('retries a 429 with exponential backoff, honoring Retry-After', async () => {
    const { result, calls, sleeps } = call([
      response(429, 'slow down'),
      response(429, 'slow down', { 'retry-after': '7' }),
      response(503, 'busy'),
      chatReply({ ok: true }),
    ]);
    await result;
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [1000, 7000, 4000]);
  });

  it('gives up after three retries', async () => {
    const { result, calls } = call(
      Array.from({ length: 5 }, () => response(500, 'down')),
    );
    await assert.rejects(result, /api\.openai\.com answered 500/);
    assert.equal(calls.length, 4);
  });

  it('retries once without response_format when a 400 rejects it', async () => {
    const { result, calls, sleeps } = call([
      response(400, { error: { message: 'response_format is not supported' } }),
      chatReply({ ok: true }),
    ]);
    await result;
    assert.equal(calls.length, 2);
    assert.ok(!('response_format' in calls[1].body));
    assert.deepEqual(sleeps, []);
  });

  it('does not retry any other 400', async () => {
    const { result, calls } = call([response(400, 'bad model')]);
    await assert.rejects(result, /answered 400: bad model/);
    assert.equal(calls.length, 1);
  });

  it('keeps the key out of every error and out of the raw reply', async () => {
    const echoed = call([response(401, `Incorrect API key: ${TEST_KEY}`)]);
    await assert.rejects(echoed.result, (err) => {
      assert.match(err.message, /answered 401/);
      assert.ok(!err.message.includes(TEST_KEY));
      return true;
    });

    const thrown = call([
      () => {
        throw new Error(`connect failed with header Bearer ${TEST_KEY}`);
      },
    ]);
    await assert.rejects(
      thrown.result,
      (err) => !err.message.includes(TEST_KEY),
    );

    const raw = call([
      response(200, {
        choices: [{ message: { content: '{}' } }],
        debug: TEST_KEY,
      }),
    ]);
    assert.ok(!(await raw.result).raw.includes(TEST_KEY));
  });

  it('fails on a refusal or a reply with no content', async () => {
    const refused = call([
      response(200, { choices: [{ message: { refusal: 'no' } }] }),
    ]);
    await assert.rejects(refused.result, /refused/);
    const empty = call([response(200, { choices: [] })]);
    await assert.rejects(empty.result, /no message content/);
  });
});
