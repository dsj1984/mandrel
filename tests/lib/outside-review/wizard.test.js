import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  missingRequired,
  parseOptions,
  questions,
} from '../../../.agents/scripts/lib/outside-review/options.js';
import {
  listModels,
  loadPresets,
  resolveProvider,
} from '../../../.agents/scripts/lib/outside-review/providers.js';
import {
  askQuestion,
  askQuestions,
  readAnswers,
  writeAnswers,
} from '../../../.agents/scripts/lib/outside-review/wizard.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  fakeTerminal,
  response,
  TEST_KEY,
} from '../../helpers/outside-review.js';

const PRESETS = loadPresets(makeTempDir('outside-wizard-presets-'));
const ENV = { OPENAI_API_KEY: TEST_KEY };

async function collect(ctx, opts) {
  const set = [];
  for await (const question of questions(ctx, opts)) set.push(question);
  return set;
}

const parsed = (argv = []) => parseOptions(argv, { providers: PRESETS });

describe('question model', () => {
  it('yields one question per askable registry option, in registry order', async () => {
    const set = await collect({ providers: PRESETS, env: ENV });
    assert.deepEqual(
      set.map((question) => question.id),
      [
        'mode',
        'provider',
        'model',
        'scope',
        'since',
        'exclude',
        'effort',
        'challengeProvider',
        'byDimension',
        'budgetTokens',
        'concurrency',
        'resume',
        'send',
      ],
    );
    for (const question of set) {
      assert.match(question.flag, /^--[a-z-]+$/);
      assert.ok(question.prompt.length > 0);
      assert.ok(
        ['select', 'multiselect', 'text', 'confirm'].includes(question.kind),
      );
    }
    assert.equal(set.at(-1).kind, 'confirm');
  });

  it('marks on each provider choice whether its key variable is set', async () => {
    const set = await collect({ providers: PRESETS, env: ENV });
    const provider = set.find((question) => question.id === 'provider');
    assert.equal(provider.kind, 'multiselect');
    assert.deepEqual(provider.choices, [
      { value: 'openai', apiKeyEnv: 'OPENAI_API_KEY', keyPresent: true },
      { value: 'gemini', apiKeyEnv: 'GEMINI_API_KEY', keyPresent: false },
      {
        value: 'openrouter',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        keyPresent: false,
      },
    ]);
    assert.equal(provider.required, true);
  });

  it('resolves a later question against the answers so far', async () => {
    const values = { provider: 'gemini' };
    const asked = [];
    const set = await collect({
      providers: PRESETS,
      values,
      listModels: async () => {
        asked.push(values.provider);
        return [{ value: 'gemini-x' }];
      },
    });
    const model = set.find((question) => question.id === 'model');
    assert.deepEqual(asked, ['gemini']);
    assert.deepEqual(model.choices, [{ value: 'gemini-x' }]);
    assert.equal(model.default, PRESETS.gemini.defaultModel);
  });

  it('treats a model list that came back empty as no list', async () => {
    const set = await collect({
      providers: PRESETS,
      values: { provider: 'openai' },
      listModels: async () => [],
    });
    const model = set.find((question) => question.id === 'model');
    assert.equal(model.choices, null);
    assert.equal(model.required, false);
    assert.equal(model.default, PRESETS.openai.defaultModel);
  });

  it('offline, the model question is free text with no default', async () => {
    const set = await collect({ providers: PRESETS });
    const model = set.find((question) => question.id === 'model');
    assert.equal(model.choices, null);
    assert.equal(model.default, null);
  });

  it('never resolves a skipped option', async () => {
    const set = await collect(
      {
        providers: PRESETS,
        listModels: () => assert.fail('model was skipped'),
      },
      { skip: new Set(['model', 'send']) },
    );
    assert.ok(!set.some((question) => question.id === 'model'));
    assert.ok(!set.some((question) => question.id === 'send'));
  });

  it('reports which options the flags supplied and which required ones are missing', () => {
    const bare = parsed();
    assert.deepEqual([...bare.supplied], []);
    assert.deepEqual(missingRequired(bare.values), ['--provider']);
    assert.equal(bare.values.model, null);

    const flagged = parsed(['--provider', 'openai', '--scope', 'src/**']);
    assert.deepEqual([...flagged.supplied], ['provider', 'scope']);
    assert.deepEqual(missingRequired(flagged.values), []);

    for (const argv of [
      ['--base-url', 'https://x.example/v1'],
      ['--verdicts', 'v.json'],
    ]) {
      assert.deepEqual(missingRequired(parsed(argv).values), [], argv[0]);
    }
  });
});

