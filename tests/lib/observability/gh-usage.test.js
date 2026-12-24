/**
 * What a command records about its own GitHub calls: every call on every
 * transport, words from a fixed list only, and one line however it ends.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describeGhCall } from '../../../.agents/scripts/lib/observability/gh-request-shape.js';
import { MAX_LEDGER_BYTES } from '../../../.agents/scripts/lib/observability/metrics-ledger.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const SCRIPTS = fileURLToPath(
  new URL('../../../.agents/scripts/', import.meta.url),
);
const moduleUrl = (rel) => pathToFileURL(path.join(SCRIPTS, rel)).href;

/**
 * What every driver starts with: a `gh` that logs each argv it is handed, on
 * each transport, and answers by the argv's last word.
 */
const PRELUDE = `
import { EventEmitter } from 'node:events';
import * as ghExec from '${moduleUrl('lib/gh-exec.js')}';
import { runChild } from '${moduleUrl('lib/feedback-loop/graduator-gh.js')}';
import { createRateLimiter } from '${moduleUrl('lib/gh-rate-limiter.js')}';
import { withTransientRetry } from '${moduleUrl('providers/github/errors.js')}';
const received = [];
const ANSWERS = {
  ok: { code: 0, stdout: '{}' },
  unchanged: { code: 1, stderr: 'gh: HTTP 304' },
  refused: { code: 1, stderr: 'gh: You have exceeded a secondary rate limit' },
  usedUp: { code: 1, stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' },
  flaky: { code: 1, stderr: 'gh: HTTP 502' },
};
const LIMITS = JSON.stringify({ resources: {
  core: { limit: 5000, remaining: 0, reset: Math.floor(Date.now() / 1000) + 600 },
} });
const answerTo = (cmd, args) => {
  received.push([cmd, ...args]);
  if (args.includes('rate_limit')) return { code: 0, stdout: LIMITS, stderr: '' };
  return { stdout: '', stderr: '', ...ANSWERS[args.at(-1).split('=').at(-1)] ?? ANSWERS.ok };
};
const spawnImpl = (cmd, args) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end() {} };
  const { code, stdout, stderr } = answerTo(cmd, args);
  queueMicrotask(() => {
    child.stdout.emit('data', stdout);
    child.stderr.emit('data', stderr);
    child.emit('close', code, null);
  });
  return child;
};
const runner = (cmd, args) => {
  const { code, ...rest } = answerTo(cmd, args);
  return { status: code, ...rest };
};
const throwing = (cmd, args) => {
  const { code, ...rest } = answerTo(cmd, args);
  if (code) throw Object.assign(new Error('Command failed'), { status: code, ...rest });
  return rest.stdout;
};
const limiter = () => createRateLimiter({ filePath: () => null });
const call = (jq, path = 'repos/acme/app/issues/7') => ['api', path, '--jq=' + jq];
`;

function makeProject(tempRoot) {
  const cwd = makeTempDir('gh-usage-');
  const root = tempRoot ?? path.join(cwd, 'temp');
  fs.writeFileSync(
    path.join(cwd, '.agentrc.json'),
    JSON.stringify({
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: root },
      },
      github: { owner: 'acme', repo: 'app', operatorHandle: '@octo' },
    }),
  );
  return { cwd, ledger: path.join(root, 'gh-usage.ndjson') };
}

function runNode({ cwd, args, env = {} }) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      AP_AGENTRC_CWD: cwd,
      GITHUB_TOKEN: 'fake',
      GH_TOKEN: 'fake',
      CLAUDE_CODE_REMOTE: '',
      ...env,
    },
  });
}

/** Run one throwaway command; `body` is its script. */
function runDriver(body, { project = makeProject(), argv = [], env } = {}) {
  const script = path.join(project.cwd, 'driver.mjs');
  fs.writeFileSync(script, `${PRELUDE}\n${body}\n`);
  const run = runNode({ cwd: project.cwd, args: [script, ...argv], env });
  return { ...run, lines: readLines(project.ledger), ...project };
}

