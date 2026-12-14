/**
 * Unit tests for the class sweep. Every claude call goes through the injected
 * spawn seam; the diff read goes through `gitSpawnFn`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';

import { sweepClasses } from '../../../../.agents/scripts/lib/orchestration/review-providers/class-sweep.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const DIFF =
  'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n';

const envelope = (payload) => ({
  status: 0,
  stdout: JSON.stringify({ subtype: 'success', structured_output: payload }),
  stderr: '',
});

/** A spawn stub answering each call from `answers` in turn (last repeats). */
function spawnStub(answers) {
  const calls = [];
  const fn = async (file, args, options) => {
    calls.push({ file, args, options });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fn, calls };
}

const gitSpawnFn = (_cwd, verb) => ({
  status: 0,
  stdout: verb === 'diff' ? DIFF : '',
  stderr: '',
});

const critical = (title, extra = {}) => ({
  severity: 'critical',
  title,
  body: `${title} body`,
  file: 'src/a.js',
  line: 2,
  class: title.toLowerCase().replace(/\s+/g, '-'),
  ...extra,
});

function sweep(findings, answers, { opts = {}, config, input = {} } = {}) {
  const spawn = spawnStub(answers);
  const out = sweepClasses({
    findings,
    reviewInput: { baseRef: 'origin/main', headRef: 'HEAD1', ...input },
    opts: {
      cwd: '/repo',
      gitSpawnFn,
      verifier: { spawnFn: spawn.fn, probeFn: () => true, platform: 'linux' },
      ...opts,
    },
    config,
  });
  return out.then((result) => ({ ...result, calls: spawn.calls }));
}

test('AC-1: swept locations join the finding as instances, deduplicated and marked swept', async () => {
  const out = await sweep(
    [critical('Null deref')],
    [
      envelope({
        sweeps: [
          {
            finding: 0,
            locations: [
              { file: 'src/a.js', line: 2 },
              { file: 'src/b.js', line: 7 },
              { file: 'src/b.js', line: 7 },
              { file: 'src/c.js' },
              { line: 4 },
            ],
          },
        ],
      }),
    ],
  );
  assert.equal(out.calls.length, 1);
  assert.deepEqual(out.findings[0].instances, [
    { file: 'src/a.js', line: 2 },
    { file: 'src/b.js', line: 7, swept: true },
    { file: 'src/c.js', swept: true },
  ]);
  assert.equal(out.findings[0].severity, 'critical');
  assert.deepEqual(out.degradations, []);
  const prompt = out.calls[0].options.input;
  assert.match(prompt, /every OTHER location/);
  assert.match(prompt, /"class": "null-deref"/);
  assert.match(prompt, /<diff>\ndiff --git a\/src\/a\.js/);
});

test('AC-1: a chunked diff is swept with one call per chunk, locations merged', async () => {
  const big = [
    `diff --git a/src/a.js b/src/a.js\n+${'a'.repeat(60)}\n`,
    `diff --git a/src/b.js b/src/b.js\n+${'b'.repeat(60)}\n`,
  ].join('');
  const out = await sweep(
    [critical('Null deref')],
    [
      envelope({
        sweeps: [{ finding: 0, locations: [{ file: 'src/a.js', line: 9 }] }],
      }),
      envelope({
        sweeps: [{ finding: 0, locations: [{ file: 'src/b.js', line: 1 }] }],
      }),
    ],
    {
      input: { maxChunkChars: 100 },
      opts: {
        gitSpawnFn: (_cwd, verb) => ({
          status: 0,
          stdout: verb === 'diff' ? big : '',
          stderr: '',
        }),
      },
    },
  );
  assert.equal(out.calls.length, 2);
  assert.match(out.calls[0].options.input, /chunk 1 of 2/);
  assert.deepEqual(
    out.findings[0].instances.map((i) => i.file),
    ['src/a.js', 'src/a.js', 'src/b.js'],
  );
});

test('AC-2: a sweep that errors, times out, throws or does not parse leaves the finding unchanged and degrades', async () => {
  for (const answer of [
    { status: 1, stdout: '', stderr: 'boom' },
    { status: null, stdout: '', stderr: 'spawnSync claude ETIMEDOUT' },
    new Error('spawn failed'),
    { status: 0, stdout: 'not json', stderr: '' },
  ]) {
    const finding = critical('Null deref');
    const out = await sweep([finding], [answer]);
    assert.equal(out.findings[0], finding);
    assert.equal(out.degradations.length, 1);
    assert.equal(out.degradations[0].tool, 'class-sweep');
    assert.equal(out.degradations[0].gate, 'codeReview');
    assert.match(out.degradations[0].reason, /"Null deref" not swept/);
  }
});

test('AC-2: a missing CLI or an unreadable diff spawns nothing and degrades', async () => {
  const missing = await sweep([critical('Bug')], [envelope({ sweeps: [] })], {
    opts: {
      verifier: { probeFn: () => false },
    },
  });
  assert.equal(missing.calls.length, 0);
  assert.match(missing.degradations[0].reason, /claude CLI not found/);
  const unread = await sweep([critical('Bug')], [envelope({ sweeps: [] })], {
    opts: {
      gitSpawnFn: () => ({ status: 128, stdout: '', stderr: 'bad ref' }),
    },
  });
  assert.equal(unread.calls.length, 0);
  assert.match(unread.degradations[0].reason, /git diff .* failed/);
});

