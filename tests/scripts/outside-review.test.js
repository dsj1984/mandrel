import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  parseAuditReport,
  readSeverityTally,
} from '../../.agents/scripts/lib/audit-to-stories/parse-audit-md.js';
import { crossCheckReports } from '../../.agents/scripts/lib/audit-to-stories/report-cross-check.js';
import { walkFiles } from '../../.agents/scripts/lib/util/paths.js';
import { runCli } from '../../.agents/scripts/outside-review.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../fixtures/git-fixture.js';
import {
  chatReply,
  fakeFetch,
  fakeTerminal,
  finding,
  forbiddenFetch,
  response,
  TEST_KEY,
} from '../helpers/outside-review.js';

const SCRIPT = fileURLToPath(
  new URL('../../.agents/scripts/outside-review.js', import.meta.url),
);
const REPORT = path.join(
  'temp',
  'audits',
  'audit-results',
  'audit-outside-results.md',
);
const OUTSIDE = path.join('temp', 'audits', 'outside');

const FILES = {
  '.gitignore': 'temp/\n',
  'package.json': '{"name":"fixture"}\n',
  'src/a.js': 'export function add(a, b) {\n  return a + b;\n}\n',
  'src/a.test.js': "import { add } from './a.js';\nadd(1, 2);\n",
  'src/b.js': 'export const b = 2;\n',
};

let template;
before(() => {
  template = makeGitTemplate({ prefix: 'outside-review-', files: FILES });
});

/** A repo copy with `files` added and staged (staging is enough to track). */
function repoWith(files = {}) {
  const root = copyGitRepo(template);
  writeFiles(root, files);
  runGit(root, 'add', '-A');
  return root;
}

async function run(
  root,
  argv,
  { queue, env = { OPENAI_API_KEY: TEST_KEY } } = {},
) {
  const net = queue ? fakeFetch(queue) : forbiddenFetch();
  let stdout = '';
  let stderr = '';
  const code = await runCli({
    argv,
    cwd: root,
    env,
    fetchImpl: net.fetchImpl,
    sleep: async () => {},
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s) },
  });
  return { code, stdout, stderr, calls: net.calls };
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const runDirs = (root) =>
  fs.existsSync(path.join(root, OUTSIDE))
    ? fs
        .readdirSync(path.join(root, OUTSIDE))
        .filter((name) => name !== 'last-answers.json')
        .sort()
    : [];
const artifact = (root, name) =>
  read(root, path.join(OUTSIDE, runDirs(root).at(-1), name));

/** The key must be in nothing the run printed or wrote. */
function assertKeyAbsent(root, result) {
  assert.ok(!result.stdout.includes(TEST_KEY), 'key in stdout');
  assert.ok(!result.stderr.includes(TEST_KEY), 'key in stderr');
  for (const file of walkFiles(path.join(root, 'temp'))) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes(TEST_KEY), file);
  }
}

function parseReport(root) {
  const markdown = read(root, REPORT);
  const findings = parseAuditReport({ markdown, sourceReport: REPORT });
  const { failures } = crossCheckReports({
    reports: [{ sourceReport: REPORT, markdown }],
    findings,
  });
  return { markdown, findings, failures };
}

describe('outside-review dry run', () => {
  it('makes no network call, writes skeleton and manifest, and exits 0', async () => {
    const root = repoWith();
    const result = await run(root, ['--provider', 'openai']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls, []);
    assert.match(result.stdout, /dry run: nothing was sent/);
    assert.match(result.stdout, /files: 5\n/);
    assert.match(result.stdout, /bytes: \d+\n/);
    assert.match(result.stdout, /token estimate: \d+\n/);
    assert.match(result.stdout, /calls: 1\n/);
    assert.match(result.stdout, /destination: api\.openai\.com\n/);
    assert.match(
      artifact(root, 'skeleton.md'),
      /- L1: export function add\(a, b\)/,
    );
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.mode, 'quick');
    assert.equal(manifest.provider.host, 'api.openai.com');
    assert.equal(manifest.fileCount, 5);
    assert.ok(!fs.existsSync(path.join(root, REPORT)));
    assertKeyAbsent(root, result);
  });

  it('counts the challenge call and needs no key', async () => {
    const root = repoWith();
    const result = await run(
      root,
      ['--provider', 'openai', '--challenge-provider', 'gemini'],
      { env: {} },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /calls: 2\n/);
    assert.match(
      result.stdout,
      /destination: api\.openai\.com, generativelanguage\.googleapis\.com\n/,
    );
  });
});

describe('outside-review dry run of a partitioned mode', () => {
  it('prints the plan for standard and makes no request', async () => {
    const root = repoWith();
    const result = await run(root, [
      '--provider',
      'openai',
      '--mode',
      'standard',
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls, []);
    assert.match(result.stdout, /dry run: nothing was sent/);
    assert.match(
      result.stdout,
      / {2}partitions: 1 \(5 files, \d+ source tokens\)\n/,
    );
    assert.match(
      result.stdout,
      / {2}not reviewed: 0 files too large for a partition\n/,
    );
    assert.match(result.stdout, / {2}ledger calls: openai 1\n/);
    assert.match(result.stdout, / {2}reviewer calls: openai 1\n/);
    assert.match(result.stdout, / {2}challenge calls: none\n/);
    assert.match(result.stdout, / {2}synthesis calls: none\n/);
    assert.match(result.stdout, / {2}calls: 2\n/);
    assert.match(result.stdout, / {2}token estimate: \d+\n/);
    assert.doesNotMatch(result.stdout, /bytes:/);
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.mode, 'standard');
    assert.match(
      result.stdout,
      new RegExp(
        `  budget: not set; --budget-tokens ${Math.ceil(manifest.tokenEstimate * 1.25)} is the estimate plus a quarter\n`,
      ),
    );
    assert.ok(!fs.existsSync(path.join(root, REPORT)));
  });

  it('prints calls per role per provider and the budget for fleet, needing no key', async () => {
    const root = repoWith();
    const result = await run(
      root,
      [
        '--provider',
        'openai',
        '--provider',
        'gemini',
        '--mode',
        'fleet',
        '--by-dimension',
        '--budget-tokens',
        '90000',
      ],
      { env: {} },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls, []);
    assert.match(result.stdout, / {2}ledger calls: openai 1\n/);
    assert.match(result.stdout, / {2}reviewer calls: openai 5, gemini 5\n/);
    assert.match(result.stdout, / {2}challenge calls: openai 1, gemini 1\n/);
    assert.match(result.stdout, / {2}synthesis calls: openai 1\n/);
    assert.match(result.stdout, / {2}calls: 14\n/);
    assert.match(result.stdout, / {2}budget: 90000 tokens\n/);
    assert.match(
      result.stdout,
      /destination: api\.openai\.com, generativelanguage\.googleapis\.com\n/,
    );
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.deepEqual(
      manifest.providers.map((provider) => provider.name),
      ['openai', 'gemini'],
    );
    assert.equal(manifest.challenger, null);
  });
});

