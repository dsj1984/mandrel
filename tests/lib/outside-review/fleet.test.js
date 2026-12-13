import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';

import { parseAuditReport } from '../../../.agents/scripts/lib/audit-to-stories/parse-audit-md.js';
import { crossCheckReports } from '../../../.agents/scripts/lib/audit-to-stories/report-cross-check.js';
import {
  planFleet,
  planLines,
  runFleet,
} from '../../../.agents/scripts/lib/outside-review/fleet.js';
import { loadPresets } from '../../../.agents/scripts/lib/outside-review/providers.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { walkFiles } from '../../../.agents/scripts/lib/util/paths.js';
import { runCli } from '../../../.agents/scripts/outside-review.js';
import { copyGitRepo, makeGitTemplate } from '../../fixtures/git-fixture.js';
import {
  chatReply,
  fakeTerminal,
  finding,
  response,
  TEST_KEY,
} from '../../helpers/outside-review.js';

const REPORT = path.join(
  'temp',
  'audits',
  'audit-results',
  'audit-outside-results.md',
);
const OUTSIDE = path.join('temp', 'audits', 'outside');
const KEYS = { OPENAI_API_KEY: TEST_KEY, GEMINI_API_KEY: TEST_KEY };

/** About ten thousand tokens of comment: one such file fills a partition. */
const PAD = `// ${'x'.repeat(76)}\n`.repeat(500);
const FILES = {
  '.gitignore': 'temp/\n',
  'lib/c.js': `export const c = 3;\n${PAD}`,
  'package.json': '{"name":"fixture"}\n',
  'src/a.js': `export function add(a, b) {\n  return a + b;\n}\n${PAD}`,
  'src/a.test.js': "import { add } from './a.js';\nadd(1, 2);\n",
  'src/b.js': `export const b = 2;\n${PAD}`,
  'src/huge.js': `export const huge = 1;\n${PAD.repeat(2)}`,
};
const PARTITIONS = [
  ['.gitignore', 'lib/c.js', 'package.json'],
  ['src/a.js', 'src/a.test.js'],
  ['src/b.js'],
];
/** A context small enough that the fixture needs three partitions. */
const SMALL = ['--context-tokens', '40000', '--concurrency', '1'];
const STANDARD = ['--provider', 'openai', '--mode', 'standard', ...SMALL];
const FLEET = [
  '--provider',
  'openai',
  '--provider',
  'gemini',
  '--mode',
  'fleet',
  ...SMALL,
];
const SEND = ['--budget-tokens', '500000', '--send'];

const HOSTS = {
  'api.openai.com': 'openai',
  'generativelanguage.googleapis.com': 'gemini',
};
const ROLES = [
  ['adversarial reviewer', 'challenge'],
  ['reconstruct the design decisions', 'ledger'],
  ['merging the findings', 'synthesis'],
];

/**
 * A fetch double that answers by what is asked, not by arrival order: each
 * call is tagged with its provider and role, then handed to `answers[role]`.
 */
function routedFetch(answers = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const [system, user] = body.messages.map((message) => message.content);
    const call = {
      provider: HOSTS[new URL(url).host],
      role: ROLES.find(([mark]) => system.includes(mark))?.[1] ?? 'reviewer',
      raw: init.body,
      body,
      system,
      user,
      sent: (file) => user.includes(`<source-file path="${file}">`),
    };
    calls.push(call);
    return (answers[call.role] ?? DEFAULT_ANSWERS[call.role])(call);
  };
  const of = (role, provider) =>
    calls.filter(
      (call) => call.role === role && (!provider || call.provider === provider),
    );
  return { fetchImpl, calls, of };
}

const DEFAULT_ANSWERS = {
  ledger: () =>
    chatReply({
      decisions: [
        {
          decision: 'Arithmetic lives in src',
          paths: ['src/a.js'],
          documented: false,
        },
      ],
    }),
  reviewer: () => chatReply({ findings: [] }),
  challenge: (call) =>
    chatReply({
      verdicts: idsIn(call.user).map((id) => ({
        id,
        counter: 'It is deliberate.',
        stylistic: false,
      })),
    }),
  synthesis: (call) =>
    chatReply({
      ranking: JSON.parse(call.user.replace(/<\/?findings>/g, '')).map(
        ({ id, severity }) => ({ id, severity }),
      ),
    }),
};

const idsIn = (text) => [...text.matchAll(/"id": "(F\d+)"/g)].map((m) => m[1]);

const SHARED = finding({
  title: 'Shared',
  evidence: [{ path: 'src/a.js', symbol: 'add' }],
});
const SOLO = finding({
  title: 'Solo',
  dimension: 'shortcut',
  evidence: [{ path: 'src/a.js', quote: 'return a + b' }],
});
const SOLO_TWO = finding({
  title: 'Solo two',
  dimension: 'author-bias',
  evidence: [{ path: 'src/a.js', quote: 'export function add' }],
});

/** openai raises all three on the partition holding `src/a.js`; gemini one. */
const reviewerAnswers = (call) => {
  if (!call.sent('src/a.js')) return chatReply({ findings: [] });
  return chatReply({
    findings: call.provider === 'openai' ? [SHARED, SOLO, SOLO_TWO] : [SHARED],
  });
};

let template;
before(() => {
  template = makeGitTemplate({ prefix: 'outside-fleet-', files: FILES });
});