function readLines(ledger) {
  if (!fs.existsSync(ledger)) return [];
  return fs.readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
}

const RESULTS = ['ok', 'notModified', 'refused', 'error'];

/** Shape → its non-zero results. */
function resultsByShape({ calls }) {
  return Object.fromEntries(
    calls.map((c) => [
      c.shape,
      Object.fromEntries(RESULTS.flatMap((r) => (c[r] ? [[r, c[r]]] : []))),
    ]),
  );
}

const countOf = ({ calls }) =>
  calls.flatMap((c) => RESULTS.map((r) => c[r])).reduce((a, b) => a + b, 0);

/** Print what the fake `gh` received, for the test to compare. */
const REPORT = `console.log(JSON.stringify(received));`;

describe('the ledger line', () => {
  const TRANSPORTS = {
    'exec, retries included': {
      body: `
const gh = ghExec.createGh(undefined, { spawnImpl, limiter: limiter() });
await gh.api({ endpoint: 'repos/acme/app/issues/7' });
await ghExec.exec({ args: call('unchanged'), spawnImpl, limiter: limiter() });
await ghExec.exec({ args: call('refused'), spawnImpl, limiter: limiter() }).catch(() => {});
await withTransientRetry(
  () => ghExec.exec({ args: call('flaky'), spawnImpl, limiter: limiter() }),
  { maxAttempts: 3, sleep: async () => {} },
).catch(() => {});`,
      expected: { ok: 1, notModified: 1, refused: 1, error: 3 },
    },
    'the synchronous runGh': {
      body: `
ghExec.runGh(call('ok'), { limiter: limiter() }, runner);
ghExec.runGh(call('unchanged'), { limiter: limiter() }, runner);
ghExec.runGh(call('refused'), { limiter: limiter() }, runner);
ghExec.runGh(call('flaky'), { limiter: limiter() }, runner);`,
      expected: { ok: 1, notModified: 1, refused: 1, error: 1 },
    },
    'runGh with a throwing runner': {
      body: `
ghExec.runGhOrThrow(call('ok'), { limiter: limiter() }, throwing);
for (const how of ['unchanged', 'refused', 'flaky']) {
  try { ghExec.runGhOrThrow(call(how), { limiter: limiter() }, throwing); } catch {}
}`,
      expected: { ok: 1, notModified: 1, refused: 1, error: 1 },
    },
    'runGh with an asynchronous runner': {
      body: `
const later = async (cmd, args) => runner(cmd, args);
await ghExec.runGh(call('ok'), { limiter: limiter() }, later);
await ghExec.runGh(call('refused'), { limiter: limiter() }, later);
await ghExec.runGh(call('flaky'), { limiter: limiter() },
  async (cmd, args) => throwing(cmd, args)).catch(() => {});`,
      expected: { ok: 1, refused: 1, error: 1 },
    },
    'the feedback loop': {
      body: `
for (const how of ['ok', 'unchanged', 'refused', 'flaky']) {
  await runChild({ cmd: 'gh', args: call(how), spawnImpl, limiter: limiter() });
}`,
      expected: { ok: 1, notModified: 1, refused: 1, error: 1 },
    },
  };

  for (const [name, { body, expected }] of Object.entries(TRANSPORTS)) {
    it(`counts every call the fake gh received: ${name}`, () => {
      const run = runDriver(`${body}\n${REPORT}`);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.lines.length, 1);
      const [line] = run.lines;
      assert.equal(countOf(line), JSON.parse(run.stdout).length);
      const seen = resultsByShape(line)['repos/{owner}/{repo}/issues/{number}'];
      assert.deepEqual(seen, expected);
    });
  }

  it('adds up all transports, and the free limit read a refusal makes', () => {
    const run = runDriver(`
await ghExec.exec({ args: call('usedUp'), spawnImpl, limiter: limiter() }).catch(() => {});
ghExec.runGh(call('usedUp'), { limiter: limiter() }, runner);
await runChild({ cmd: 'gh', args: call('usedUp'), spawnImpl, limiter: limiter() });
${REPORT}`);
    assert.equal(run.lines.length, 1, run.stderr);
    assert.equal(countOf(run.lines[0]), JSON.parse(run.stdout).length);
    assert.deepEqual(resultsByShape(run.lines[0]), {
      'repos/{owner}/{repo}/issues/{number}': { refused: 3 },
      rate_limit: { ok: 3 },
    });
    assert.deepEqual(run.lines[0].limits, {
      core: { limit: 5000, remaining: 0 },
    });
  });

  it('leaves out a request held back by a known limit: gh never ran', () => {
    const run = runDriver(`
const shared = limiter();
for (let i = 0; i < 3; i += 1) {
  ghExec.runGh(call('usedUp'), { limiter: shared }, runner);
}
await ghExec.exec({ args: call('ok'), spawnImpl, limiter: shared }).catch(() => {});
await runChild({ cmd: 'gh', args: call('ok'), spawnImpl, limiter: shared });
${REPORT}`);
    assert.equal(JSON.parse(run.stdout).length, 2);
    assert.deepEqual(resultsByShape(run.lines[0]), {
      'repos/{owner}/{repo}/issues/{number}': { refused: 1 },
      rate_limit: { ok: 1 },
    });
  });

  it('does not count a git command of the feedback loop', () => {
    const run = runDriver(`
await runChild({ cmd: 'git', args: ['cat-file', '-e', 'main:x'], spawnImpl });
await runChild({ cmd: 'gh', args: call('ok'), spawnImpl, limiter: limiter() });
${REPORT}`);
    assert.equal(JSON.parse(run.stdout).length, 2);
    assert.equal(countOf(run.lines[0]), 1);
  });

  it('is not written by a command that called no gh', () => {
    const run = runDriver(
      `await runChild({ cmd: 'git', args: ['status'], spawnImpl });`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.lines, []);
  });

  it('counts the GraphQL requests sent without gh', () => {
    const run = runDriver(`
const { resolveOrCreateProject } = await import('${moduleUrl('providers/github/projects-v2-graphql.js')}');
let sent = 0;
const headers = new Headers({
  'x-ratelimit-resource': 'graphql',
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4321',
});
const fetchImpl = async () => {
  sent += 1;
  return new Response(JSON.stringify({ data: { user: { projectV2: { id: 'P' } } } }), { headers });
};
await resolveOrCreateProject({
  fetchImpl, token: 't', projectNumber: 1, projectOwner: 'acme', state: {},
  limiter: limiter(),
}).catch(() => {});
console.log(sent);`);
    const sent = Number(run.stdout);
    assert.ok(sent > 0, run.stderr);
    const graphql = run.lines[0].calls.find((c) => c.shape === 'graphql');
    assert.equal(graphql.ok, sent);
    assert.equal(graphql.method, 'POST');
    assert.deepEqual(run.lines[0].limits.graphql, {
      limit: 5000,
      remaining: 4321,
    });
  });

  it('keeps the last limit figures the headers of an answer carried', () => {
    const run = runDriver(`
const answers = [4999, 4998].map((left) => [
  'HTTP/2.0 200 OK', 'X-Ratelimit-Limit: 5000', 'X-Ratelimit-Remaining: ' + left,
  'X-Ratelimit-Resource: core', '', 'X-Ratelimit-Remaining: 1',
].join('\\r\\n'));
for (const stdout of answers) {
  ghExec.runGh(['api', 'user', '--include'], { limiter: limiter() },
    () => ({ status: 0, stdout, stderr: '' }));
}
ghExec.runGh(['api', 'user'], { limiter: limiter() },
  () => ({ status: 0, stdout: 'X-Ratelimit-Limit: 1\\n\\n', stderr: '' }));`);
    assert.deepEqual(run.lines[0].limits, {
      core: { limit: 5000, remaining: 4998 },
    });
  });

  it('says when, where and for which Story it ran, and names no foreign script', () => {
    const run = runDriver(`ghExec.runGh(call('ok'), {}, runner);`, {
      argv: ['--story', '7', 'secret-branch'],
      env: { CLAUDE_CODE_REMOTE: 'true' },
    });
    const [line] = run.lines;
    assert.equal(line.storyId, 7);
    assert.equal(line.host, 'cloud');
    assert.equal(line.script, 'other');
    assert.ok(Math.abs(Date.parse(line.ts) - Date.now()) < 120_000);
    assert.ok(line.durationMs > 0);
    assert.doesNotMatch(JSON.stringify(line), /secret|acme|driver/);
  });

  it('rotates a full ledger to one older generation', () => {
    const project = makeProject();
    fs.mkdirSync(path.dirname(project.ledger), { recursive: true });
    fs.writeFileSync(project.ledger, 'x'.repeat(MAX_LEDGER_BYTES));
    const run = runDriver(`ghExec.runGh(call('ok'), {}, runner);`, { project });
    assert.equal(run.lines.length, 1);
    assert.equal(fs.statSync(`${project.ledger}.1`).size, MAX_LEDGER_BYTES);
  });
});