test('AC-2: a sweep never lowers a severity or removes an instance', async () => {
  const finding = critical('Bug', {
    instances: [
      { file: 'src/a.js', line: 2 },
      { file: 'src/z.js', line: 3 },
    ],
  });
  const out = await sweep(
    [finding],
    [
      envelope({
        sweeps: [{ finding: 0, locations: [], severity: 'suggestion' }],
      }),
    ],
  );
  assert.equal(out.findings[0].severity, 'critical');
  assert.deepEqual(out.findings[0].instances, finding.instances);
});

test('AC-3: at most three distinct classes are swept, in finding order', async () => {
  const findings = [
    critical('One'),
    critical('One', { title: 'One again' }),
    critical('Two'),
    critical('Three'),
    critical('Four'),
  ];
  const out = await sweep(findings, [envelope({ sweeps: [] })]);
  assert.equal(out.calls.length, 1);
  const prompt = out.calls[0].options.input;
  for (const title of ['One', 'One again', 'Two', 'Three']) {
    assert.match(prompt, new RegExp(`"title": "${title}"`));
  }
  assert.doesNotMatch(prompt, /"title": "Four"/);
});

test('AC-3: only CRITICALs still blocking are swept', async () => {
  const out = await sweep(
    [
      critical('Refuted', { severity: 'suggestion', unverified: 'guarded' }),
      critical('Ungrounded', { ungrounded: 'no such path' }),
      { severity: 'high', title: 'High', body: 'h' },
    ],
    [envelope({ sweeps: [] })],
  );
  assert.equal(out.calls.length, 0);
  assert.deepEqual(out.degradations, []);
});

test('AC-3: a checker-backed family is not swept once its checker is installed', async () => {
  const config = {
    delivery: {
      handoff: {
        firstChecks: [
          { cmd: 'node', args: ['.agents/scripts/check-comment-citations.js'] },
        ],
      },
    },
  };
  const cites = critical('Cites', { class: 'comment-cites-ticket' });
  const backed = await sweep([cites], [envelope({ sweeps: [] })], { config });
  assert.equal(backed.calls.length, 0);
  const unbacked = await sweep([cites], [envelope({ sweeps: [] })]);
  assert.equal(unbacked.calls.length, 1);
});

test('AC-3: a review with an injected provider and no verifier seam gets no sweep', async () => {
  const out = await sweep([critical('Bug')], [envelope({ sweeps: [] })], {
    opts: {
      reviewProvider: { runReview: async () => [] },
      verifier: undefined,
    },
  });
  assert.equal(out.calls.length, 0);
  assert.deepEqual(out.degradations, []);
});

/** A codex spawn stub writing `payload` to each call's `-o` file. */
function codexStub(payload) {
  const calls = [];
  const fn = async (file, args, options) => {
    const schemaPath = args[args.indexOf('--output-schema') + 1];
    calls.push({
      file,
      args,
      options,
      schema: JSON.parse(fs.readFileSync(schemaPath, 'utf8')),
    });
    fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(payload));
    return { status: 0, stdout: '', stderr: '' };
  };
  return { fn, calls };
}

function codexSweep(t, stub, probeFn = () => true) {
  const tempRoot = makeTempDir('sweep-codex-');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  return sweepClasses({
    findings: [critical('Null deref')],
    reviewInput: { baseRef: 'origin/main', headRef: 'HEAD1' },
    opts: {
      cwd: '/repo',
      gitSpawnFn,
      reviewHost: 'codex',
      verifier: { spawnFn: stub.fn, probeFn, tempRoot },
    },
  });
}

test('codex host: the sweep runs codex exec outside the repo with a strict schema, never claude', async (t) => {
  const stub = codexStub({
    sweeps: [
      {
        finding: 0,
        locations: [
          { file: 'src/b.js', line: 7 },
          { file: 'src/c.js', line: null },
        ],
      },
    ],
  });
  const out = await codexSweep(t, stub);
  assert.deepEqual(
    stub.calls.map((c) => c.file),
    ['codex'],
  );
  const [call] = stub.calls;
  assert.ok(call.args.includes('--skip-git-repo-check'));
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(call.options.cwd, os.tmpdir());
  const location =
    call.schema.properties.sweeps.items.properties.locations.items;
  assert.equal(location.additionalProperties, false);
  assert.deepEqual(location.required, ['file', 'line']);
  assert.deepEqual(
    out.findings[0].instances.filter((i) => i.swept),
    [
      { file: 'src/b.js', line: 7, swept: true },
      { file: 'src/c.js', swept: true },
    ],
  );
});

test('codex host: a missing codex CLI sweeps nothing, spawns nothing, and names codex', async (t) => {
  const stub = codexStub({ sweeps: [] });
  const out = await codexSweep(t, stub, () => false);
  assert.equal(stub.calls.length, 0);
  assert.equal(out.findings[0].instances, undefined);
  assert.match(out.degradations[0].reason, /codex CLI not found on PATH/);
});
