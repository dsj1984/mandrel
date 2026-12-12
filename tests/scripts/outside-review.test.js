import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
    ? fs.readdirSync(path.join(root, OUTSIDE)).sort()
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

describe('outside-review --help', () => {
  it('prints a usage block and does no other work', () => {
    const root = repoWith();
    const stdout = execFileSync(process.execPath, [SCRIPT, '--help'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.match(stdout, /^Usage: node \.agents\/scripts\/outside-review\.js/);
    for (const flag of ['--provider', '--scope', '--send', '--verdicts']) {
      assert.ok(stdout.includes(flag), flag);
    }
    assert.ok(!fs.existsSync(path.join(root, 'temp')));
  });
});