describe('every way a command ends', () => {
  const ONE_CALL = `ghExec.runGh(call('ok'), { limiter: limiter() }, runner);`;
  const ENDINGS = {
    returning: ['', 0],
    'process.exit()': ['process.exit(3);', 3],
    'process.exitCode': ['process.exitCode = 4;', 4],
    'an uncaught error': ["throw new Error('boom');", 1],
    'an unhandled rejection': ["Promise.reject(new Error('boom'));", 1],
    'a call still in flight': [
      `ghExec.exec({ args: call('ok'), limiter: limiter(),
  spawnImpl: () => Object.assign(new EventEmitter(), {}) });
process.exit(0);`,
      0,
    ],
  };
  for (const [name, [ending, code]] of Object.entries(ENDINGS)) {
    it(`writes one line: ${name}`, () => {
      const run = runDriver(`${ONE_CALL}\n${ending}`);
      assert.equal(run.status, code, run.stderr);
      assert.equal(run.lines.length, 1);
      const expected = name === 'a call still in flight' ? 2 : 1;
      assert.equal(countOf(run.lines[0]), expected);
    });

    it(`ends the same with an unwritable ledger: ${name}`, () => {
      const file = path.join(makeTempDir('gh-usage-file-'), 'not-a-dir');
      fs.writeFileSync(file, '');
      const body = `${ONE_CALL}\nconsole.log('out');\n${ending}`;
      const project = makeProject(path.join(file, 'temp'));
      const broken = runDriver(body, { project });
      const fine = runDriver(body);
      // By name: a stack trace percent-encodes the rest of a Windows path.
      const plain = (text, { cwd }) => text.replaceAll(path.basename(cwd), '');
      assert.equal(broken.status, fine.status);
      assert.equal(broken.stdout, fine.stdout);
      assert.equal(plain(broken.stderr, broken), plain(fine.stderr, fine));
      assert.deepEqual(broken.lines, []);
      assert.equal(fine.lines.length, 1);
    });
  }
});