describe('askQuestion', () => {
  const ask = async (question, answers) => {
    const term = fakeTerminal(answers);
    const value = await askQuestion(term, question);
    return { value, text: term.text(), unused: term.unused() };
  };
  const select = {
    flag: '--pick',
    kind: 'select',
    prompt: 'Pick one',
    default: null,
    choices: [{ value: 'a' }, { value: 'b', apiKeyEnv: 'B_KEY' }],
  };

  it('takes a select by number or by name and lists every choice', async () => {
    const byNumber = await ask(select, ['2']);
    assert.equal(byNumber.value, 'b');
    assert.match(
      byNumber.text,
      /Pick one\n {2}1\) a\n {2}2\) b {2}\(B_KEY not set\)/,
    );
    assert.equal((await ask(select, ['a'])).value, 'a');
  });

  it('re-asks a select until the answer is a listed choice', async () => {
    for (const wrong of ['3', '0', 'zzz']) {
      const result = await ask(select, [wrong, '1']);
      assert.equal(result.value, 'a');
      assert.match(result.text, /pick 1-2 or type a listed name/);
    }
  });

  it('an empty answer takes the default, or none when the question is optional', async () => {
    assert.equal((await ask(select, [''])).value, null);
    assert.equal((await ask({ ...select, default: 'b' }, [''])).value, 'b');
    const text = { flag: '--t', kind: 'text', prompt: 'T', default: 'full' };
    assert.equal((await ask(text, [''])).value, 'full');
    assert.equal((await ask(text, ['-'])).value, null);
    assert.equal((await ask(text, ['  src/**  '])).value, 'src/**');
  });

  it('re-asks a required question left empty', async () => {
    const result = await ask({ ...select, required: true }, ['', '-', 'b']);
    assert.equal(result.value, 'b');
    assert.equal(result.text.match(/an answer is required/g).length, 2);
  });

  it('a text question with choices also takes a value outside them', async () => {
    const model = { ...select, kind: 'text', default: 'a' };
    assert.equal((await ask(model, ['1'])).value, 'a');
    assert.equal((await ask(model, ['other/model'])).value, 'other/model');
    assert.equal((await ask(model, [''])).value, 'a');
  });

  it('splits a multiselect on whitespace and defaults to its list', async () => {
    const multi = {
      flag: '--m',
      kind: 'multiselect',
      prompt: 'M',
      default: [],
    };
    assert.deepEqual((await ask(multi, ['a/**  b'])).value, ['a/**', 'b']);
    assert.deepEqual((await ask(multi, [''])).value, []);
    const kept = { ...multi, default: ['x'] };
    assert.deepEqual((await ask(kept, [''])).value, ['x']);
    assert.deepEqual((await ask(kept, ['-'])).value, []);
  });

  it('a confirm is true only on an explicit yes', async () => {
    const confirm = {
      flag: '--go',
      kind: 'confirm',
      prompt: 'Go?',
      default: false,
    };
    for (const [answer, expected] of [
      ['y', true],
      ['YES', true],
      ['', false],
      ['n', false],
      ['No', false],
    ]) {
      const result = await ask(confirm, [answer]);
      assert.equal(result.value, expected, JSON.stringify(answer));
      assert.match(result.text, /--go \[y\/N\]: $/);
    }
  });

  it('a confirm re-asks on anything that is not y or n', async () => {
    const confirm = {
      flag: '--go',
      kind: 'confirm',
      prompt: 'Go?',
      default: true,
    };
    for (const stray of ['yep', '1', 'maybe']) {
      const result = await ask(confirm, [stray, 'n']);
      assert.equal(result.value, false, stray);
      assert.match(result.text, /answer y or n/);
    }
  });

  it('rejects when the input closes before an answer', async () => {
    await assert.rejects(ask(select, []), /input closed before an answer/);
  });
});

