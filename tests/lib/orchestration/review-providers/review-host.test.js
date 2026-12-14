/**
 * Unit tests for the review host: which CLI a review run calls, and the one
 * structured-call runner the verifier and the class sweep share. Every CLI
 * call goes through the injected spawn and probe seams.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';

import {
  createHostRunner,
  resolveReviewHost,
  withReviewHost,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/review-host.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const chainOf = (...inline) => ({ chain: { inline } });
const NO_ENV = {};

test('resolveReviewHost: an llm-review entry resolves through its delegate', () => {
  for (const [delegate, host] of [
    ['codex', 'codex'],
    ['code-review', 'claude'],
  ]) {
    const reviewProvider = chainOf(
      { name: 'native', provider: {} },
      { name: 'llm-review', provider: { delegate } },
    );
    assert.equal(resolveReviewHost({ reviewProvider, env: NO_ENV }), host);
  }
});

test('resolveReviewHost: a bare codex or code-review entry names its CLI', () => {
  assert.equal(
    resolveReviewHost({ reviewProvider: chainOf({ name: 'codex' }) }),
    'codex',
  );
  assert.equal(
    resolveReviewHost({
      reviewProvider: chainOf({ name: 'code-review' }),
      env: { MANDREL_HOST: 'codex' },
    }),
    'claude',
  );
});

test('resolveReviewHost: the chain wins over the delivery host, which wins over the claude default', () => {
  const codexChain = chainOf({
    name: 'llm-review',
    provider: { delegate: 'codex' },
  });
  assert.equal(
    resolveReviewHost({ reviewProvider: codexChain, env: { CLAUDECODE: '1' } }),
    'codex',
  );
  const nativeOnly = chainOf({ name: 'native' });
  assert.equal(
    resolveReviewHost({
      reviewProvider: nativeOnly,
      env: { MANDREL_HOST: 'codex' },
    }),
    'codex',
  );
  assert.equal(
    resolveReviewHost({ reviewProvider: nativeOnly, env: NO_ENV }),
    'claude',
  );
});

test('resolveReviewHost: an injected verifier.host wins', () => {
  assert.equal(
    resolveReviewHost({
      verifier: { host: 'codex' },
      reviewProvider: chainOf({ name: 'code-review' }),
    }),
    'codex',
  );
});

const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } } };
const STRICT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: ['boolean', 'null'] } },
};

/** A spawn stub that writes `lastMessage` to codex's `-o` file. */
function spawnStub({ status = 0, stdout = '', lastMessage } = {}) {
  const calls = [];
  const fn = async (file, args, options) => {
    const schemaAt = args.indexOf('--output-schema');
    calls.push({
      file,
      args,
      options,
      schema:
        schemaAt >= 0
          ? JSON.parse(fs.readFileSync(args[schemaAt + 1], 'utf8'))
          : null,
    });
    if (file === 'codex' && lastMessage !== undefined) {
      fs.writeFileSync(args[args.indexOf('-o') + 1], lastMessage);
    }
    return { status, stdout, stderr: status === 0 ? '' : 'boom' };
  };
  return { fn, calls };
}