describe('real commands', {
  skip: process.platform === 'win32' && 'the fake gh is a shebang script',
}, () => {
  let bin;
  before(() => {
    bin = makeTempDir('gh-usage-bin-');
    fs.writeFileSync(
      path.join(bin, 'gh'),
      `#!${process.execPath}\nconsole.log('[]');\n`,
      { mode: 0o755 },
    );
  });

  function run(script, args, project = makeProject()) {
    const result = runNode({
      cwd: project.cwd,
      args: [path.join(SCRIPTS, script), ...args],
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });
    return { ...result, lines: readLines(project.ledger) };
  }

  const TOTAL =
    /^\[single-story-close\] GitHub requests: at least (\d+) \(\d+ REST, \d+ GraphQL\); \d+ refused by a limit, \d+ not modified$/;
  const totals = ({ stderr }) =>
    stderr.split('\n').filter((line) => line.includes('GitHub requests:'));

  it('close prints its own total once on stderr, and only its envelope on stdout', () => {
    const closed = run('single-story-close.js', ['--story', '7']);
    assert.equal(closed.status, 1, closed.stderr);
    assert.equal(totals(closed).length, 1, closed.stderr);
    const [, requests] = TOTAL.exec(totals(closed)[0]);
    assert.equal(closed.lines.length, 1);
    assert.equal(closed.lines[0].script, 'single-story-close');
    assert.equal(closed.lines[0].storyId, 7);
    assert.equal(Number(requests), countOf(closed.lines[0]));
    assert.ok(Number(requests) > 0);
    const [open, envelope, close, ...after] = closed.stdout.trim().split('\n');
    assert.match(open, /^--- .* ---$/);
    assert.equal(JSON.parse(envelope).kind, 'story-deliver-terminal');
    assert.match(close, /^--- .* ---$/);
    assert.deepEqual(after, []);
  });

  it('close still prints its total when it stops on its arguments', () => {
    const closed = run('single-story-close.js', []);
    assert.equal(totals(closed).length, 1);
    assert.match(totals(closed)[0], TOTAL);
    assert.equal(closed.stdout, '');
  });

  it('close ends the same with an unwritable ledger', () => {
    const file = path.join(makeTempDir('gh-usage-file-'), 'not-a-dir');
    fs.writeFileSync(file, '');
    const project = makeProject(path.join(file, 'temp'));
    const closed = run('single-story-close.js', [], project);
    assert.equal(closed.status, 1);
    assert.equal(closed.stdout, '');
    assert.doesNotMatch(closed.stderr, /ledger|ENOTDIR|EEXIST/);
  });
});