async function run(
  argv,
  { answers, env = KEYS, root = copyGitRepo(template) } = {},
) {
  const net = routedFetch(answers);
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
  return { code, stdout, stderr, root, net };
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const runIds = (root) =>
  fs
    .readdirSync(path.join(root, OUTSIDE))
    .filter((name) => name !== 'last-answers.json')
    .sort();
const artifact = (root, name) =>
  JSON.parse(read(root, path.join(OUTSIDE, runIds(root).at(-1), name)));

function report(root) {
  const markdown = read(root, REPORT);
  const findings = parseAuditReport({ markdown, sourceReport: REPORT });
  const { failures } = crossCheckReports({
    reports: [{ sourceReport: REPORT, markdown }],
    findings,
  });
  assert.deepEqual(failures, []);
  return { markdown, findings };
}

const titles = (findings) =>
  findings.map((entry) => entry.title.split(' — ')[1]);

describe('standard mode', () => {
  it('makes one ledger call and one reviewer call per partition', async () => {
    const result = await run([...STANDARD, ...SEND]);
    assert.equal(result.code, 0, result.stderr);
    const { net, root } = result;
    assert.equal(net.of('ledger').length, 1);
    assert.equal(net.of('reviewer').length, 3);
    assert.equal(net.calls.length, 4);
    assert.equal(net.calls[0].role, 'ledger');
    assert.deepEqual(
      net
        .of('reviewer')
        .map((call) => Object.keys(FILES).filter((file) => call.sent(file))),
      PARTITIONS,
    );
    const { markdown } = report(root);
    assert.match(markdown, /- \*\*Calls:\*\* made 4 \/ cached 0\n/);
    assert.match(markdown, /- \*\*Tokens spent:\*\* 480 of a 500000 budget\n/);
    assert.match(markdown, /- \*\*Not reviewed:\*\* `src\/huge\.js`\n/);
    assert.doesNotMatch(markdown, /Partial|Synthesis/);
  });

  it('places every sendable file in exactly one partition or under not reviewed', async () => {
    const { root } = await run(STANDARD);
    const { files, plan } = artifact(root, 'manifest.json');
    const placed = [
      ...plan.partitions.flatMap((partition) => partition.files),
      ...plan.notReviewed,
    ];
    assert.deepEqual(
      [...placed].sort(),
      files.map((file) => file.path),
    );
    assert.equal(new Set(placed).size, placed.length);
    assert.deepEqual(plan.notReviewed, ['src/huge.js']);
    assert.deepEqual(
      files.map((file) => [file.path, file.sent]),
      [
        ['.gitignore', 'source'],
        ['lib/c.js', 'source'],
        ['package.json', 'source'],
        ['src/a.js', 'source'],
        ['src/a.test.js', 'source'],
        ['src/b.js', 'source'],
        ['src/huge.js', 'skeleton'],
      ],
    );
  });

  it('starts every reviewer request with the same bytes through the end of the ledger', async () => {
    const { net } = await run([...STANDARD, ...SEND]);
    const END = '</decision-ledger>';
    const prefixes = net.of('reviewer').map((call) => {
      const at = call.raw.indexOf(JSON.stringify(END).slice(1, -1));
      assert.notEqual(at, -1);
      return call.raw.slice(0, at + END.length);
    });
    assert.equal(new Set(prefixes).size, 1);
    const [prefix] = prefixes;
    assert.ok(prefix.includes('<codebase-skeleton>'));
    assert.ok(prefix.includes('Arithmetic lives in src'));
    assert.ok(!prefix.includes('<source-file'));
    for (const call of net.of('reviewer')) {
      assert.ok(call.user.indexOf(END) < call.user.indexOf('<source-file'));
    }
  });

  it('grounds a finding as source-verified only against what its call was sent', async () => {
    const { root } = await run([...STANDARD, ...SEND], {
      answers: {
        reviewer: (call) =>
          chatReply({
            findings: call.sent('src/b.js')
              ? [
                  finding({
                    title: 'Seen',
                    evidence: [{ path: 'src/b.js', symbol: 'b' }],
                  }),
                  finding({
                    title: 'Unseen',
                    dimension: 'shortcut',
                    evidence: [{ path: 'src/a.js', symbol: 'add' }],
                  }),
                  finding({
                    title: 'Phantom',
                    evidence: [{ path: 'nope.js' }],
                  }),
                ]
              : [],
          }),
      },
    });
    const { findings, markdown } = report(root);
    assert.deepEqual(
      findings.map((f) => [titles([f])[0], f.rawFields.verified]),
      [
        ['Seen', 'source'],
        ['Unseen', 'skeleton-only'],
      ],
    );
    assert.match(markdown, /Dropped "Phantom": ungrounded/);
    assert.deepEqual(
      artifact(root, 'findings.json').kept.map((f) => f.id),
      ['F1', 'F2'],
    );
  });

  it('keeps the opt-in challenger, and challenges nothing without one', async () => {
    const answers = { reviewer: reviewerAnswers };
    const plain = await run([...STANDARD, ...SEND], { answers });
    assert.equal(plain.net.of('challenge').length, 0);
    assert.deepEqual(
      report(plain.root).findings.map((f) => f.rawFields['survived challenge']),
      ['not run', 'not run', 'not run'],
    );

    const challenged = await run(
      [...STANDARD, ...SEND, '--challenge-provider', 'gemini'],
      {
        answers: {
          ...answers,
          challenge: () =>
            chatReply({
              verdicts: [
                { id: 'F1', counter: 'no', stylistic: false },
                { id: 'F2', counter: 'taste', stylistic: true },
                { id: 'F3', counter: 'no', stylistic: false },
              ],
            }),
        },
      },
    );
    assert.equal(challenged.code, 0, challenged.stderr);
    assert.equal(challenged.net.of('challenge', 'gemini').length, 1);
    assert.equal(challenged.net.of('synthesis').length, 0);
    const { findings, markdown } = report(challenged.root);
    assert.deepEqual(titles(findings), ['Shared', 'Solo two']);
    assert.match(markdown, /Dropped "Solo": challenge: a stylistic preference/);
  });

  it('reviews only what a scope glob selects', async () => {
    const { net } = await run([...STANDARD, ...SEND, '--scope', 'src/a.js']);
    assert.deepEqual(
      net
        .of('reviewer')
        .map((call) => Object.keys(FILES).filter((file) => call.sent(file))),
      [['src/a.js', 'src/a.test.js']],
    );
  });
});

describe('fleet mode', () => {
  const sendFleet = (answers = {}, argv = []) =>
    run([...FLEET, ...SEND, ...argv], {
      answers: { reviewer: reviewerAnswers, ...answers },
    });

  it('reviews each partition with each provider, the ledger and synthesis by the first', async () => {
    const result = await sendFleet();
    assert.equal(result.code, 0, result.stderr);
    const { net } = result;
    assert.equal(net.of('ledger', 'openai').length, 1);
    assert.equal(net.of('ledger', 'gemini').length, 0);
    for (const provider of ['openai', 'gemini']) {
      assert.deepEqual(
        net
          .of('reviewer', provider)
          .map((call) => Object.keys(FILES).filter((file) => call.sent(file))),
        PARTITIONS,
        provider,
      );
    }
    assert.equal(net.of('synthesis', 'openai').length, 1);
    assert.equal(net.of('synthesis', 'gemini').length, 0);
    assert.deepEqual(
      [
        ...new Set(
          net.of('reviewer').map((call) => call.user.split('<source-file')[0]),
        ),
      ].length,
      1,
    );
  });

  it('challenges a finding with the provider that did not raise it, and not one both raised', async () => {
    const { net, root } = await sendFleet();
    assert.equal(net.of('challenge', 'openai').length, 0);
    const [challenge] = net.of('challenge', 'gemini');
    assert.deepEqual(idsIn(challenge.user), ['F2', 'F3']);
    assert.ok(!challenge.user.includes('Shared'));

    const { findings, markdown } = report(root);
    assert.deepEqual(titles(findings), ['Shared', 'Solo', 'Solo two']);
    const [shared, solo] = findings;
    assert.equal(
      shared.rawFields['raised by'],
      'openai (`gpt-6.3-astra`), gemini (`gemini-4-carbon`)',
    );
    assert.equal(shared.rawFields['survived challenge'], 'raised by all');
    assert.equal(solo.rawFields['raised by'], 'openai (`gpt-6.3-astra`)');
    assert.equal(solo.rawFields['survived challenge'], 'yes');
    assert.equal(markdown.match(/— Shared/g).length, 1);
    assert.match(
      markdown,
      /- \*\*Provider:\*\* openai \(`gpt-6\.3-astra`\), gemini \(`gemini-4-carbon`\)\n/,
    );
    assert.match(markdown, /- \*\*Synthesis:\*\* applied\n/);
    assert.match(markdown, /Self-cross-check: kept 3 \/ dropped 0\./);
  });

  it('applies a synthesis reply that only reorders and marks duplicates', async () => {
    const reordered = await sendFleet({
      synthesis: () =>
        chatReply({
          ranking: [
            { id: 'F3', severity: 'medium' },
            { id: 'F2', severity: 'medium' },
            { id: 'F1', severity: 'medium' },
          ],
        }),
    });
    assert.deepEqual(titles(report(reordered.root).findings), [
      'Shared',
      'Solo two',
      'Solo',
    ]);

    const folded = await sendFleet({
      synthesis: () =>
        chatReply({
          ranking: [
            { id: 'F1', severity: 'medium' },
            { id: 'F3', severity: 'medium', duplicateOf: 'F2' },
            { id: 'F2', severity: 'medium' },
          ],
        }),
    });
    const { findings, markdown } = report(folded.root);
    assert.deepEqual(titles(findings), ['Shared', 'Solo']);
    assert.match(markdown, /Self-cross-check: kept 2 \/ dropped 1\./);
    assert.match(markdown, /Dropped "Solo two": synthesis: a duplicate of F2/);
  });

  it('discards a synthesis reply that adds an id, changes a severity or loses a finding', async () => {
    const row = (id, extra = {}) => ({ id, severity: 'medium', ...extra });
    const cases = [
      [
        [row('F3'), row('F2'), row('F1'), row('F9')],
        /names a finding id that does not exist/,
      ],
      [
        [row('F3', { severity: 'high' }), row('F2'), row('F1')],
        /changes a severity/,
      ],
      [[row('F3'), row('F2')], /does not list every finding exactly once/],
      [
        [row('F3'), row('F3'), row('F2'), row('F1')],
        /does not list every finding exactly once/,
      ],
      [
        [
          row('F3', { duplicateOf: 'F2' }),
          row('F2', { duplicateOf: 'F1' }),
          row('F1'),
        ],
        /marks a duplicate of no surviving finding/,
      ],
    ];
    for (const [ranking, reason] of cases) {
      const { root, code } = await sendFleet({
        synthesis: () => chatReply({ ranking }),
      });
      assert.equal(code, 0);
      const { findings, markdown } = report(root);
      assert.deepEqual(titles(findings), ['Shared', 'Solo', 'Solo two']);
      assert.match(markdown, /- \*\*Synthesis:\*\* discarded: the reply /);
      assert.match(markdown, reason);
      assert.deepEqual(
        findings.map((f) => f.severity),
        ['medium', 'medium', 'medium'],
      );
    }
  });

  it('keeps its own order when the synthesis reply carries text it may not, or the call fails', async () => {
    const wordy = await sendFleet({
      synthesis: () =>
        chatReply({
          ranking: [{ id: 'F1', severity: 'medium', title: 'Rewritten' }],
        }),
    });
    assert.equal(wordy.net.of('synthesis').length, 2);
    const first = report(wordy.root);
    assert.deepEqual(titles(first.findings), ['Shared', 'Solo', 'Solo two']);
    assert.match(
      first.markdown,
      /Synthesis:\*\* discarded: the synthesis failed validation twice/,
    );
    assert.ok(!first.markdown.includes('Rewritten'));

    const failed = await sendFleet({ synthesis: () => response(400, 'no') });
    assert.equal(failed.code, 0, failed.stderr);
    assert.match(
      read(failed.root, REPORT),
      /Synthesis:\*\* discarded: .*answered 400/,
    );
  });

  it('makes five reviewer calls per partition per provider with --by-dimension', async () => {
    const { net, code } = await sendFleet({}, ['--by-dimension']);
    assert.equal(code, 0);
    const dimensions = [
      'decisions',
      'author-bias',
      'shortcut',
      'concept-duplication',
      'test-assumptions',
    ];
    for (const provider of ['openai', 'gemini']) {
      const calls = net.of('reviewer', provider);
      assert.equal(calls.length, 15);
      for (const files of PARTITIONS) {
        assert.deepEqual(
          calls
            .filter((call) => call.sent(files.at(-1)))
            .map(
              (call) =>
                /report only the `([a-z-]+)` dimension\.$/.exec(call.user)[1],
            ),
          dimensions,
        );
      }
    }
  });

  it('refuses one provider, and refuses several providers outside fleet', async () => {
    const lone = await run([
      '--provider',
      'openai',
      '--mode',
      'fleet',
      ...SEND,
    ]);
    assert.equal(lone.code, 1);
    assert.match(lone.stderr, /--mode fleet needs two or more providers/);
    assert.deepEqual(lone.net.calls, []);
    for (const mode of ['quick', 'standard']) {
      const many = await run([...FLEET.slice(0, 4), '--mode', mode, ...SEND]);
      assert.equal(many.code, 1);
      assert.match(
        many.stderr,
        new RegExp(`--mode ${mode} takes one --provider`),
      );
      assert.deepEqual(many.net.calls, []);
    }
  });

  it('ignores a challenge provider: the providers challenge each other', async () => {
    const { net, code } = await sendFleet({}, [
      '--challenge-provider',
      'openrouter',
    ]);
    assert.equal(code, 0);
    assert.ok(net.calls.every((call) => call.provider !== undefined));
  });
});

describe('token budget', () => {
  /** Each reviewer reply reports a spend that leaves no room for the next. */
  const costly = {
    reviewer: () => chatReply({ findings: [] }, { prompt_tokens: 11000 }),
  };
  const BUDGET = ['--budget-tokens', '12500', '--send'];

  it('refuses to send without --budget-tokens, before any request', async () => {
    for (const argv of [STANDARD, FLEET]) {
      const result = await run([...argv, '--send']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /missing required input --budget-tokens/);
      assert.deepEqual(result.net.calls, []);
    }
  });

  it('refuses at the consent screen when the wizard left the budget unset', async () => {
    const root = copyGitRepo(template);
    const term = fakeTerminal([
      '2',
      '1',
      ...['', '', '', '', '', '', ''],
      '-',
      '',
      'y',
    ]);
    const net = routedFetch({});
    let stderr = '';
    const code = await runCli({
      argv: [],
      cwd: root,
      env: KEYS,
      fetchImpl: async (url, init) =>
        init.method === 'GET'
          ? response(200, { data: [] })
          : net.fetchImpl(url, init),
      sleep: async () => {},
      stdin: term.input,
      stdout: term.output,
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 1);
    assert.deepEqual(term.unused(), []);
    const offered = /--budget-tokens \[(\d+), - for none\]: /.exec(term.text());
    assert.ok(Number(offered[1]) > 0);
    assert.match(
      term.text(),
      /budget: not set; --budget-tokens \d+ is the estimate plus a quarter/,
    );
    assert.match(
      stderr,
      /refusing to send: --mode standard needs --budget-tokens/,
    );
    assert.deepEqual(net.calls, []);
  });

  it('offers the estimate plus a quarter as the wizard default and sends within it', async () => {
    const root = copyGitRepo(template);
    const term = fakeTerminal([
      'standard',
      '1',
      ...['', '', '', '', '', ''],
      ...['', '', ''],
      'y',
    ]);
    const net = routedFetch({});
    const code = await runCli({
      argv: [],
      cwd: root,
      env: KEYS,
      fetchImpl: async (url, init) =>
        init.method === 'GET'
          ? response(200, { data: [] })
          : net.fetchImpl(url, init),
      sleep: async () => {},
      stdin: term.input,
      stdout: term.output,
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    const { tokenEstimate, plan } = artifact(root, 'manifest.json');
    assert.equal(plan.suggestedBudget, Math.ceil(tokenEstimate * 1.25));
    assert.equal(plan.budgetTokens, plan.suggestedBudget);
    assert.match(
      term.text(),
      new RegExp(`budget: ${plan.suggestedBudget} tokens`),
    );
    assert.match(term.text(), /reviewer calls: openai 1\n/);
    assert.equal(net.of('reviewer').length, 1);
  });

  it('a fleet picked in the wizard sends reviewer calls to every provider chosen', async () => {
    const root = copyGitRepo(template);
    const term = fakeTerminal([
      'fleet',
      '1 2',
      ...['', '', '', '', ''],
      ...['y', '', ''],
      'y',
    ]);
    const net = routedFetch({});
    let stderr = '';
    const code = await runCli({
      argv: [],
      cwd: root,
      env: KEYS,
      fetchImpl: async (url, init) =>
        init.method === 'GET'
          ? response(200, { data: [] })
          : net.fetchImpl(url, init),
      sleep: async () => {},
      stdin: term.input,
      stdout: term.output,
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(term.unused(), []);
    assert.ok(!term.text().includes('--challenge-provider'));
    assert.match(term.text(), /reviewer calls: openai 5, gemini 5\n/);
    assert.equal(net.of('reviewer', 'openai').length, 5);
    assert.equal(net.of('reviewer', 'gemini').length, 5);
    assert.ok(
      term.text().lastIndexOf('--send [y/N]: ') >
        term.text().indexOf('Ready to send:'),
    );
    assert.deepEqual(artifact(root, 'manifest.json').providers.length, 2);
  });

  it('refuses to send a partitioned run that has no source file to review', async () => {
    const quiet = [...STANDARD, '--since', 'HEAD', '--scope', 'full'];
    const sent = await run([...quiet, ...SEND]);
    assert.equal(sent.code, 1);
    assert.match(
      sent.stderr,
      /refusing to send: --mode standard has no source file to review/,
    );
    assert.deepEqual(sent.net.calls, []);
    const dry = await run(quiet);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /partitions: 0 /);
  });

  it('re-asks a budget or a concurrency that is not a whole number', async () => {
    const root = copyGitRepo(template);
    const term = fakeTerminal([
      'standard',
      '1',
      ...['', '', '', '', '', '', ''],
      'lots',
      '-5',
      '',
      '0',
      '2',
      'n',
    ]);
    const net = routedFetch({});
    let stderr = '';
    const code = await runCli({
      argv: [],
      cwd: root,
      env: KEYS,
      fetchImpl: async (url, init) =>
        init.method === 'GET'
          ? response(200, { data: [] })
          : net.fetchImpl(url, init),
      sleep: async () => {},
      stdin: term.input,
      stdout: term.output,
      stderr: { write: (s) => (stderr += s) },
    });
    assert.equal(code, 0, stderr);
    assert.deepEqual(term.unused(), []);
    assert.match(
      term.text(),
      /takes a whole number of 1 or more \(got "lots"\)/,
    );
    assert.match(term.text(), /takes a whole number of 1 or more \(got "-5"\)/);
    assert.match(term.text(), /takes a whole number of 1 or more \(got "0"\)/);
    assert.ok(!term.text().includes('--resume'), 'no stored run to resume');
    const { answers } = JSON.parse(
      read(root, path.join(OUTSIDE, 'last-answers.json')),
    );
    assert.equal(answers.concurrency, '2');
    assert.ok(Number(answers.budgetTokens) > 0);
    assert.deepEqual(net.calls, []);
  });

  it('offers the stored runs as the resume choices and takes only one of them', async () => {
    const root = copyGitRepo(template);
    const first = await run([...STANDARD, ...SEND], { root });
    assert.equal(first.code, 0, first.stderr);
    const [stored] = runIds(root);
    const term = fakeTerminal([
      'standard',
      '1',
      ...['', '', '', '', '', '', '', '', ''],
      'not-a-run',
      '1',
      'n',
    ]);
    const code = await runCli({
      argv: [],
      cwd: root,
      env: KEYS,
      fetchImpl: async () => response(200, { data: [] }),
      sleep: async () => {},
      stdin: term.input,
      stdout: term.output,
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.deepEqual(term.unused(), []);
    assert.ok(term.text().includes(`  1) ${stored}\n--resume`));
    assert.match(term.text(), /pick 1-1 or type a listed name/);
  });

  it('stops before the call that would cross the budget, reports partial and exits 3', async () => {
    const result = await run([...STANDARD, ...BUDGET], { answers: costly });
    assert.equal(result.code, 3, result.stderr);
    assert.equal(result.net.of('ledger').length, 1);
    assert.equal(result.net.of('reviewer').length, 1);
    const { markdown } = report(result.root);
    assert.match(
      markdown,
      /- \*\*Status:\*\* Partial: budget reached, 1 of 3 partitions reviewed\n/,
    );
    assert.match(markdown, /- \*\*Tokens spent:\*\* 11140 of a 12500 budget\n/);
    assert.match(
      result.stdout,
      /partial: budget reached with 1 of 3 partitions reviewed/,
    );
    const lines = result.stdout.match(/^\[outside-review\] call .*$/gm);
    assert.match(
      lines[0],
      /^\[outside-review\] call 1 of 4: ledger-1 \(openai\) 100 in \/ 20 out; 120 of 12,500 budget tokens$/,
    );
    assert.match(
      lines[1],
      /^\[outside-review\] call 2 of 4: review-\S+-1 \(openai\) 11,000 in \/ 20 out; 11,140 of 12,500 budget tokens$/,
    );
    assert.match(
      lines[2],
      /^\[outside-review\] call 3 of 4: review-\S+-1 \(openai\) not sent: the token budget is reached; 11,140 of 12,500 budget tokens$/,
    );
    assert.match(
      result.stdout,
      new RegExp(`--resume ${runIds(result.root)[0]} `),
    );
  });

  it('reports no partition reviewed when the ledger call itself does not fit', async () => {
    const result = await run([...STANDARD, '--budget-tokens', '10', '--send']);
    assert.equal(result.code, 3, result.stderr);
    assert.deepEqual(result.net.calls, []);
    assert.match(
      read(result.root, REPORT),
      /Partial: budget reached, 0 of 3 partitions reviewed/,
    );
  });

  it('resumes a run from its stored replies, requesting only what is missing', async () => {
    const first = await run([...STANDARD, ...BUDGET], { answers: costly });
    const [runId] = runIds(first.root);
    const second = await run(
      [...STANDARD, '--budget-tokens', '30000', '--send', '--resume', runId],
      { answers: costly, root: first.root },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(runIds(first.root), [runId]);
    assert.equal(second.net.of('ledger').length, 0);
    assert.deepEqual(
      second.net
        .of('reviewer')
        .map((call) => Object.keys(FILES).filter((file) => call.sent(file))),
      PARTITIONS.slice(1),
    );
    const { markdown } = report(first.root);
    assert.match(markdown, /- \*\*Calls:\*\* made 2 \/ cached 2\n/);
    assert.match(markdown, /- \*\*Tokens spent:\*\* 22040 of a 30000 budget\n/);
    assert.doesNotMatch(markdown, /Partial/);

    const stored = walkFiles(path.join(first.root, OUTSIDE, runId, 'calls'));
    assert.equal(stored.length, 4);
    for (const file of stored) {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(!text.includes(TEST_KEY), file);
      assert.doesNotMatch(text, /authorization|bearer/i);
      assert.deepEqual(Object.keys(JSON.parse(text)), ['request', 'reply']);
    }

    const third = await run(
      [...STANDARD, '--budget-tokens', '1', '--send', '--resume', runId],
      { root: first.root },
    );
    assert.equal(third.code, 0, third.stderr);
    assert.deepEqual(third.net.calls, []);
    const reused = third.stdout.match(/^\[outside-review\] call .*$/gm);
    assert.equal(reused.length, 4);
    for (const line of reused) {
      assert.match(
        line,
        /reused from the stored run, no tokens spent; 0 of 1 budget tokens$/,
      );
    }
    assert.match(read(first.root, REPORT), /made 0 \/ cached 4\n/);
    assert.match(read(first.root, REPORT), /Tokens spent:\*\* 0 of a 1 budget/);
  });

  it('refuses a resume that names no stored run, and any resume in quick mode', async () => {
    for (const id of ['20260101T000000000Z', '../outside']) {
      const result = await run([...STANDARD, ...BUDGET, '--resume', id]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /--resume does not name a stored run/);
    }
    const quick = await run(['--provider', 'openai', '--resume', 'x']);
    assert.equal(quick.code, 1);
    assert.match(
      quick.stderr,
      /--resume applies to --mode standard and fleet only/,
    );
  });

  it('rejects a budget or a concurrency that is not a whole number', async () => {
    for (const [flag, value] of [
      ['--budget-tokens', 'lots'],
      ['--budget-tokens', '0'],
      ['--concurrency', '1.5'],
    ]) {
      const result = await run([...STANDARD, flag, value]);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        new RegExp(
          `${flag} takes a whole number of 1 or more \\(got "${value}"\\)`,
        ),
      );
    }
  });

  it('completes when a provider answers 429, retrying under the core backoff', async () => {
    let limited = 0;
    const result = await run([...FLEET, ...SEND], {
      answers: {
        reviewer: (call) => {
          if (call.provider === 'gemini' && limited === 0) {
            limited += 1;
            return response(429, 'slow down');
          }
          return chatReply({ findings: [] });
        },
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.net.of('reviewer', 'gemini').length, 4);
    assert.equal(result.net.of('reviewer', 'openai').length, 3);
    assert.match(read(result.root, REPORT), /Calls:\*\* made 7 \/ cached 0/);
  });
});

describe('ledger', () => {
  it('cuts an oversized ledger to its reserve, keeping the leading decisions', async () => {
    const decisions = Array.from({ length: 60 }, (_, index) => ({
      decision: `Decision ${index} ${'d'.repeat(1000)}`,
      documented: false,
    }));
    const { net, code } = await run([...STANDARD, ...SEND], {
      answers: { ledger: () => chatReply({ decisions }) },
    });
    assert.equal(code, 0);
    const [call] = net.of('reviewer');
    const ledger = /<decision-ledger>\n([\s\S]*)\n<\/decision-ledger>/.exec(
      call.user,
    )[1];
    assert.ok(ledger.length <= 7500 * 4);
    const kept = JSON.parse(ledger);
    assert.ok(kept.length > 0 && kept.length < 60);
    assert.match(kept[0].decision, /^Decision 0 /);
  });

  it('refuses a ledger that carries a secret pattern into the next prompt', async () => {
    const secret = ['sk', 'a1B2'.repeat(8)].join('-');
    const result = await run([...STANDARD, ...SEND], {
      answers: {
        ledger: () =>
          chatReply({
            decisions: [{ decision: `uses ${secret}`, documented: true }],
          }),
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /secret pattern matched at decision-ledger:/);
    assert.ok(!result.stderr.includes(secret));
    assert.equal(result.net.of('reviewer').length, 0);
  });
});

describe('runFleet without a network', () => {
  const PRESETS = loadPresets(makeTempDir('outside-fleet-presets-'));
  const files = [
    { path: 'src/a.js', text: 'export const a = 1;\nexport const z = 26;\n' },
    { path: 'src/b.js', text: 'export const b = 2;\n' },
    {
      path: 'src/long.js',
      text: Array.from(
        { length: 80 },
        (_, index) => `export const n${index + 1} = ${index + 1};\n`,
      ).join(''),
    },
  ];
  /** Evidence the script grounds at `line` of `src/long.js`. */
  const atLine = (line) => ({ path: 'src/long.js', quote: `const n${line} =` });
  const planOf = (values = {}) =>
    planFleet({
      values: {
        mode: 'fleet',
        provider: 'openai',
        providers: ['openai', 'gemini', 'openrouter'],
        budgetTokens: '1000',
        concurrency: '4',
        byDimension: false,
        challengeProvider: null,
        ...values,
      },
      presets: PRESETS,
      tree: {
        files,
        skeleton: { markdown: '# skeleton', whole: [] },
        guidance: null,
      },
      sources: files,
    });
  const at = (path, symbol, extra = {}) =>
    finding({ evidence: [{ path, symbol }], ...extra });
  /** `ask` scripted by the label's role; a role with no script is refused. */
  const scripted = (script) => {
    const asked = [];
    const ask = async (spec) => {
      asked.push(spec);
      const [role] = spec.label.split('-');
      const reply = script[role];
      return typeof reply === 'function' ? reply(spec) : (reply ?? null);
    };
    return { ask, asked };
  };
  const ledger = { decisions: [] };

  it('returns nothing reviewed when the ledger call is refused', async () => {
    const { ask, asked } = scripted({});
    assert.deepEqual(await runFleet(planOf(), ask), {
      kept: [],
      dropped: [],
      synthesis: null,
      partitionsReviewed: 0,
    });
    assert.equal(asked.length, 1);
  });

  it('counts a partition reviewed only when every provider answered for it', async () => {
    const { ask } = scripted({
      ledger,
      review: (spec) =>
        spec.provider.name === 'gemini' ? null : { findings: [] },
    });
    assert.equal((await runFleet(planOf(), ask)).partitionsReviewed, 0);
    const whole = scripted({ ledger, review: { findings: [] } });
    assert.equal((await runFleet(planOf(), whole.ask)).partitionsReviewed, 1);
  });

  it('rotates the challenger among the providers that did not raise a finding', async () => {
    const { ask, asked } = scripted({
      ledger,
      review: (spec) => ({
        findings: {
          openai: [at('src/a.js', 'a'), at('src/b.js', 'b')],
          gemini: [at('src/a.js', 'a')],
          openrouter: [at('src/a.js', 'z', { dimension: 'shortcut' })],
        }[spec.provider.name],
      }),
    });
    const result = await runFleet(planOf(), ask);
    const challenges = asked.filter((spec) =>
      spec.label.startsWith('challenge'),
    );
    assert.deepEqual(
      challenges.map((spec) => [
        spec.provider.name,
        idsIn(spec.messages[1].content),
      ]),
      [
        ['openrouter', ['F1']],
        ['gemini', ['F2']],
        ['openai', ['F4']],
      ],
    );
    assert.deepEqual(
      result.kept.map((f) => [f.id, f.raisedBy, f.survivedChallenge]),
      [
        ['F1', ['openai', 'gemini'], undefined],
        ['F2', ['openai'], undefined],
        ['F4', ['openrouter'], undefined],
      ],
    );
    assert.equal(result.synthesis, 'not run: budget reached');
  });

  it('ignores challenge and ranking fields a reviewer reply tries to set itself', async () => {
    const { ask } = scripted({
      ledger,
      review: (spec) => ({
        findings:
          spec.provider.name === 'openai'
            ? [
                at('src/a.js', 'a', {
                  survivedChallenge: true,
                  raisedBy: ['everyone'],
                  id: 'F99',
                }),
              ]
            : [],
      }),
    });
    const { kept } = await runFleet(planOf(), ask);
    assert.deepEqual(
      kept.map((f) => [f.id, f.raisedBy, f.survivedChallenge]),
      [['F1', ['openai'], undefined]],
    );
  });

  it('refuses to forward model text that matches a secret pattern', async () => {
    const secret = ['sk', 'a1B2'.repeat(8)].join('-');
    const leaky = { findings: [at('src/a.js', 'a', { title: secret })] };
    const challenge = scripted({
      ledger,
      review: (spec) =>
        spec.provider.name === 'openai' ? leaky : { findings: [] },
    });
    await assert.rejects(
      runFleet(planOf(), challenge.ask),
      /matched at challenge:/,
    );

    const everyone = scripted({
      ledger,
      review: (spec) => ({
        findings: [
          ...leaky.findings,
          at('src/b.js', 'b', { title: `${spec.provider.name}` }),
        ],
      }),
    });
    const result = await runFleet(planOf(), everyone.ask);
    assert.match(
      result.synthesis,
      /^discarded: refusing to send: .* matched at synthesis:/,
    );
    assert.equal(result.kept.length, 2);
  });

  it('throws the first failure only after every call in flight has settled', async () => {
    let settled = 0;
    const { ask } = scripted({
      ledger,
      review: async (spec) => {
        if (spec.provider.name === 'openai') throw new Error('openai down');
        await new Promise((resolve) => setImmediate(resolve));
        settled += 1;
        return { findings: [] };
      },
    });
    await assert.rejects(runFleet(planOf(), ask), /openai down/);
    assert.equal(settled, 2);
  });

  it('plans calls per role per provider, and prints them', () => {
    const plan = planOf({ byDimension: true });
    assert.deepEqual(plan.manifest.plan.calls, {
      ledger: { openai: 1 },
      reviewer: { openai: 5, gemini: 5, openrouter: 5 },
      challenge: { openai: 1, gemini: 1, openrouter: 1 },
      synthesis: { openai: 1 },
    });
    assert.equal(plan.manifest.calls, 20);
    assert.deepEqual(planLines(plan.manifest), [
      `  partitions: 1 (3 files, ${plan.partitions[0].tokens} source tokens)`,
      '  not reviewed: 0 files too large for a partition',
      '  ledger calls: openai 1',
      '  reviewer calls: openai 5, gemini 5, openrouter 5',
      '  challenge calls: openai 1, gemini 1, openrouter 1',
      '  synthesis calls: openai 1',
      '  budget: 1000 tokens',
    ]);
    const standard = planOf({ mode: 'standard', providers: ['openai'] });
    assert.deepEqual(planLines(standard.manifest).slice(4, 6), [
      '  challenge calls: none',
      '  synthesis calls: none',
    ]);
    assert.deepEqual(planLines({}), []);
  });

  it('refuses a skeleton that leaves no room in the smallest context', () => {
    assert.throws(
      () => planOf({ contextTokens: '9000' }),
      /refusing to send: the payload is about \d+ tokens, over the 5400-token limit/,
    );
  });
  /** What each provider raises, by name; the run's kept findings come back. */
  const raise = async (byProvider) => {
    const { ask, asked } = scripted({
      ledger,
      review: (spec) => ({ findings: byProvider[spec.provider.name] ?? [] }),
    });
    const { kept } = await runFleet(planOf(), ask);
    return { kept, asked };
  };

  it('folds findings on one path and dimension whose lines overlap, uniting who raised them', async () => {
    const { kept, asked } = await raise({
      openai: [finding({ evidence: [atLine(10)] })],
      gemini: [finding({ evidence: [atLine(14)] })],
      openrouter: [finding({ evidence: [atLine(12)] })],
    });
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, 'F1');
    assert.deepEqual(kept[0].evidence, [{ path: 'src/long.js', line: 10 }]);
    assert.deepEqual(kept[0].raisedBy, ['openai', 'gemini', 'openrouter']);
    assert.equal(kept[0].survivedChallenge, 'raised by all');
    assert.ok(!asked.some((spec) => spec.label.startsWith('challenge')));
  });

  it('keeps apart findings that differ in path, dimension or place', async () => {
    const { kept } = await raise({
      openai: [
        finding({ evidence: [atLine(10)] }),
        finding({ evidence: [{ path: 'src/b.js', symbol: 'b' }] }),
        finding({ evidence: [atLine(10)], dimension: 'shortcut' }),
        finding({ evidence: [atLine(40)] }),
        finding({ evidence: [{ path: 'src/long.js' }] }),
      ],
    });
    assert.equal(kept.length, 5);
  });

  it('measures a span over every line cited on the primary path only', async () => {
    const { kept } = await raise({
      openai: [
        finding({
          evidence: [atLine(10), atLine(60), { path: 'src/a.js', symbol: 'z' }],
        }),
      ],
      gemini: [finding({ evidence: [atLine(64)] })],
      openrouter: [finding({ evidence: [atLine(70)] })],
    });
    assert.deepEqual(
      kept.map((f) => f.raisedBy),
      [['openai', 'gemini'], ['openrouter']],
    );
  });

  it('folds two findings that both cite the path with no line', async () => {
    const { kept } = await raise({
      openai: [finding({ evidence: [{ path: 'src/long.js' }] })],
      gemini: [finding({ evidence: [{ path: 'src/long.js' }] })],
    });
    assert.deepEqual(
      kept.map((f) => f.raisedBy),
      [['openai', 'gemini']],
    );
  });
  it('gives a folded finding the gravest severity any reviewer gave it', async () => {
    const { kept } = await raise({
      openai: [finding({ evidence: [atLine(10)], severity: 'low' })],
      gemini: [finding({ evidence: [atLine(12)], severity: 'high' })],
      openrouter: [finding({ evidence: [atLine(11)], severity: 'info' })],
    });
    assert.deepEqual(
      kept.map((f) => [f.severity, f.raisedBy.length]),
      [['high', 3]],
    );
  });

  it('discards a synthesis reply that folds a finding into one of another severity', async () => {
    const { ask } = scripted({
      ledger,
      review: (spec) => ({
        findings:
          spec.provider.name === 'openai'
            ? [
                at('src/a.js', 'a', { severity: 'high' }),
                at('src/b.js', 'b', { severity: 'low' }),
              ]
            : [],
      }),
      challenge: { verdicts: [] },
      synthesis: {
        ranking: [
          { id: 'F2', severity: 'low' },
          { id: 'F1', severity: 'high', duplicateOf: 'F2' },
        ],
      },
    });
    const result = await runFleet(planOf(), ask);
    assert.equal(
      result.synthesis,
      'discarded: the reply marks a duplicate of a finding of another severity',
    );
    assert.deepEqual(
      result.kept.map((f) => [f.id, f.severity]),
      [
        ['F1', 'high'],
        ['F2', 'low'],
      ],
    );
    assert.deepEqual(result.dropped, []);
  });

  it('records a folded duplicate as dropped and passes on only who raised it', async () => {
    const { ask } = scripted({
      ledger,
      review: (spec) => ({
        findings:
          {
            openai: [at('src/a.js', 'a')],
            gemini: [at('src/b.js', 'b', { title: 'Twin' })],
          }[spec.provider.name] ?? [],
      }),
      challenge: { verdicts: [] },
      synthesis: {
        ranking: [
          { id: 'F1', severity: 'medium' },
          { id: 'F2', severity: 'medium', duplicateOf: 'F1' },
        ],
      },
    });
    const result = await runFleet(planOf(), ask);
    assert.equal(result.synthesis, 'applied');
    assert.deepEqual(
      result.kept.map((f) => [f.id, f.raisedBy, f.evidence[0].path]),
      [['F1', ['openai', 'gemini'], 'src/a.js']],
    );
    assert.deepEqual(result.dropped, [
      { id: 'F2', title: 'Twin', reason: 'synthesis: a duplicate of F1' },
    ]);
  });
});