function tempRootFor(t) {
  const dir = makeTempDir('review-host-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createHostRunner(claude): repo-read keeps the read-only tool allowlist; none passes no tools', async () => {
  const spawn = spawnStub({
    stdout: JSON.stringify({
      subtype: 'success',
      structured_output: { ok: true },
    }),
  });
  const runner = createHostRunner({
    host: 'claude',
    spawnFn: spawn.fn,
    platform: 'linux',
  });
  const read = await runner.run({
    prompt: 'p',
    schema: SCHEMA,
    access: 'repo-read',
    cwd: '/repo',
  });
  assert.deepEqual(read, { payload: { ok: true } });
  await runner.run({
    prompt: 'p',
    schema: SCHEMA,
    access: 'none',
  });
  const [readCall, noneCall] = spawn.calls;
  assert.equal(readCall.file, 'claude');
  assert.equal(readCall.options.cwd, '/repo');
  assert.deepEqual(readCall.args, [
    '--print',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(SCHEMA),
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    '--tools',
    'Read,Grep,Glob,Bash',
    '--allowedTools',
    'Read',
    'Grep',
    'Glob',
    'Bash(git show:*)',
    'Bash(git grep:*)',
    'Bash(git log:*)',
  ]);
  assert.ok(!readCall.args.includes('Edit'));
  assert.deepEqual(noneCall.args.slice(-2), ['--tools', '']);
  assert.equal(noneCall.options.cwd, os.tmpdir());
});

test('createHostRunner(codex): read-only exec with the strict schema; per-call files are removed', async (t) => {
  const tempRoot = tempRootFor(t);
  const spawn = spawnStub({ lastMessage: JSON.stringify({ ok: true }) });
  const runner = createHostRunner({
    host: 'codex',
    spawnFn: spawn.fn,
    tempRoot,
  });
  const out = await runner.run({
    prompt: 'verify',
    schema: SCHEMA,
    access: 'repo-read',
    cwd: tempRoot,
  });
  assert.deepEqual(out, { payload: { ok: true } });
  const [call] = spawn.calls;
  assert.equal(call.file, 'codex');
  assert.equal(call.args[0], 'exec');
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(call.args.includes('--ephemeral'));
  assert.ok(!call.args.includes('--skip-git-repo-check'));
  assert.deepEqual(call.schema, STRICT);
  assert.equal(call.options.cwd, tempRoot);
  assert.equal(call.options.input, 'verify');
  assert.deepEqual(fs.readdirSync(tempRoot), []);
});

test('createHostRunner(codex): no repository access runs outside the repo', async (t) => {
  const tempRoot = tempRootFor(t);
  const spawn = spawnStub({ lastMessage: JSON.stringify({ ok: true }) });
  const runner = createHostRunner({
    host: 'codex',
    spawnFn: spawn.fn,
    tempRoot,
  });
  await runner.run({
    prompt: 'p',
    schema: SCHEMA,
    access: 'none',
  });
  const [call] = spawn.calls;
  assert.ok(call.args.includes('--skip-git-repo-check'));
  assert.equal(call.options.cwd, os.tmpdir());
});

test('createHostRunner: a failed exit settles to an error naming the host CLI; a throw never escapes', async (t) => {
  const tempRoot = tempRootFor(t);
  const call = {
    prompt: 'p',
    schema: SCHEMA,
    access: 'none',
  };
  const codex = createHostRunner({
    host: 'codex',
    spawnFn: spawnStub({ status: 2 }).fn,
    tempRoot,
  });
  assert.match((await codex.run(call)).error, /^codex exec exited 2: boom/);
  const claude = createHostRunner({
    host: 'claude',
    spawnFn: spawnStub({ status: 1 }).fn,
  });
  assert.match(
    (await claude.run(call)).error,
    /^claude --print exited 1: boom/,
  );
  const throwing = createHostRunner({
    host: 'claude',
    spawnFn: async () => {
      throw new Error('spawn failed');
    },
  });
  assert.deepEqual(await throwing.run(call), { error: 'spawn failed' });
});

test('createHostRunner: a clean exit that does not parse settles to a null payload', async () => {
  const runner = createHostRunner({
    host: 'claude',
    spawnFn: spawnStub({ stdout: 'not json' }).fn,
  });
  assert.deepEqual(
    await runner.run({
      prompt: 'p',
      schema: SCHEMA,
      access: 'none',
    }),
    { payload: null },
  );
});

test('createHostRunner: probe and missingReason are the host’s own', () => {
  const asked = [];
  const runner = createHostRunner({
    host: 'codex',
    probeFn: () => {
      asked.push('probe');
      return false;
    },
  });
  assert.equal(runner.probe(), false);
  assert.deepEqual(asked, ['probe']);
  assert.equal(runner.missingReason, 'codex CLI not found on PATH');
});

test('codex runs a strict schema: every property required, no extras, a lenient optional nullable', async (t) => {
  const lenient = {
    type: 'object',
    properties: {
      verdict: { enum: ['a', 'b'] },
      evidence: {
        type: ['object', 'null'],
        properties: { file: { type: 'string' }, line: { type: 'integer' } },
        required: ['file'],
      },
      list: {
        type: 'array',
        items: { type: 'object', properties: { n: { type: 'integer' } } },
      },
    },
    required: ['verdict', 'list'],
  };
  const spawn = spawnStub({ lastMessage: '{}' });
  const runner = createHostRunner({
    host: 'codex',
    spawnFn: spawn.fn,
    tempRoot: tempRootFor(t),
  });
  await runner.run({ prompt: 'p', schema: lenient, access: 'none' });
  assert.deepEqual(spawn.calls[0].schema, {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'evidence', 'list'],
    properties: {
      verdict: { enum: ['a', 'b'] },
      evidence: {
        type: ['object', 'null'],
        additionalProperties: false,
        required: ['file', 'line'],
        properties: {
          file: { type: 'string' },
          line: { type: ['integer', 'null'] },
        },
      },
      list: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['n'],
          properties: { n: { type: ['integer', 'null'] } },
        },
      },
    },
  });
});

test('withReviewHost: pins the resolved host without touching the caller’s opts', () => {
  const opts = { cwd: '/repo' };
  const pinned = withReviewHost(
    opts,
    chainOf({ name: 'llm-review', provider: { delegate: 'codex' } }),
  );
  assert.equal(pinned.reviewHost, 'codex');
  assert.equal(pinned.cwd, '/repo');
  assert.equal('reviewHost' in opts, false);
  assert.equal(
    resolveReviewHost({
      ...pinned,
      reviewProvider: chainOf({ name: 'code-review' }),
    }),
    'codex',
  );
});