describe('a recorded shape identifies nobody', () => {
  const shape = (...args) => describeGhCall(args).shape;
  const repo = 'repos/{owner}/{repo}';

  it('keeps the fixed words of a route and replaces what they name', () => {
    const sha = 'a'.repeat(40);
    for (const [endpoint, expected] of [
      ['repos/acme/app/issues/6428', `${repo}/issues/{number}`],
      ['/repos/acme/app/issues?labels=secret&q=text', `${repo}/issues`],
      [
        `repos/acme/app/commits/${sha}/check-runs`,
        `${repo}/commits/{ref}/check-runs`,
      ],
      ['repos/acme/app/labels/type%3A%3Astory', `${repo}/labels/{label}`],
      ['repos/acme/app/branches/feat%2Fx', `${repo}/branches/{branch}`],
      [
        'repos/acme/app/git/refs/heads/feat/x',
        `${repo}/git/refs/heads/{branch}/{other}`,
      ],
      ['repos/acme/app/issues/comments/99', `${repo}/issues/comments/{id}`],
      ['search/issues?q=repo:acme/app+secret', 'search/issues'],
      ['users/octocat', 'users/{login}'],
      ['orgs/acme/teams/secret', 'orgs/{org}/{other}'],
      ['repos/{owner}/{repo}/pulls/5/merge', `${repo}/pulls/{number}/merge`],
      [
        'https://api.github.com/repos/acme/app/pulls/5?x=1#secret',
        `${repo}/pulls/{number}`,
      ],
      ['https://ghe.acme.test/api/v3/repos/acme/app', repo],
      ['https://acme.test/secret/path', '{other}'],
      ['secret', '{other}'],
      ['', '{other}'],
    ]) {
      assert.equal(shape('api', endpoint), expected, endpoint);
    }
  });

  it('replaces a value that is itself a listed word', () => {
    for (const [endpoint, expected] of [
      ['repos/issues/pulls/labels/issues', `${repo}/labels/{label}`],
      ['repos/graphql/search', repo],
      ['repos/acme/app/branches/labels', `${repo}/branches/{branch}`],
      [
        'repos/acme/app/git/refs/heads/labels/issues',
        `${repo}/git/refs/heads/{branch}/{other}`,
      ],
      [
        'repos/acme/app/branches/issues/pulls',
        `${repo}/branches/{branch}/{other}`,
      ],
      [
        'repos/acme/app/contents/actions/runs',
        `${repo}/contents/{path}/{other}`,
      ],
      [
        'repos/acme/app/issues/7/labels/comments',
        `${repo}/issues/{number}/labels/{label}`,
      ],
      ['users/repos', 'users/{login}'],
      ['repos/acme/app/Secret/labels', `${repo}/{other}`],
    ]) {
      assert.equal(shape('api', endpoint), expected, endpoint);
    }
  });

  it('reads past flag values, wherever the endpoint stands', () => {
    const calls = [
      ['-X', 'PATCH', '-f', 'title=secret', 'repos/acme/app/issues/7'],
      ['--method=PATCH', 'repos/acme/app/issues/7', '-F', 'body=@secret'],
      ['-XPATCH', '-H', 'X-Secret: secret', 'repos/acme/app/issues/7'],
      ['-iX', 'patch', '--jq', '.secret', 'repos/acme/app/issues/7'],
      ['--input', '-', '-X=PATCH', 'repos/acme/app/issues/7', 'secret'],
      [
        '--raw-field',
        'x=secret',
        '--method',
        'PATCH',
        'repos/acme/app/issues/7',
      ],
    ];
    for (const args of calls) {
      assert.deepEqual(
        describeGhCall(['api', ...args]),
        {
          method: 'PATCH',
          shape: `${repo}/issues/{number}`,
          api: 'rest',
          multi: false,
        },
        args.join(' '),
      );
    }
  });

  it('knows the method gh picks, and records no unknown one', () => {
    const method = (...args) => describeGhCall(['api', 'user', ...args]).method;
    assert.equal(method(), 'GET');
    assert.equal(method('-f', 'a=b'), 'POST');
    assert.equal(method('--input', '-'), 'POST');
    assert.equal(method('-X', 'GET', '-f', 'a=b'), 'GET');
    assert.equal(method('-X', 'SECRET'), 'OTHER');
  });

  it('records only the command and subcommand of any other gh command', () => {
    for (const [args, expected] of [
      [['pr', 'view', '6428', '--repo', 'acme/app'], 'pr view'],
      [
        ['issue', 'list', '--label', 'secret', '--search', 'secret'],
        'issue list',
      ],
      [['label', 'create', 'list'], 'label create'],
      [
        ['search', 'issues', 'secret text', '--repo', 'acme/app'],
        'search issues',
      ],
      [['pr', '--repo', 'acme/app', 'view'], 'pr {subcommand}'],
      [['pr', 'secret-branch'], 'pr {subcommand}'],
      [['secret-alias', 'view'], '{command}'],
      [['constructor', 'toString'], '{command}'],
      [['--repo', 'acme/app'], '{command}'],
      [['--version'], 'version'],
    ]) {
      const call = describeGhCall(args);
      assert.equal(call.shape, expected);
      assert.equal(call.method, null);
    }
  });

  it('says which API a call uses and whether it may send several requests', () => {
    const facts = (...args) => {
      const { api, multi } = describeGhCall(args);
      return [api, multi];
    };
    assert.deepEqual(facts('api', 'graphql', '-f', 'query=x'), [
      'graphql',
      false,
    ]);
    assert.deepEqual(facts('api', 'user', '--paginate'), ['rest', true]);
    assert.deepEqual(facts('api', 'user', '-f', '--paginate'), ['rest', false]);
    assert.deepEqual(facts('pr', 'view', '5'), ['graphql', true]);
    assert.deepEqual(facts('run', 'list'), ['rest', true]);
    assert.deepEqual(facts('auth', 'token'), ['none', false]);
  });
});