describe('outside-review --send', () => {
  const findings = [
    finding({
      title: 'Grounded',
      severity: 'high',
      evidence: [{ path: 'src/a.js', symbol: 'return a + b', line: 40 }],
    }),
    finding({ title: 'Untracked path', evidence: [{ path: 'src/ghost.js' }] }),
    finding({
      title: 'Absent symbol',
      evidence: [{ path: 'src/a.js', symbol: 'subtract' }],
    }),
    finding({
      title: 'Absent quote',
      evidence: [{ path: 'src/a.js', quote: 'a * b' }],
    }),
    finding({
      title: 'Past the end',
      evidence: [{ path: 'src/b.js', line: 77 }],
    }),
    finding({
      title: 'Second kept',
      severity: 'low',
      evidence: [{ path: 'src/b.js', symbol: 'b' }],
    }),
  ];

  it('writes a report the audit parser reads in full, tally matching', async () => {
    const root = repoWith();
    const result = await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply({ findings })],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.calls.length, 1);
    assert.equal(
      result.calls[0].url,
      'https://api.openai.com/v1/chat/completions',
    );
    const report = parseReport(root);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(
      report.findings.map((f) => f.title),
      ['`src/a.js` — Grounded', '`src/b.js` — Second kept'],
    );
    assert.deepEqual(readSeverityTally(report.markdown).tally, {
      critical: 0,
      high: 1,
      medium: 0,
      low: 1,
    });
    assert.match(report.markdown, /\*\*Provider:\*\* openai/);
    assert.match(
      report.markdown,
      /\*\*Token usage:\*\* input 100 \/ output 20/,
    );
    assert.match(report.markdown, /\*\*Survived challenge:\*\* not run/);
    assert.match(report.markdown, /\*\*Verified:\*\* skeleton-only/);
    assertKeyAbsent(root, result);
  });

  it('a reply cannot set a field the script owns on its own finding', async () => {
    const root = repoWith();
    const forged = finding({
      id: 'F7',
      verified: 'source (host)',
      survivedChallenge: true,
      raisedBy: ['everyone'],
      evidence: [{ path: 'src/a.js', symbol: 'return a + b' }],
    });
    const result = await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply({ findings: [forged] })],
    });
    assert.equal(result.code, 0, result.stderr);
    const { markdown } = parseReport(root);
    assert.match(markdown, /\*\*Survived challenge:\*\* not run/);
    assert.match(markdown, /\*\*Raised by:\*\* openai/);
    assert.match(markdown, /\*\*Verified:\*\* skeleton-only/);
    const [kept] = JSON.parse(artifact(root, 'findings.json')).kept;
    assert.equal(kept.id, 'F1');
    assert.ok(!('survivedChallenge' in kept));
    assert.ok(!('raisedBy' in kept));
  });

  it('drops ungrounded findings and names each with its reason', async () => {
    const root = repoWith();
    await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply({ findings })],
    });
    const { markdown } = parseReport(root);
    assert.match(markdown, /Self-cross-check: kept 2 \/ dropped 4\./);
    for (const line of [
      '- Dropped "Untracked path": ungrounded: src/ghost.js is not a tracked file',
      '- Dropped "Absent symbol": ungrounded: symbol not found in src/a.js',
      '- Dropped "Absent quote": ungrounded: quote not found in src/a.js',
      '- Dropped "Past the end": ungrounded: line 77 is past the end of src/b.js',
    ]) {
      assert.ok(markdown.includes(line), line);
    }
    assert.ok(!markdown.includes('### `src/ghost.js`'));
  });

  it('renders the line the script found, not the model line', async () => {
    const root = repoWith();
    await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply({ findings })],
    });
    const { markdown } = parseReport(root);
    assert.ok(markdown.includes('- **Location:** `src/a.js:2`'));
    assert.ok(!markdown.includes('src/a.js:40'));
  });

  it('re-asks once on an invalid reply, stating the errors', async () => {
    const root = repoWith();
    const critical = { findings: [finding({ severity: 'critical' })] };
    const result = await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply(critical), chatReply({ findings: [finding()] })],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.calls.length, 2);
    const reask = result.calls[1].body.messages;
    assert.equal(reask.at(-2).role, 'assistant');
    assert.match(reask.at(-1).content, /\/findings\/0\/severity/);
    assert.match(read(root, REPORT), /input 200 \/ output 40/);
  });

  it('fails after a second invalid reply and keeps the raw reply', async () => {
    const root = repoWith();
    const result = await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply('not json'), chatReply('```json\n{"nope":1}\n```')],
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /failed validation twice.*reply-2\.json/);
    assert.match(artifact(root, 'reply-2.json'), /nope/);
    assert.ok(!fs.existsSync(path.join(root, REPORT)));
    assertKeyAbsent(root, result);
  });

  it('keeps the key out of everything when the request fails', async () => {
    const root = repoWith();
    const echoed = await run(root, ['--provider', 'openai', '--send'], {
      queue: [response(401, { error: `bad key ${TEST_KEY}` })],
    });
    assert.equal(echoed.code, 1);
    assert.match(echoed.stderr, /answered 401/);
    assertKeyAbsent(root, echoed);

    const thrown = await run(root, ['--provider', 'openai', '--send'], {
      queue: [
        () => {
          throw new Error(`socket closed; sent Bearer ${TEST_KEY}`);
        },
      ],
    });
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /socket closed/);
    assertKeyAbsent(root, thrown);
  });

  it('names the variable when the key is missing, before any request', async () => {
    const root = repoWith();
    const result = await run(root, ['--provider', 'openai', '--send'], {
      env: {},
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /set OPENAI_API_KEY/);
    assert.deepEqual(result.calls, []);
  });

  it('drops what the challenger marks stylistic', async () => {
    const root = repoWith();
    const result = await run(
      root,
      ['--provider', 'openai', '--challenge-provider', 'openai', '--send'],
      {
        queue: [
          chatReply({ findings: [findings[0], findings[5]] }),
          chatReply({
            verdicts: [
              { id: 'F1', counter: 'holds', stylistic: false },
              { id: 'F2', counter: 'taste', stylistic: true },
            ],
          }),
        ],
      },
    );
    assert.equal(result.code, 0, result.stderr);
    const { markdown, failures } = parseReport(root);
    assert.deepEqual(failures, []);
    assert.match(markdown, /kept 1 \/ dropped 1\./);
    assert.match(
      markdown,
      /Dropped "Second kept": challenge: a stylistic preference/,
    );
    assert.match(markdown, /\*\*Survived challenge:\*\* yes/);
  });

  it('runs an unlisted endpoint and a local preset by name', async () => {
    const root = repoWith({
      '.agents/local/outside-review/providers.json': JSON.stringify({
        providers: {
          house: {
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKeyEnv: 'HOUSE_KEY',
            defaultModel: 'house-1',
            contextTokens: 100000,
          },
        },
      }),
    });
    const queue = () => [chatReply({ findings: [] })];
    const unlisted = await run(
      root,
      [
        '--base-url',
        'https://llm.example.com/v1',
        '--api-key-env',
        'MY_KEY',
        '--model',
        'm1',
        '--effort',
        'low',
        '--send',
      ],
      { queue: queue(), env: { MY_KEY: TEST_KEY } },
    );
    assert.equal(unlisted.code, 0, unlisted.stderr);
    assert.equal(
      unlisted.calls[0].url,
      'https://llm.example.com/v1/chat/completions',
    );
    assert.equal(unlisted.calls[0].body.model, 'm1');
    assert.equal(unlisted.calls[0].body.reasoning_effort, 'low');

    const local = await run(root, ['--provider', 'house', '--send'], {
      queue: queue(),
      env: { HOUSE_KEY: TEST_KEY },
    });
    assert.equal(local.code, 0, local.stderr);
    assert.equal(
      local.calls[0].url,
      'http://127.0.0.1:9999/v1/chat/completions',
    );
    assert.equal(local.calls[0].body.model, 'house-1');
    assert.match(read(root, REPORT), /_No findings\._/);
  });
});

