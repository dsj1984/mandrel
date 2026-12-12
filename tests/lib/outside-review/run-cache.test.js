import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { loadPresets } from '../../../.agents/scripts/lib/outside-review/providers.js';
import { createSender } from '../../../.agents/scripts/lib/outside-review/run-cache.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { walkFiles } from '../../../.agents/scripts/lib/util/paths.js';
import { chatReply, response, TEST_KEY } from '../../helpers/outside-review.js';

const PRESETS = loadPresets(makeTempDir('outside-cache-presets-'));
const provider = (name) => ({
  name,
  host: new URL(PRESETS[name].baseUrl).host,
  model: PRESETS[name].defaultModel,
  ...PRESETS[name],
});
const OPENAI = provider('openai');
const GEMINI = provider('gemini');

const messagesOf = (text) => [
  { role: 'system', content: 'charter' },
  { role: 'user', content: text },
];
const spec = (text, target = OPENAI) => ({
  provider: target,
  apiKey: TEST_KEY,
  messages: messagesOf(text),
  schema: null,
});
const REPLY = {
  text: '{"findings":[]}',
  usage: { input: 100, output: 20 },
  raw: 'raw body',
};

/** A sender whose provider call is the double `call`. */
function senderWith(call, overrides = {}) {
  const dir = overrides.dir ?? makeTempDir('outside-cache-');
  const sender = createSender({
    dir,
    budgetTokens: 1000,
    concurrency: 2,
    fetchImpl: () => assert.fail('no network'),
    call,
    ...overrides,
  });
  return { dir, ...sender };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('reply cache', () => {
  it('stores each call under the SHA-256 of its request, in the run directory', async () => {
    const { send, dir } = senderWith(async () => REPLY);
    const { file } = await send(spec('one'));
    assert.match(path.relative(dir, file), /^calls[\\/][0-9a-f]{64}\.json$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).reply, REPLY);
  });

  it('keys on provider, model, wire and body alike', async () => {
    const { send } = senderWith(async () => REPLY);
    const variants = [
      spec('one'),
      spec('one', GEMINI),
      spec('one', { ...OPENAI, model: 'other-model' }),
      spec('one', { ...OPENAI, wire: 'other-wire' }),
      spec('two'),
      { ...spec('one'), schema: { name: 's', schema: {} } },
    ];
    const files = [];
    for (const variant of variants) files.push((await send(variant)).file);
    assert.equal(new Set(files).size, variants.length);
    assert.equal((await send(spec('one'))).file, files[0]);
  });

  it('reads a corrupt entry as a miss and makes the call again', async () => {
    let made = 0;
    const { send, calls } = senderWith(async () => {
      made += 1;
      return REPLY;
    });
    const { file } = await send(spec('one'));
    fs.writeFileSync(file, '{not json');
    assert.equal((await send(spec('one'))).text, REPLY.text);
    assert.equal(made, 2);
    assert.deepEqual(calls, { made: 2, cached: 0 });
  });
});

describe('concurrency', () => {
  /** A provider call that records how many run at once, and in what order. */
  function gauge() {
    const seen = { started: [], active: 0, peak: 0 };
    const call = async ({ messages }) => {
      seen.started.push(messages[1].content);
      seen.active += 1;
      seen.peak = Math.max(seen.peak, seen.active);
      await tick();
      seen.active -= 1;
      return REPLY;
    };
    return { seen, call };
  }

  it('runs at most the limit at once per provider, in arrival order', async () => {
    const { seen, call } = gauge();
    const { send } = senderWith(call, { budgetTokens: 1_000_000 });
    const names = ['a', 'b', 'c', 'd', 'e'];
    const replies = await Promise.all(names.map((name) => send(spec(name))));
    assert.ok(replies.every((reply) => reply.text === REPLY.text));
    assert.deepEqual(seen.started, names);
    assert.equal(seen.peak, 2);
  });

  it('frees the slot of a call that fails', async () => {
    const { send } = senderWith(
      async ({ messages }) => {
        if (messages[1].content === 'bad') throw new Error('boom');
        return REPLY;
      },
      { concurrency: 1 },
    );
    const [bad, good] = await Promise.allSettled([
      send(spec('bad')),
      send(spec('good')),
    ]);
    assert.match(bad.reason.message, /boom/);
    assert.equal(good.value.text, REPLY.text);
  });

  it('reserves the estimate of a call in flight against the budget', async () => {
    const { call } = gauge();
    const { send, budget } = senderWith(call, { budgetTokens: 140 });
    const [first, second] = await Promise.all([
      send(spec('a'.repeat(280))),
      send(spec('b'.repeat(280))),
    ]);
    assert.equal(first.text, REPLY.text);
    assert.equal(second, null);
    assert.deepEqual(budget, {
      limit: 140,
      spent: 120,
      reserved: 0,
      exhausted: true,
    });
  });
});

