import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runGhUsageReport } from '../../.agents/scripts/gh-usage-report.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const SCRIPT = fileURLToPath(
  new URL('../../.agents/scripts/gh-usage-report.js', import.meta.url),
);

const call = (method, shape, over = {}) => ({
  method,
  shape,
  api: 'rest',
  multi: false,
  ok: 0,
  notModified: 0,
  refused: 0,
  error: 0,
  ...over,
});

const line = (ts, script, storyId, calls, host = 'local') => ({
  v: 1,
  ts,
  script,
  storyId,
  host,
  durationMs: 10,
  calls,
  limits: {},
});

const RECORDS = [
  line('2026-12-20T09:00:00.000Z', 'notify', null, [
    call('POST', 'issues', { ok: 2 }),
  ]),
  line('2026-12-23T09:10:00.000Z', 'single-story-close', 7, [
    call('GET', 'pulls', { ok: 40, error: 2, notModified: 9, refused: 5 }),
    call(null, 'pr view', { api: 'graphql', multi: true, ok: 3 }),
    call('GET', 'rate_limit', { ok: 6 }),
  ]),
  line(
    '2026-12-23T10:10:00.000Z',
    'notify',
    8,
    [
      call('POST', 'issues', { ok: 50 }),
      call(null, 'auth token', { api: 'none', ok: 4 }),
    ],
    'cloud',
  ),
];

function setup(records, { rotated = [], raw = '' } = {}) {
  const tempRoot = makeTempDir('gh-usage-report-');
  const ledger = path.join(tempRoot, 'gh-usage.ndjson');
  const text = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
  if (rotated.length > 0) fs.writeFileSync(`${ledger}.1`, text(rotated));
  if (records) fs.writeFileSync(ledger, text(records) + raw);
  let out = '';
  return {
    tempRoot,
    deps: {
      resolveConfigImpl: () => ({ project: { paths: { tempRoot } } }),
      stdout: { write: (s) => (out += s) },
    },
    out: () => out,
  };
}

const figures = (rows) =>
  rows.map((r) => [r.name, r.requests, r.refused, r.notModified]);

test('groups by command, endpoint and hour, largest first', async () => {
  const { deps } = setup(RECORDS.slice(1), { rotated: RECORDS.slice(0, 1) });
  const summary = await runGhUsageReport([], deps);
  assert.deepEqual(figures(summary.byCommand), [
    ['notify', 52, 0, 0],
    ['single-story-close', 45, 5, 9],
  ]);
  assert.deepEqual(figures(summary.byEndpoint), [
    ['POST issues', 52, 0, 0],
    ['GET pulls', 42, 5, 9],
    ['gh pr view', 3, 0, 0],
  ]);
  assert.deepEqual(figures(summary.byHour), [
    ['2026-12-23T10:00Z', 50, 0, 0],
    ['2026-12-23T09:00Z', 45, 5, 9],
    ['2026-12-20T09:00Z', 2, 0, 0],
  ]);
  assert.deepEqual(figures(summary.byHost), [
    ['cloud', 50, 0, 0],
    ['local', 47, 5, 9],
  ]);
});

test('estimates per Story from the commands that named one', async () => {
  const { deps } = setup(RECORDS);
  const { perStory } = await runGhUsageReport([], deps);
  assert.deepEqual(perStory, { stories: 2, requests: 95, average: 47.5 });
});

test('says its figures are a floor and marks rows that may hold more', async () => {
  const { deps, out } = setup(RECORDS);
  await runGhUsageReport([], deps);
  assert.match(out(), /^At least 97 GitHub requests by 3 commands/);
  assert.match(out(), /5 more refused by a limit, 9 not modified/);
  assert.match(out(), /Every figure is a floor/);
  assert.match(out(), /^command +requests +refused +not modified$/m);
  assert.match(out(), /^gh pr view +3\+ +0 +0$/m);
  assert.match(out(), /^single-story-close +45\+ +5 +9$/m);
  assert.match(out(), /^POST issues +52 +0 +0$/m);
  assert.match(out(), /about 47\.5, from 95 requests over 2 Stories/);
});

test('--json emits the same data as one object; --since filters it', async () => {
  const { deps, out } = setup(RECORDS);
  const summary = await runGhUsageReport(
    ['--json', '--since', '2026-12-23'],
    deps,
  );
  assert.deepEqual(JSON.parse(out()), summary);
  assert.equal(summary.floor, true);
  assert.equal(summary.commands, 2);
  assert.equal(summary.total.requests, 95);
  assert.equal(summary.total.graphql, 3);
});

test('skips a torn line', async () => {
  const { deps } = setup(RECORDS, { raw: '{"v":1,"calls":[{"meth\nnull\n' });
  assert.equal((await runGhUsageReport([], deps)).commands, 3);
});

test('rejects a malformed --since', async () => {
  const { deps } = setup(RECORDS);
  await assert.rejects(
    runGhUsageReport(['--since', 'yesterday'], deps),
    /YYYY-MM-DD/,
  );
});

function runCli(tempRoot, args) {
  const cwd = makeTempDir('gh-usage-report-project-');
  fs.writeFileSync(
    path.join(cwd, '.agentrc.json'),
    JSON.stringify({
      project: { paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot } },
      github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
    }),
  );
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, AP_AGENTRC_CWD: cwd },
  });
}

for (const [name, records] of [
  ['absent', null],
  ['empty', []],
]) {
  test(`exits 0 on an ${name} ledger and writes nothing`, () => {
    const { tempRoot } = setup(records);
    const before = fs.readdirSync(tempRoot);
    const text = runCli(tempRoot, []);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /no GitHub requests recorded/);
    const json = runCli(tempRoot, ['--json']);
    assert.equal(json.status, 0, json.stderr);
    const summary = JSON.parse(json.stdout);
    assert.equal(summary.commands, 0);
    assert.deepEqual(summary.byCommand, []);
    assert.equal(summary.perStory.average, null);
    assert.deepEqual(fs.readdirSync(tempRoot), before);
  });
}

test('--help prints usage and exits 0', () => {
  const run = spawnSync(process.execPath, [SCRIPT, '--help'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /gh-usage-report\.js \[--since/);
});