describe('outside-review refusals', () => {
  const refused = async (root, argv, pattern) => {
    const result = await run(root, [...argv, '--send']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.deepEqual(result.calls, []);
    assertKeyAbsent(root, result);
    return result;
  };

  it('refuses a non-HTTPS base URL on a non-loopback host', async () => {
    await refused(
      repoWith(),
      [
        '--base-url',
        'http://llm.example.com/v1',
        '--api-key-env',
        'OPENAI_API_KEY',
        '--model',
        'm',
      ],
      /refusing base URL on host llm\.example\.com/,
    );
  });

  it('refuses a file matching a secret pattern, naming path:line only', async () => {
    const token = ['sk', 'q9'.repeat(16)].join('-');
    const root = repoWith({
      'package.json': `{\n  "name": "fixture",\n  "token": "${token}"\n}\n`,
    });
    const result = await refused(
      root,
      ['--provider', 'openai'],
      /secret pattern matched at package\.json:3/,
    );
    assert.ok(!result.stderr.includes(token));
    assert.deepEqual(runDirs(root), []);
  });

  it('refuses --api-key, naming the variable to set', async () => {
    const result = await refused(
      repoWith(),
      ['--provider', 'gemini', '--api-key', TEST_KEY],
      /--api-key is not accepted.*Set GEMINI_API_KEY/,
    );
    assert.ok(!result.stderr.includes(TEST_KEY));
  });

  it('refuses a payload over the context limit, stating both numbers', async () => {
    await refused(
      repoWith(),
      ['--provider', 'openai', '--context-tokens', '100'],
      /about \d+ tokens, over the 60-token limit \(60% of a 100-token context\)/,
    );
  });

  it('refuses an unknown provider', async () => {
    await refused(
      repoWith(),
      ['--provider', 'nope'],
      /--provider must be one of/,
    );
  });

  it('scans the guidance file and file paths like any other outbound text', async () => {
    const token = ['ghp', 'r7'.repeat(18)].join('_');
    const result = await refused(
      repoWith({ 'OUTSIDE-REVIEW.md': `Focus on src.\ntoken: ${token}\n` }),
      ['--provider', 'openai'],
      /secret pattern matched at OUTSIDE-REVIEW\.md:2/,
    );
    assert.ok(!result.stderr.includes(token));

    const named = await refused(
      repoWith({ [`keys/${token}.txt`]: 'x\n' }),
      ['--provider', 'openai'],
      /secret pattern matched at file-list:2\./,
    );
    assert.ok(!named.stderr.includes(token));
  });

  it('leaves an excluded guidance file out of the prompt', async () => {
    const token = ['ghp', 'r7'.repeat(18)].join('_');
    const root = repoWith({ 'OUTSIDE-REVIEW.md': `token: ${token}\n` });
    const result = await run(
      root,
      ['--provider', 'openai', '--exclude', 'OUTSIDE-REVIEW.md', '--send'],
      { queue: [chatReply({ findings: [] })] },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      !JSON.stringify(result.calls[0].body).includes('project-guidance'),
    );
    assert.ok(!JSON.stringify(result.calls[0].body).includes(token));
  });
});

describe('outside-review scope and guidance', () => {
  const sourceFinding = finding({
    evidence: [{ path: 'src/a.js', symbol: 'add' }],
  });
  const skeletonFinding = finding({
    title: 'Outside the scope',
    evidence: [{ path: 'src/b.js', symbol: 'b' }],
  });

  it('sends scoped files in full with their paired tests', async () => {
    const root = repoWith();
    const result = await run(
      root,
      ['--provider', 'openai', '--scope', 'src/a.js', '--send'],
      { queue: [chatReply({ findings: [sourceFinding, skeletonFinding] })] },
    );
    assert.equal(result.code, 0, result.stderr);
    const prompt = result.calls[0].body.messages[1].content;
    assert.ok(
      prompt.includes('<source-file path="src/a.js">\nexport function add'),
    );
    assert.ok(prompt.includes('<source-file path="src/a.test.js">'));
    assert.ok(!prompt.includes('<source-file path="src/b.js">'));
    const sent = Object.fromEntries(
      JSON.parse(artifact(root, 'manifest.json')).files.map((f) => [
        f.path,
        f.sent,
      ]),
    );
    assert.equal(sent['src/a.js'], 'source');
    assert.equal(sent['src/a.test.js'], 'source');
    assert.equal(sent['src/b.js'], 'skeleton');
    assert.equal(sent['package.json'], 'verbatim');

    const { findings } = parseReport(root);
    assert.deepEqual(
      findings.map((f) => f.rawFields.verified),
      ['source', 'skeleton-only'],
    );
    assert.match(read(root, REPORT), /\*\*Scope:\*\* `src\/a\.js`/);
  });

  it('carries root guidance into the prompt, and none when it is absent', async () => {
    const promptOf = async (files) => {
      const result = await run(
        repoWith(files),
        ['--provider', 'openai', '--send'],
        {
          queue: [chatReply({ findings: [] })],
        },
      );
      return result.calls[0].body.messages;
    };
    const plain = await promptOf({});
    const guided = await promptOf({
      'OUTSIDE-REVIEW.md': 'Skip the generated parser.\n',
    });
    assert.ok(!JSON.stringify(plain).includes('project-guidance'));
    assert.match(
      guided[1].content,
      /<project-guidance>\nSkip the generated parser\.\n<\/project-guidance>$/,
    );
    assert.equal(guided[0].content, plain[0].content);
  });
});

describe('outside-review --verdicts', () => {
  it('re-renders with no network call and a tally that still matches', async () => {
    const root = repoWith();
    const sent = await run(root, ['--provider', 'openai', '--send'], {
      queue: [
        chatReply({
          findings: [
            finding({ title: 'Confirmed one', severity: 'high' }),
            finding({ title: 'Refuted one', severity: 'high' }),
            finding({ title: 'Untouched', severity: 'low' }),
          ],
        }),
      ],
    });
    assert.equal(sent.code, 0, sent.stderr);
    writeFiles(root, {
      'verdicts.json': JSON.stringify({
        verdicts: {
          F1: { verdict: 'confirmed', note: 'read it' },
          F2: { verdict: 'refuted', note: 'already recorded' },
        },
      }),
    });

    const result = await run(root, ['--verdicts', 'verdicts.json'], {
      env: {},
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls, []);
    const { markdown, findings, failures } = parseReport(root);
    assert.deepEqual(failures, []);
    assert.deepEqual(
      findings.map((f) => [f.title, f.rawFields.verified]),
      [
        ['`src/a.js` — Confirmed one', 'source (host)'],
        ['`src/a.js` — Untouched', 'skeleton-only'],
      ],
    );
    assert.match(markdown, /kept 2 \/ dropped 1\./);
    assert.match(
      markdown,
      /Dropped "Refuted one": refuted by the host: already recorded/,
    );
    assert.deepEqual(readSeverityTally(markdown).tally, {
      critical: 0,
      high: 1,
      medium: 0,
      low: 1,
    });
    assert.equal(runDirs(root).length, 1);
  });

  it('fails on an unknown finding id, a bad file, or no stored run', async () => {
    const root = repoWith({
      'verdicts.json': JSON.stringify({
        verdicts: { F9: { verdict: 'confirmed' } },
      }),
      'bad.json': JSON.stringify({ verdicts: { F1: { verdict: 'perhaps' } } }),
    });
    const none = await run(root, ['--verdicts', 'verdicts.json']);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /no run with a findings\.json/);

    await run(root, ['--provider', 'openai', '--send'], {
      queue: [chatReply({ findings: [finding()] })],
    });
    const unknown = await run(root, ['--verdicts', 'verdicts.json']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /did not keep: F9/);
    const bad = await run(root, ['--verdicts', 'bad.json']);
    assert.match(bad.stderr, /verdicts file is invalid/);
  });
});

const ANSWERS = path.join(OUTSIDE, 'last-answers.json');
/** Token-shaped, assembled so this file itself holds no match. */
const FAKE_TOKEN = ['ghp', 'A1b2'.repeat(9)].join('_');
const IGNORING_ENV = { '.gitignore': 'temp/\n.env\n' };
/** The preset's default is listed, so Enter at the model question takes it. */
const MODELS = {
  data: [{ id: 'gpt-a' }, { id: 'gpt-b' }, { id: 'gpt-6.3-astra' }],
};
const KEPT = {
  findings: [
    finding({ evidence: [{ path: 'src/a.js', symbol: 'return a + b' }] }),
  ],
};
/** Enter at every `quick` question between the model and the confirm screen. */
const DEFAULTS = ['', '', '', '', ''];

/**
 * Run the script on a terminal double. `models` answers the model-list GET;
 * `queue` answers the chat calls, and with no queue any chat call throws.
 */
async function runWizard(
  root,
  { argv = [], answers = [], env = { OPENAI_API_KEY: TEST_KEY }, ...net } = {},
) {
  const { models = response(200, MODELS), queue } = net;
  const chat = queue ? fakeFetch(queue) : forbiddenFetch();
  const gets = [];
  const term = fakeTerminal(answers);
  let stderr = '';
  const code = await runCli({
    argv,
    cwd: root,
    env,
    fetchImpl: async (url, init) => {
      if (init.method !== 'GET') return chat.fetchImpl(url, init);
      gets.push({ url, init });
      return models;
    },
    sleep: async () => {},
    stdin: term.input,
    stdout: term.output,
    stderr: { write: (s) => (stderr += s) },
  });
  return {
    code,
    stdout: term.text(),
    stderr,
    calls: chat.calls,
    gets,
    term,
  };
}

const position = (text, needle) => {
  const at = text.indexOf(needle);
  assert.notEqual(at, -1, `"${needle}" was never printed`);
  return at;
};

describe('outside-review wizard', () => {
  it('asks mode, provider, model, scope and confirmation in order, and sends only after a yes', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '1', '', ...DEFAULTS, 'y'],
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    const order = [
      '\n--mode',
      '\n--provider',
      '\n--model',
      '\n--scope',
      '\n--since',
      'Ready to send:',
      '\n--send [y/N]: ',
    ].map((needle) => position(result.stdout, needle));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].body.model, 'gpt-6.3-astra');
    assert.match(result.stdout, /kept 1 \/ dropped 0/);
    assert.ok(fs.existsSync(path.join(root, REPORT)));
    assertKeyAbsent(root, result);
  });

  it('scans right after the exclude answer and offers to exclude the flagged files', async () => {
    const root = repoWith({
      'package.json': `{\n  "name": "fixture",\n  "token": "${FAKE_TOKEN}"\n}\n`,
      'AGENTS.md': `# Agents\ntoken ${FAKE_TOKEN}\n`,
    });
    const result = await runWizard(root, {
      answers: ['', '1', '', '', '', '', 'y', '', '', 'y'],
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(
      result.stdout,
      /A secret pattern matched in 2 file\(s\), which cannot be sent:\n {2}AGENTS\.md:2\n {2}package\.json:3\n/,
    );
    assert.ok(
      position(result.stdout, 'A secret pattern matched') <
        position(result.stdout, '\n--effort'),
    );
    assert.ok(!result.stdout.includes(FAKE_TOKEN));
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.deepEqual(manifest.excluded.map((entry) => entry.path).sort(), [
      'AGENTS.md',
      'package.json',
    ]);
    assert.ok(!result.calls[0].init.body.includes(FAKE_TOKEN));
    assert.deepEqual(JSON.parse(read(root, ANSWERS)).answers.exclude, [
      'AGENTS.md',
      'package.json',
    ]);
  });

  it('a no to excluding flagged files refuses, with nothing asked after and nothing sent', async () => {
    const root = repoWith({
      'package.json': `{\n  "name": "fixture",\n  "token": "${FAKE_TOKEN}"\n}\n`,
    });
    for (const answer of ['n', '']) {
      const result = await runWizard(root, {
        answers: ['', '1', '', '', '', '', answer],
      });
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /refusing to send: a secret pattern matched at package\.json:3/,
      );
      assert.ok(!result.stdout.includes('\n--effort'));
      assert.deepEqual(result.calls, []);
    }
  });

  it('scans before any question only when the flags fix the mode and the payload', async () => {
    const files = {
      'package.json': `{\n  "name": "fixture",\n  "token": "${FAKE_TOKEN}"\n}\n`,
    };
    const PAYLOAD = [
      '--scope',
      'full',
      '--since',
      'HEAD',
      '--exclude',
      'docs/**',
    ];
    const fixed = await runWizard(repoWith(files), {
      argv: ['--mode', 'quick', ...PAYLOAD],
      answers: ['n'],
    });
    assert.equal(fixed.code, 1);
    assert.ok(!fixed.stdout.includes('\n--provider'));
    assert.match(fixed.stderr, /refusing to send/);

    const modeAsked = await runWizard(repoWith(files), {
      argv: PAYLOAD,
      answers: ['', 'n'],
    });
    assert.equal(modeAsked.code, 1);
    assert.ok(
      position(modeAsked.stdout, '\n--mode') <
        position(modeAsked.stdout, 'A secret pattern matched'),
    );
    assert.ok(!modeAsked.stdout.includes('\n--provider'));
  });

  it('excludes a flagged file whose name holds glob characters', async () => {
    const root = repoWith({
      'docs/decisions.md': '# Decisions\n',
      'schema[1].graphql': `# ${FAKE_TOKEN}\ntype A { id: ID }\n`,
    });
    const result = await runWizard(root, {
      answers: ['', '1', '', '', '', '', 'y', '', '', 'n'],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(result.stdout, /\n {2}schema\[1\]\.graphql:1\n/);
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.deepEqual(
      manifest.excluded.map((entry) => entry.path),
      ['schema[1].graphql'],
    );
  });

  it('re-asks a scope, an exclude or a since that names nothing in the checkout', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: [
        '',
        '1',
        '',
        'fyll',
        'src/a.js',
        'no-such-ref',
        '',
        'nope/** src/b.js',
        'src/b.js',
        '',
        '',
        'n',
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(result.stdout, /"fyll" matches no file that can be sent/);
    assert.match(result.stdout, /"no-such-ref" is not a git ref here/);
    assert.match(result.stdout, /matches no file that can be sent: nope\/\*\*/);
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.scope, 'src/a.js');
    assert.deepEqual(
      manifest.excluded.map((entry) => entry.path),
      ['src/b.js'],
    );
  });

  it('does not let the scope be cleared or the excludes empty it', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: [
        '',
        '1',
        '',
        '-',
        'src/b.js',
        '',
        'src/b.js',
        'src/a.js',
        '',
        '',
        'n',
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(result.stdout, /an answer is required/);
    assert.match(
      result.stdout,
      /would exclude every file --scope "src\/b\.js" selects/,
    );
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.scope, 'src/b.js');
  });

  it('names the excludes when a flag-driven scope has nothing left to send', async () => {
    const result = await run(repoWith(), [
      '--provider',
      'openai',
      '--scope',
      'src/b.js',
      '--exclude',
      'src/**',
    ]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /--scope "src\/b\.js" matches no file that can be sent once --exclude is applied/,
    );
  });

  it('narrows a long model list by typing and takes only a listed id', async () => {
    const ids = Array.from({ length: 30 }, (_, n) => `vendor/model-${n}`);
    const models = response(200, {
      data: [...ids, 'other/alpha', 'other/beta'].map((id) => ({ id })),
    });
    const result = await runWizard(repoWith(), {
      answers: ['', '1', 'zzz', 'other', '2', ...DEFAULTS, 'y'],
      models,
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(
      result.stdout,
      / {2}32 choices: type part of a name to narrow them\n/,
    );
    assert.ok(!result.stdout.includes('vendor/model-7'));
    assert.match(result.stdout, /nothing listed contains "zzz"/);
    assert.match(
      result.stdout,
      / {2}1\) other\/alpha\n {2}2\) other\/beta\n--model/,
    );
    assert.equal(result.calls[0].body.model, 'other/beta');
    // The preset default is not in this list, so it is not offered.
    assert.match(result.stdout, /\n--model: /);
  });

  it('refuses a model the provider does not list when the list is available', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '1', 'made-up-model', '1', ...DEFAULTS, 'n'],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(result.stdout, /pick 1-3 or type a listed name/);
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.provider.model, 'gpt-a');
  });

  it('refuses a flag-driven scope that matches no tracked file, before any request', async () => {
    const root = repoWith();
    for (const send of [[], ['--send']]) {
      const result = await run(root, [
        '--provider',
        'openai',
        '--scope',
        'fyll',
        ...send,
      ]);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /--scope "fyll" matches no file that can be sent/,
      );
      assert.deepEqual(result.calls, []);
    }
  });

  it('a no at the confirm screen exits 0 with nothing sent', async () => {
    for (const answer of [['n'], [''], ['maybe', 'n']]) {
      const root = repoWith();
      const result = await runWizard(root, {
        answers: ['', '1', '', ...DEFAULTS, ...answer],
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.calls, []);
      assert.match(result.stdout, /nothing was sent/);
      assert.ok(!fs.existsSync(path.join(root, REPORT)));
    }
  });

  it('asks nothing when the flags supply every required input', async () => {
    const root = repoWith();
    const result = await runWizard(root, { argv: ['--provider', 'openai'] });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /dry run: nothing was sent/);
    assert.ok(!result.stdout.includes('--model'));
    assert.deepEqual(result.gets, []);
    assert.ok(!fs.existsSync(path.join(root, ANSWERS)));

    const sent = await runWizard(repoWith(), {
      argv: ['--provider', 'openai', '--send'],
      queue: [chatReply(KEPT)],
    });
    assert.equal(sent.code, 0, sent.stderr);
    assert.doesNotMatch(sent.stdout, /^--[a-z-]+/m, 'no prompt was written');
    assert.match(
      sent.stdout,
      /^\[outside-review\] call 1 of 1: reply-1 \(openai\) 100 in \/ 20 out\n/m,
    );
  });

  it('asks only for what the flags left out', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      argv: ['--model', 'm-1', '--scope', 'src/a.js', '--send'],
      answers: ['', '1', ...DEFAULTS.slice(1)],
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.deepEqual(result.stdout.match(/^--[a-z-]+/gm), [
      '--mode',
      '--provider',
      '--since',
      '--exclude',
      '--effort',
      '--challenge-provider',
    ]);
    assert.deepEqual(result.gets, []);
    assert.equal(result.calls[0].body.model, 'm-1');
  });

  it('without a terminal a missing required input exits non-zero naming the flag', async () => {
    const root = repoWith();
    const result = await run(root, []);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /missing required input --provider/);
    assert.deepEqual(runDirs(root), []);

    const halfTty = fakeTerminal(['1']);
    let stderr = '';
    const code = await runCli({
      argv: [],
      cwd: root,
      env: {},
      fetchImpl: forbiddenFetch().fetchImpl,
      stdin: halfTty.input,
      stdout: { write: () => true },
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 1);
    assert.match(stderr, /missing required input --provider/);
    assert.deepEqual(halfTty.unused(), ['1']);
  });

  it('lists the model ids the provider returns and sends the one picked', async () => {
    const result = await runWizard(repoWith(), {
      answers: ['', '1', '2', ...DEFAULTS, 'y'],
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      / {2}1\) gpt-a\n {2}2\) gpt-b\n {2}3\) gpt-6\.3-astra\n--model/,
    );
    assert.equal(result.gets.length, 1);
    assert.equal(result.gets[0].url, 'https://api.openai.com/v1/models');
    assert.equal(result.calls[0].body.model, 'gpt-b');
  });

  it('falls back to free text with the preset default when the model list fails', async () => {
    for (const models of [
      response(500, 'boom'),
      response(200, { data: [] }),
      response(200, '<html>'),
    ]) {
      const result = await runWizard(repoWith(), {
        answers: ['', '2', '', ...DEFAULTS, 'y'],
        env: { GEMINI_API_KEY: TEST_KEY },
        models,
        queue: [chatReply(KEPT)],
      });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(!result.stdout.includes('1) gpt-a'));
      assert.match(
        result.stdout,
        /\n--model \[gemini-4-carbon, - for none\]: /,
      );
      assert.equal(result.calls[0].body.model, 'gemini-4-carbon');
    }
    const typed = await runWizard(repoWith(), {
      answers: ['', '1', 'my-model', ...DEFAULTS, 'y'],
      models: response(500, 'boom'),
      queue: [chatReply(KEPT)],
    });
    assert.match(
      typed.stdout,
      /could not list models \(api\.openai\.com answered 500\)/,
    );
    assert.equal(typed.calls[0].body.model, 'my-model');
  });

  it('shows files, calls, tokens and each host, and no dollar figure without prices', async () => {
    const result = await runWizard(repoWith(), {
      answers: ['', '1', '', '', '', '', '', '2', 'n'],
      env: { OPENAI_API_KEY: TEST_KEY, GEMINI_API_KEY: TEST_KEY },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /Ready to send:\n {2}files: 5\n {2}calls: 2\n {2}token estimate: \d+\n {2}destination: api\.openai\.com, generativelanguage\.googleapis\.com\n\n/,
    );
    assert.ok(!result.stdout.includes('$'));
  });

  it('shows a dollar estimate when the model list carries prices', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '3', '1', ...DEFAULTS, 'n'],
      env: { OPENROUTER_API_KEY: TEST_KEY },
      models: response(200, {
        data: [
          {
            id: 'vendor/priced',
            pricing: { prompt: '0.001', completion: '0.002' },
          },
          { id: 'vendor/unpriced' },
        ],
      }),
    });
    assert.equal(result.code, 0, result.stderr);
    const { tokenEstimate } = JSON.parse(artifact(root, 'manifest.json'));
    assert.ok(
      result.stdout.includes(
        `  estimated input cost: $${(tokenEstimate * 0.001).toFixed(4)} (output is billed on top)\n`,
      ),
      result.stdout,
    );

    const unpriced = await runWizard(repoWith(), {
      answers: ['', '3', '2', ...DEFAULTS, 'n'],
      env: { OPENROUTER_API_KEY: TEST_KEY },
      models: response(200, {
        data: [
          { id: 'vendor/priced', pricing: { prompt: '0.001' } },
          { id: 'vendor/unpriced' },
        ],
      }),
    });
    assert.ok(!unpriced.stdout.includes('$'));
  });

  it("offers the last run's answers as defaults, in a file that holds no key", async () => {
    const root = repoWith();
    const first = await runWizard(root, {
      answers: [
        '',
        '1',
        TEST_KEY,
        '2',
        'src/a.js',
        '',
        'src/b.js',
        'low',
        '',
        'y',
      ],
      env: {},
      queue: [chatReply(KEPT)],
    });
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(JSON.parse(read(root, ANSWERS)), {
      answers: {
        provider: ['openai'],
        model: 'gpt-b',
        scope: 'src/a.js',
        since: null,
        exclude: ['src/b.js'],
        effort: 'low',
        challengeProvider: null,
        mode: 'quick',
        budgetTokens: null,
        concurrency: '4',
        resume: null,
      },
    });
    assertKeyAbsent(root, first);

    const second = await runWizard(root, {
      answers: ['', '', '', '', '', '', '', '', 'n'],
    });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /\n--provider \[openai\]: /);
    assert.match(second.stdout, /\n--model \[gpt-b\]: /);
    assert.match(second.stdout, /\n--scope \[src\/a\.js\]: /);
    assert.match(second.stdout, /\n--exclude \[src\/b\.js, - for none\]: /);
    assert.match(second.stdout, /\n--effort \[low, - for none\]: /);
    const manifest = JSON.parse(artifact(root, 'manifest.json'));
    assert.equal(manifest.scope, 'src/a.js');
    assert.equal(manifest.provider.model, 'gpt-b');
  });

  it('reads a missing key without echoing it and keeps it out of everything written', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '1', TEST_KEY, '', ...DEFAULTS, 'y'],
      env: {},
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.rawModes, [true, false]);
    assert.match(result.stdout, /OPENAI_API_KEY is not set\. Paste the key/);
    for (const request of [result.gets[0], result.calls[0]]) {
      assert.equal(request.init.headers.Authorization, `Bearer ${TEST_KEY}`);
    }
    assert.match(
      result.stdout,
      /OPENAI_API_KEY was not saved: git does not ignore \.env/,
    );
    assert.ok(!fs.existsSync(path.join(root, '.env')));
    assertKeyAbsent(root, result);
    assert.ok(!Object.values(process.env).includes(TEST_KEY));
  });

  it('keeps a typed key out of the error when the call fails', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '1', TEST_KEY, '', ...DEFAULTS, 'y'],
      env: {},
      queue: [response(401, `invalid key ${TEST_KEY}`)],
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /api\.openai\.com answered 401/);
    assert.ok(!result.stdout.includes('.env'), 'no save offer after a failure');
    assertKeyAbsent(root, result);
  });

  it('asks for the challenger key only after the yes, and fails when a key is skipped', async () => {
    const root = repoWith();
    const result = await runWizard(root, {
      answers: ['', '1', '', '', '', '', '', '2', 'y', ''],
      queue: [],
    });
    assert.equal(result.code, 1);
    assert.ok(
      position(result.stdout, '--send [y/N]: ') <
        position(result.stdout, 'GEMINI_API_KEY is not set'),
    );
    assert.match(result.stderr, /set GEMINI_API_KEY/);
    assert.deepEqual(result.calls, []);
  });

  it('refuses the key prompt when echo cannot be turned off', async () => {
    const term = fakeTerminal(['', '1', TEST_KEY]);
    term.input.setRawMode = undefined;
    let stderr = '';
    const code = await runCli({
      argv: [],
      cwd: repoWith(),
      env: {},
      fetchImpl: forbiddenFetch().fetchImpl,
      stdin: term.input,
      stdout: term.output,
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 1);
    assert.match(stderr, /terminal echo cannot be turned off/);
    assert.deepEqual(term.unused(), [TEST_KEY]);
  });
});