describe('askQuestions', () => {
  it('asks only what was not supplied and returns the consent question unasked', async () => {
    const { values, supplied } = parsed([
      '--scope',
      'src/**',
      '--effort',
      'low',
    ]);
    const term = fakeTerminal(['', '2', '', '', '', '']);
    const confirms = await askQuestions(
      term,
      { providers: PRESETS, env: ENV, values },
      { skip: supplied },
    );
    assert.deepEqual(term.unused(), []);
    assert.equal(values.provider, 'gemini');
    assert.deepEqual(values.providers, ['gemini']);
    assert.equal(values.model, PRESETS.gemini.defaultModel);
    assert.equal(values.scope, 'src/**');
    assert.equal(values.send, false);
    assert.deepEqual(
      confirms.map((question) => question.id),
      ['send'],
    );
    const prompts = term.text().match(/^--[a-z-]+/gm);
    assert.deepEqual(prompts, [
      '--mode',
      '--provider',
      '--model',
      '--since',
      '--exclude',
      '--challenge-provider',
    ]);
  });

  it('takes several providers for a fleet and asks its questions, by-dimension included', async () => {
    const { values } = parsed();
    const term = fakeTerminal([
      'fleet',
      '1',
      '1 gemini',
      '',
      '',
      '',
      '',
      '',
      'y',
      '9000',
      '',
      '',
    ]);
    const held = await askQuestions(term, {
      providers: PRESETS,
      env: ENV,
      values,
    });
    assert.deepEqual(term.unused(), []);
    assert.match(term.text(), /`fleet` needs two or more providers \(got 1\)/);
    assert.equal(values.provider, 'openai');
    assert.deepEqual(values.providers, ['openai', 'gemini']);
    assert.equal(values.budgetTokens, '9000');
    assert.equal(values.byDimension, true);
    assert.deepEqual(
      held.map((question) => question.id),
      ['send'],
    );
    assert.deepEqual(term.text().match(/^--[a-z-]+/gm), [
      '--mode',
      '--provider',
      '--provider',
      '--model',
      '--scope',
      '--since',
      '--exclude',
      '--effort',
      '--by-dimension',
      '--budget-tokens',
      '--concurrency',
      '--resume',
    ]);
  });

  it('re-asks when a mode that takes one provider is given several', async () => {
    const { values } = parsed();
    const term = fakeTerminal([
      'standard',
      '1 2',
      '2',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    await askQuestions(term, { providers: PRESETS, env: ENV, values });
    assert.deepEqual(term.unused(), []);
    assert.match(term.text(), /`standard` takes one provider \(got 2\)/);
    assert.deepEqual(values.providers, ['gemini']);
    assert.equal(values.byDimension, false);
  });

  it('offers a remembered answer as the default unless it is no longer valid', async () => {
    const { values } = parsed();
    const term = fakeTerminal(['', '', '', '', '', '', '', '']);
    await askQuestions(
      term,
      { providers: PRESETS, env: ENV, values },
      {
        remembered: {
          mode: 'quick',
          provider: ['openrouter'],
          scope: 'lib/**',
          exclude: ['docs/**'],
          effort: 'enormous',
          since: 42,
          challengeProvider: 'gone',
          send: true,
        },
      },
    );
    assert.equal(values.provider, 'openrouter');
    assert.equal(values.scope, 'lib/**');
    assert.deepEqual(values.exclude, ['docs/**']);
    assert.equal(values.effort, null);
    assert.equal(values.since, null);
    assert.equal(values.challengeProvider, null);
    assert.equal(values.send, false);
  });
});

describe('a remembered answer that depends on another', () => {
  const run = async (answers, remembered, ctx = {}) => {
    const { values } = parsed();
    const term = fakeTerminal(answers);
    await askQuestions(
      term,
      { providers: PRESETS, env: {}, values, ...ctx },
      { remembered },
    );
    return { values, text: term.text() };
  };
  const stale = {
    mode: 'quick',
    provider: ['openai'],
    model: 'openai-only-model',
  };

  it('is not offered once the answer it depends on has changed', async () => {
    const { values, text } = await run(
      ['', '2', '', '', '', '', '', ''],
      stale,
    );
    assert.equal(values.provider, 'gemini');
    assert.equal(values.model, PRESETS.gemini.defaultModel);
    assert.ok(!text.includes('openai-only-model'));
  });

  it('is not offered when the cache never recorded what it depends on', async () => {
    const { values } = await run(['', '1', '', '', '', '', '', ''], {
      model: 'openai-only-model',
    });
    assert.equal(values.model, PRESETS.openai.defaultModel);
  });

  it('is offered when the answer it depends on is the same', async () => {
    const { values } = await run(['', '', '', '', '', '', '', ''], stale);
    assert.equal(values.provider, 'openai');
    assert.equal(values.model, 'openai-only-model');
  });

  it('is dropped when the fetched list no longer has it', async () => {
    const { values } = await run(['', '', '', '', '', '', '', ''], stale, {
      listModels: async () => [{ value: PRESETS.openai.defaultModel }],
    });
    assert.equal(values.model, PRESETS.openai.defaultModel);
  });

  it('a provider list remembered under another mode is not offered', async () => {
    const { values, text } = await run(
      ['quick', '', '3', '', '', '', '', '', ''],
      {
        mode: 'fleet',
        provider: ['openai', 'gemini'],
      },
    );
    assert.match(text, /an answer is required/);
    assert.ok(!text.includes('[openai gemini]'));
    assert.deepEqual(values.providers, ['openrouter']);
  });
});

describe('answers cache', () => {
  it('round-trips the question answers and nothing else', async () => {
    const file = path.join(makeTempDir('outside-answers-'), 'o', 'a.json');
    const { values } = parsed(['--provider', 'openai', '--send']);
    Object.assign(values, { apiKeyEnv: 'SOME_KEY', baseUrl: 'https://x/v1' });
    await writeAnswers(file, { providers: PRESETS, values });
    assert.deepEqual(readAnswers(file), {
      provider: ['openai'],
      model: null,
      scope: 'full',
      since: null,
      exclude: [],
      effort: null,
      challengeProvider: null,
      mode: 'quick',
      budgetTokens: null,
      concurrency: '4',
      resume: null,
    });
  });

  it('reads an absent, corrupt or mis-shaped file as no answers', () => {
    const dir = makeTempDir('outside-answers-bad-');
    assert.deepEqual(readAnswers(path.join(dir, 'absent.json')), {});
    for (const [name, text] of [
      ['corrupt.json', '{nope'],
      ['array.json', '[]'],
      ['null.json', 'null'],
      ['string.json', '{"answers":"x"}'],
    ]) {
      fs.writeFileSync(path.join(dir, name), text);
      assert.deepEqual(readAnswers(path.join(dir, name)), {}, name);
    }
  });
});

describe('listModels', () => {
  const provider = resolveProvider({ provider: 'openrouter' }, PRESETS);
  const list = (reply) => {
    const calls = [];
    const result = listModels({
      provider,
      apiKey: TEST_KEY,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return typeof reply === 'function' ? reply() : reply;
      },
    });
    return { result, calls };
  };

  it('GETs {baseUrl}/models with the key and returns ids with prompt prices', async () => {
    const { result, calls } = list(
      response(200, {
        data: [
          {
            id: 'a/one',
            pricing: { prompt: '0.000002', completion: '0.00001' },
          },
          { id: 'b/two' },
          { id: 'c/three', pricing: { prompt: '-1' } },
          { id: 'd/four', pricing: { prompt: 'free' } },
        ],
      }),
    );
    assert.deepEqual(await result, [
      { id: 'a/one', promptPrice: 0.000002 },
      { id: 'b/two', promptPrice: null },
      { id: 'c/three', promptPrice: null },
      { id: 'd/four', promptPrice: null },
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/models');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${TEST_KEY}`);
  });

  it('drops an id that is not printable ASCII', async () => {
    const { result } = list(
      response(200, {
        data: [
          { id: 'ok-1' },
          { id: 'esc\u001b[2Jape' },
          { id: 'two words' },
          { id: '' },
          { id: 7 },
          null,
          { id: 'x'.repeat(201) },
        ],
      }),
    );
    assert.deepEqual(await result, [{ id: 'ok-1', promptPrice: null }]);
  });

  it('throws, without the key, on a failed or unreadable reply', async () => {
    for (const [reply, pattern] of [
      [response(401, `bad key ${TEST_KEY}`), /openrouter\.ai answered 401/],
      [response(200, 'not json'), /JSON|Unexpected/],
      [response(200, { models: [] }), /lists no models/],
      [response(200, 'null'), /./],
      [
        () => {
          throw new Error(`socket closed sending ${TEST_KEY}`);
        },
        /socket closed sending \[KEY\]/,
      ],
    ]) {
      const { result } = list(reply);
      await assert.rejects(result, (err) => {
        assert.match(err.message, pattern);
        assert.ok(!err.message.includes(TEST_KEY));
        return true;
      });
    }
  });
});