describe('sender', () => {
  it('makes the call once, stores it, and serves the repeat with no request and no spend', async () => {
    const seen = [];
    const { send, calls, budget, dir } = senderWith(async (request) => {
      seen.push(request);
      return REPLY;
    });
    const first = await send(spec('one'));
    assert.equal(first.text, REPLY.text);
    assert.deepEqual(first.usage, REPLY.usage);
    assert.equal(budget.spent, 120);
    assert.deepEqual(calls, { made: 1, cached: 0 });
    assert.equal(seen[0].apiKey, TEST_KEY);

    const again = await send(spec('one'));
    assert.equal(again.text, REPLY.text);
    assert.deepEqual(again.usage, { input: 0, output: 0 });
    assert.equal(again.file, first.file);
    assert.equal(seen.length, 1);
    assert.equal(budget.spent, 120);
    assert.deepEqual(calls, { made: 1, cached: 1 });

    const resumed = senderWith(() => assert.fail('a stored call was re-made'), {
      dir,
      budgetTokens: 1,
    });
    assert.equal((await resumed.send(spec('one'))).text, REPLY.text);
    assert.equal(resumed.budget.spent, 0);
    assert.equal(resumed.budget.exhausted, false);
  });

  it('holds the request and the reply only: no key, no authorization header', async () => {
    const { send, dir } = senderWith(async () => REPLY, { effort: 'low' });
    await send({ ...spec('one'), schema: { name: 's', schema: {} } });
    const [file] = walkFiles(dir);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(TEST_KEY));
    assert.doesNotMatch(text, /authorization|bearer|apiKey/i);
    assert.deepEqual(JSON.parse(text).request, {
      provider: 'openai',
      model: OPENAI.model,
      wire: 'openai-chat',
      body: {
        messages: messagesOf('one'),
        schema: { name: 's', schema: {} },
        effort: 'low',
      },
    });
  });

  it('does not make a call that would cross the budget, nor any after it', async () => {
    let made = 0;
    const { send, budget, calls } = senderWith(
      async () => {
        made += 1;
        return REPLY;
      },
      { budgetTokens: 150 },
    );
    assert.notEqual(await send(spec('a'.repeat(100))), null);
    assert.equal(budget.spent, 120);
    assert.equal(await send(spec('b'.repeat(400))), null);
    assert.equal(await send(spec('c')), null);
    assert.equal(made, 1);
    assert.equal(budget.exhausted, true);
    assert.deepEqual(calls, { made: 1, cached: 0 });
  });

  it('falls back to the estimate when the reply reports no usage', async () => {
    const { send, budget } = senderWith(async () => ({
      ...REPLY,
      text: 'x'.repeat(40),
      usage: { input: 0, output: 0 },
    }));
    await send(spec('y'.repeat(72)));
    assert.equal(budget.spent, 20 + 10);
  });

  it('charges the estimate for a call that fails, and stores nothing', async () => {
    const { send, budget, dir, calls } = senderWith(async () => {
      throw new Error('provider down');
    });
    await assert.rejects(send(spec('y'.repeat(72))), /provider down/);
    assert.deepEqual(
      { spent: budget.spent, reserved: budget.reserved },
      { spent: 20, reserved: 0 },
    );
    assert.deepEqual(walkFiles(dir), []);
    assert.deepEqual(calls, { made: 0, cached: 0 });
  });

  it('a 429 halves only that provider lane, and the call still completes', async () => {
    const inFlight = { openai: 0, gemini: 0 };
    const peak = { openai: 0, gemini: 0 };
    let limited = false;
    const sleeps = [];
    const fetchImpl = async (url) => {
      const name = new URL(url).host === OPENAI.host ? 'openai' : 'gemini';
      if (name === 'openai' && !limited) {
        limited = true;
        return response(429, 'slow down', { 'retry-after': '2' });
      }
      inFlight[name] += 1;
      peak[name] = Math.max(peak[name], inFlight[name]);
      await tick();
      inFlight[name] -= 1;
      return chatReply({ findings: [] });
    };
    const { send, calls } = createSender({
      dir: makeTempDir('outside-cache-'),
      budgetTokens: 1_000_000,
      concurrency: 4,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const first = await send(spec('warm-up'));
    assert.equal(first.text, '{"findings":[]}');
    assert.deepEqual(sleeps, [2000]);

    const batch = (target) =>
      [1, 2, 3, 4, 5, 6].map((n) => send(spec(`call ${n}`, target)));
    const replies = await Promise.all([...batch(OPENAI), ...batch(GEMINI)]);
    assert.ok(replies.every((reply) => reply !== null));
    assert.deepEqual(peak, { openai: 2, gemini: 4 });
    assert.deepEqual(calls, { made: 13, cached: 0 });

    for (const round of [1, 2]) {
      limited = false;
      await send(spec(`limited again ${round}`));
    }
    peak.openai = 0;
    await Promise.all([1, 2, 3].map((n) => send(spec(`after the floor ${n}`))));
    assert.equal(peak.openai, 1);
  });
});