describe('outside-review .env save', () => {
  const typedRun = (root, save, extra = {}) =>
    runWizard(root, {
      answers: ['', '1', TEST_KEY, '', ...DEFAULTS, 'y', ...save],
      env: {},
      queue: [chatReply(KEPT)],
      ...extra,
    });

  it('accepting appends exactly one line', async () => {
    const root = repoWith(IGNORING_ENV);
    fs.writeFileSync(path.join(root, '.env'), 'OTHER=1\n');
    const result = await typedRun(root, ['y']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.term.unused(), []);
    assert.match(result.stdout, /Append OPENAI_API_KEY to \.env/);
    assert.equal(read(root, '.env'), `OTHER=1\nOPENAI_API_KEY=${TEST_KEY}\n`);
    assert.ok(!result.stdout.includes(TEST_KEY));
    assert.ok(!result.stderr.includes(TEST_KEY));
  });

  it('declining writes nothing', async () => {
    for (const answer of ['n', '']) {
      const root = repoWith(IGNORING_ENV);
      const result = await typedRun(root, [answer]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Append OPENAI_API_KEY to \.env/);
      assert.ok(!fs.existsSync(path.join(root, '.env')));
    }
  });

  it('does not overwrite a name already defined there', async () => {
    const root = repoWith(IGNORING_ENV);
    fs.writeFileSync(path.join(root, '.env'), 'OPENAI_API_KEY=\n');
    const result = await typedRun(root, ['y']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /not saved: OPENAI_API_KEY is already defined there/,
    );
    assert.equal(read(root, '.env'), 'OPENAI_API_KEY=\n');
  });

  it('is not offered when git does not ignore .env', async () => {
    const root = repoWith();
    const result = await typedRun(root, []);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes('Append OPENAI_API_KEY'));
    assert.ok(!fs.existsSync(path.join(root, '.env')));
  });

  it('is not offered for a key that came from the environment', async () => {
    const root = repoWith(IGNORING_ENV);
    const result = await runWizard(root, {
      answers: ['', '1', '', ...DEFAULTS, 'y'],
      queue: [chatReply(KEPT)],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes('.env'));
    assert.ok(!fs.existsSync(path.join(root, '.env')));
  });
});

describe('outside-review --api-key-stdin', () => {
  const pipedRun = (root, argv, { env = {}, queue, line = TEST_KEY } = {}) => {
    const stdin = new PassThrough();
    stdin.end(`${line}\n`);
    const net = queue ? fakeFetch(queue) : forbiddenFetch();
    const captured = { stdout: '', stderr: '', calls: net.calls };
    return runCli({
      argv: [...argv, '--api-key-stdin'],
      cwd: root,
      env,
      fetchImpl: net.fetchImpl,
      sleep: async () => {},
      stdin,
      stdout: { write: (s) => (captured.stdout += s) },
      stderr: { write: (s) => (captured.stderr += s) },
    }).then((code) => ({ code, ...captured }));
  };

  it('supplies the key for the single provider that lacks one', async () => {
    const root = repoWith(IGNORING_ENV);
    const result = await pipedRun(
      root,
      ['--provider', 'openai', '--challenge-provider', 'gemini', '--send'],
      {
        env: { OPENAI_API_KEY: 'from-env' },
        queue: [chatReply(KEPT), chatReply({ verdicts: [] })],
      },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      result.calls.map((call) => call.init.headers.Authorization),
      ['Bearer from-env', `Bearer ${TEST_KEY}`],
    );
    assert.ok(!fs.existsSync(path.join(root, '.env')));
    assert.ok(!fs.existsSync(path.join(root, ANSWERS)));
    assertKeyAbsent(root, result);
  });

  it('is refused when no selected provider lacks a key, or several do', async () => {
    const root = repoWith();
    const none = await pipedRun(root, ['--provider', 'openai', '--send'], {
      env: { OPENAI_API_KEY: 'from-env' },
    });
    assert.equal(none.code, 1);
    assert.match(
      none.stderr,
      /--api-key-stdin refused: every selected provider already has its key/,
    );

    const several = await pipedRun(root, [
      '--provider',
      'openai',
      '--challenge-provider',
      'gemini',
      '--send',
    ]);
    assert.equal(several.code, 1);
    assert.match(
      several.stderr,
      /cannot supply 2 keys \(OPENAI_API_KEY, GEMINI_API_KEY\)/,
    );
    for (const result of [none, several]) {
      assert.deepEqual(result.calls, []);
      assert.deepEqual(runDirs(root), []);
      assertKeyAbsent(root, result);
    }
  });

  it('requires every other input as a flag, even on a terminal', async () => {
    const term = fakeTerminal(['1']);
    let stderr = '';
    const code = await runCli({
      argv: ['--api-key-stdin'],
      cwd: repoWith(),
      env: {},
      fetchImpl: forbiddenFetch().fetchImpl,
      stdin: term.input,
      stdout: term.output,
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 1);
    assert.match(
      stderr,
      /missing required input --provider: --api-key-stdin consumes stdin/,
    );
    assert.equal(term.text(), '');
  });

  it('keeps a piped key out of the error when the call fails', async () => {
    const root = repoWith();
    const result = await pipedRun(root, ['--provider', 'openai', '--send'], {
      queue: [
        () => {
          throw new Error(`socket closed sending ${TEST_KEY}`);
        },
      ],
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /socket closed/);
    assertKeyAbsent(root, result);
  });
});

describe('outside-review --questions', () => {
  it('prints every question as JSON without a terminal, and sends and writes nothing', async () => {
    const root = repoWith();
    const result = await run(root, ['--questions'], {
      env: { GEMINI_API_KEY: TEST_KEY },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.calls, []);
    assert.ok(!fs.existsSync(path.join(root, 'temp')));
    assert.ok(!result.stdout.includes(TEST_KEY));
    const set = JSON.parse(result.stdout);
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
      assert.deepEqual(Object.keys(question), [
        'id',
        'flag',
        'kind',
        'prompt',
        'choices',
        'default',
        'dependsOn',
      ]);
      // The token budget counts model tokens; no question asks for a secret.
      assert.doesNotMatch(
        `${question.id} ${question.flag} ${question.prompt}`,
        question.id === 'budgetTokens'
          ? /key|secret|credential/i
          : /key|secret|token|credential/i,
      );
    }
    const byId = (id) => set.find((question) => question.id === id);
    assert.deepEqual(
      byId('mode').choices.map((choice) => choice.value),
      ['quick', 'standard', 'fleet'],
    );
    assert.equal(byId('mode').default, 'quick');
    assert.equal(byId('budgetTokens').flag, '--budget-tokens');
    assert.equal(byId('budgetTokens').default, null);
    assert.equal(byId('concurrency').default, '4');
    assert.equal(byId('byDimension').kind, 'confirm');
    assert.equal(byId('provider').kind, 'multiselect');
    assert.equal(byId('provider').dependsOn, 'mode');
    for (const id of ['budgetTokens', 'concurrency', 'byDimension', 'resume']) {
      assert.equal(byId(id).dependsOn, 'mode');
    }
    assert.deepEqual(
      byId('provider').choices.map((choice) => [
        choice.value,
        choice.apiKeyEnv,
        choice.keyPresent,
      ]),
      [
        ['openai', 'OPENAI_API_KEY', false],
        ['gemini', 'GEMINI_API_KEY', true],
        ['openrouter', 'OPENROUTER_API_KEY', false],
      ],
    );
    assert.equal(
      set.find((question) => question.id === 'scope').default,
      'full',
    );
  });

  it('runs as a child process with stdin closed', () => {
    const stdout = execFileSync(process.execPath, [SCRIPT, '--questions'], {
      cwd: repoWith(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(JSON.parse(stdout).length, 13);
  });
});

describe('outside-review --help', () => {
  it('prints a usage block and does no other work', () => {
    const root = repoWith();
    const stdout = execFileSync(process.execPath, [SCRIPT, '--help'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.match(stdout, /^Usage: node \.agents\/scripts\/outside-review\.js/);
    for (const flag of [
      '--provider',
      '--scope',
      '--send',
      '--verdicts',
      '--api-key-stdin',
      '--questions',
    ]) {
      assert.ok(stdout.includes(flag), flag);
    }
    assert.ok(!fs.existsSync(path.join(root, 'temp')));
  });
});
