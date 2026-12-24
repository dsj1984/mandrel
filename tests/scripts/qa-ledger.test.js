/**
 * `qa-ledger.js` — the one command behind the three QA workflows, driven end
 * to end against a fixture project and a fake issue client. The last block
 * runs every command line those workflows show, as they show it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractProvenanceFooters,
  fingerprintFooter,
  parseFingerprintFooter,
} from '../../.agents/scripts/lib/findings/route-finding.js';
import { assemblePlanStories } from '../../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import { itemFingerprint } from '../../.agents/scripts/lib/qa/triage-seed.js';
import { serialize } from '../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runQaLedger } from '../../.agents/scripts/qa-ledger.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SCRIPT = path.join(REPO_ROOT, '.agents/scripts/qa-ledger.js');

const ENVIRONMENTS = {
  local: {
    baseUrl: 'http://localhost:3000',
    signInSeam: { urlTemplate: '/dev/sign-in-as/{persona}' },
  },
  staging: {
    baseUrl: 'https://staging.example.test',
    database: { urlEnv: 'STAGING_DB' },
  },
};

const SWEEP_QA = {
  environments: ENVIRONMENTS,
  fixturesManifest: 'tests/fixtures/personas.json',
  personas: ['admin'],
  designTokens: 'src/tokens.css',
  consoleAllowlist: ['[HMR]'],
  gherkinLint: {
    scopes: {
      web: { featureRoots: ['apps/web/features'], stepRoots: ['s'] },
      admin: { featureRoots: ['apps/admin/features'], stepRoots: ['s'] },
    },
  },
};

let repoRoot;
let issues;
let searches;

function writeFeature(rel, title, tag) {
  const file = path.join(repoRoot, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `Feature: F\n\n  ${tag}\n  Scenario: ${title}\n    Then it shows\n`,
  );
}

function configWith(qa) {
  return {
    project: { paths: { tempRoot: path.join(repoRoot, 'temp') } },
    github: { owner: 'acme', repo: 'shop' },
    ...(qa ? { qa } : {}),
  };
}

/** Issues whose body holds the queried sha, as GitHub search answers. */
const workingClient = () => ({
  searchIssues: async ({ query }) => {
    searches.push(query);
    return issues.filter((issue) => issue.body.includes(query));
  },
});

const downClient = () => ({
  searchIssues: async ({ query }) => {
    searches.push(query);
    throw new Error('connect ECONNREFUSED\nfor ops@example.com');
  },
});

function run(argv, { qa = SWEEP_QA, input, ...deps } = {}) {
  return runQaLedger(argv, {
    config: configWith(qa),
    env: {},
    repoRoot,
    readStdin: () =>
      typeof input === 'string' ? input : JSON.stringify(input),
    makeProvider: workingClient,
    ...deps,
  });
}

const ledgerFile = () => path.join(repoRoot, 'temp', 'qa', 's1.ndjson');
const ledgerText = () => fs.readFileSync(ledgerFile(), 'utf8');
const add = (input, deps) =>
  run(['add', '--session-id', 's1'], { input, ...deps });
const triage = (args = [], deps = {}) =>
  run(['triage', '--session-id', 's1', ...args], deps);
const start = (args = [], deps = {}) =>
  run(['start', '--mode', 'explore', '--session-id', 's1', ...args], deps);

function seedLedger(text) {
  fs.mkdirSync(path.dirname(ledgerFile()), { recursive: true });
  fs.writeFileSync(ledgerFile(), text);
}

function captured(overrides = {}) {
  return {
    title: 'Save stays disabled on a valid form',
    class: 'product-bug',
    severity: 'high',
    evidence: 'Every field is valid and Save is disabled',
    coverage: '/invoices/new',
    missingTest: null,
    locus: 'src/invoices/form.js:42',
    ...overrides,
  };
}

beforeEach(() => {
  repoRoot = makeTempDir('qa-ledger-cli-');
  issues = [];
  searches = [];
});

describe('qa-ledger start', () => {
  it('prints one envelope and writes nothing', async () => {
    const out = await start(['--env', 'staging']);
    assert.equal(out.sessionId, 's1');
    assert.equal(out.ledgerPath, ledgerFile());
    assert.equal(out.resumed, false);
    assert.deepEqual(out.backlog, []);
    assert.deepEqual(out.environment, {
      name: 'staging',
      baseUrl: 'https://staging.example.test',
      signInSeam: null,
      allowWrites: false,
      database: { urlEnv: 'STAGING_DB', allowAudit: false },
      isDefault: false,
    });
    assert.deepEqual(out.environments, [
      { name: 'local', baseUrl: 'http://localhost:3000' },
      { name: 'staging', baseUrl: 'https://staging.example.test' },
    ]);
    assert.deepEqual(out.personas, { admin: {} });
    assert.equal(out.designTokens, 'src/tokens.css');
    assert.deepEqual(fs.readdirSync(repoRoot), []);
  });

  it('marks an environment nobody chose, and keeps its sign-in seam', async () => {
    const { environment } = await start();
    assert.equal(environment.name, 'local');
    assert.equal(environment.isDefault, true);
    assert.equal(environment.allowWrites, true);
    assert.deepEqual(environment.signInSeam, ENVIRONMENTS.local.signInSeam);
  });

  it('invents a session id when none is given', async () => {
    const { sessionId } = await run(['start', '--mode', 'assist']);
    assert.match(sessionId, /^qa-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);
  });

  for (const mode of ['explore', 'assist']) {
    it(`${mode} starts with environments declared and no feature folder`, async () => {
      const out = await run(['start', '--mode', mode], {
        qa: { environments: ENVIRONMENTS },
      });
      assert.equal(out.environment.name, 'local');
      assert.equal(out.scenarios, undefined);
      assert.equal(out.selectable, undefined);
    });
  }

  it('sweeps the feature folders of every app, in a stable order', async () => {
    writeFeature('apps/web/features/login.feature', 'Web login', '@smoke');
    writeFeature('apps/admin/features/users.feature', 'Users', '@smoke');
    const sweep = (...selectors) =>
      run([
        'start',
        '--mode',
        'run',
        ...selectors.flatMap((s) => ['--selector', s]),
      ]);

    const { scenarios } = await sweep('tag:@smoke');
    assert.deepEqual(scenarios, [
      {
        file: 'apps/admin/features/users.feature',
        line: 4,
        title: 'Users',
        tags: ['@smoke'],
      },
      {
        file: 'apps/web/features/login.feature',
        line: 4,
        title: 'Web login',
        tags: ['@smoke'],
      },
    ]);
    const union = await sweep('feature:login', 'feature:users', 'tag:@smoke');
    assert.deepEqual(union.scenarios, scenarios);
    await assert.rejects(sweep('tag:@nope'), /no scenarios matched/);

    const { selectable } = await sweep();
    assert.deepEqual(selectable, {
      features: [
        'apps/admin/features/users.feature',
        'apps/web/features/login.feature',
      ],
      domains: [],
      tags: ['@smoke'],
    });
  });

  it('stops with the message that says how to add a qa block', async () => {
    for (const mode of ['run', 'explore', 'assist']) {
      await assert.rejects(
        run(['start', '--mode', mode], { qa: null }),
        /has not bound the QA harness — add a `qa` block to \.agentrc\.json/,
      );
    }
  });

  it('refuses a missing mode, and a selector outside a sweep', async () => {
    await assert.rejects(
      run(['start']),
      /--mode, one of: run, explore, assist/,
    );
    await assert.rejects(run(['start', '--mode', 'x']), /needs --mode/);
    await assert.rejects(
      start(['--selector', 'tag:@a']),
      /use it with --mode run/,
    );
  });
});

describe('qa-ledger add', () => {
  const SECRET = 'Bearer abcdefgh12345678';

  it('redacts every text field before it reaches disk', async () => {
    const { added } = await add(
      captured({
        title: `Title ${SECRET}`,
        evidence: `Seen ${SECRET}`,
        coverage: `/reset?password=hunter2hunter2`,
        missingTest: `A test for ${SECRET}`,
        locus: 'src/a.js:1 for ops@example.com',
        environment: 'ops@example.com',
        method: 'drive',
        notes: `Repro with ${SECRET}`,
      }),
    );
    assert.equal(added[0].id, 'L1');
    for (const text of [ledgerText(), JSON.stringify(added)]) {
      assert.doesNotMatch(text, /abcdefgh12345678|hunter2|ops@example\.com/);
    }
    for (const field of ['title', 'evidence', 'missingTest', 'notes']) {
      assert.match(added[0][field], /\[REDACTED:bearer-token\]/);
    }
  });

  it('rejects the whole call on one bad item, naming the field', async () => {
    await add(captured());
    const before = ledgerText();
    const cases = [
      [{ severity: 'urgent' }, /item 2: `severity` .*critical, high/],
      [{ title: undefined }, /item 2: `title` is required/],
      [{ title: ' ' }, /item 2: `title`/],
      [{ evidence: 7 }, /item 2: `evidence` must be string/],
      [{ mystery: 'x' }, /item 2: `mystery` is not a ledger field/],
      [{ missingTest: undefined }, /item 2: `missingTest` is required/],
      [{ relates: ['x'] }, /item 2: `relates\.0`/],
      [{ id: 'L9' }, /item 2: `id` is set by the ledger/],
      [{ disposition: 'file' }, /item 2: `disposition` is set by the ledger/],
    ];
    for (const [overrides, message] of cases) {
      await assert.rejects(add([captured(), captured(overrides)]), message);
      assert.equal(ledgerText(), before);
    }
    await assert.rejects(add([null]), /item 1: is not an object/);
    await assert.rejects(add([]), /no item to record/);
    assert.equal(ledgerText(), before);
  });

  it('does not quote input that is not JSON', async () => {
    await assert.rejects(add('password=hunter2 {'), (err) => {
      assert.equal(
        err.message,
        'nothing was recorded — stdin is not valid JSON',
      );
      return true;
    });
  });

  it('never reuses an id, and keeps a partial last line apart', async () => {
    const partial = '{"id":"L7","evidence":"cut o';
    seedLedger(`${JSON.stringify({ ...captured(), id: 'L2' })}\n${partial}`);
    const { added } = await add([captured(), captured()]);
    assert.deepEqual(
      added.map((i) => i.id),
      ['L8', 'L9'],
    );
    assert.equal(ledgerText().split('\n')[1], partial);
    assert.equal((await start()).backlog.length, 3);
  });

  it('records a console error unless the allowlist matches it', async () => {
    const log = [
      { level: 'error', text: '[HMR] update failed' },
      { level: 'warning', text: 'deprecated' },
      { level: 'error', text: `TypeError: total ${SECRET}\n  at a.js` },
    ];
    const { added } = await run(
      ['add', '--session-id', 's1', '--console', '--surface', '/invoices'],
      { input: log },
    );
    assert.equal(added.length, 1);
    assert.equal(
      added[0].title,
      'TypeError: total Bearer [REDACTED:bearer-token]',
    );
    assert.equal(added[0].coverage, '/invoices');
    assert.equal(added[0].class, 'product-bug');
    assert.equal(added[0].severity, 'medium');
    assert.doesNotMatch(ledgerText(), /abcdefgh12345678/);

    const overridden = await run(
      [
        ...['add', '--session-id', 's1', '--console'],
        ...['--class', 'tooling-dx', '--severity', 'low'],
        ...['--environment', 'staging'],
      ],
      { input: log },
    );
    assert.equal(overridden.added[0].class, 'tooling-dx');
    assert.equal(overridden.added[0].severity, 'low');
    assert.equal(overridden.added[0].environment, 'staging');
  });

  it('records nothing from a clean console log', async () => {
    const args = ['add', '--session-id', 's1', '--console'];
    assert.deepEqual((await run(args, { input: [] })).added, []);
    assert.equal(fs.existsSync(ledgerFile()), false);
  });

  it('refuses a console log it cannot judge', async () => {
    const args = ['add', '--session-id', 's1', '--console'];
    await assert.rejects(run(args, { input: {} }), /JSON array of/);
    await assert.rejects(
      run(args, { input: [{ level: 'log', text: 'a' }, 'raw text'] }),
      /console message 2 has no `level`/,
    );
  });

  it('refuses a console flag on a plain item', async () => {
    await assert.rejects(
      run(['add', '--session-id', 's1', '--surface', 'x'], {
        input: captured(),
      }),
      /--surface applies to --console only/,
    );
  });

  it('needs the session start printed, by flag or environment', async () => {
    await assert.rejects(run(['add'], { input: captured() }), /--session-id/);
    const { sessionId } = await run(['add'], {
      input: captured(),
      env: { QA_SESSION_ID: 's1' },
    });
    assert.equal(sessionId, 's1');
  });
});

describe('qa-ledger triage', () => {
  function fileIssue(number, body, state = 'open') {
    const html_url = `https://github.com/acme/shop/issues/${number}`;
    issues.push({ number, state, body, html_url });
  }

  it('gives unrelated items of one severity their own answer', async () => {
    const { added } = await add([
      captured(),
      captured({ title: 'Totals are wrong' }),
    ]);
    assert.notEqual(itemFingerprint(added[0]), itemFingerprint(added[1]));
    fileIssue(90, fingerprintFooter(itemFingerprint(added[0])));

    const { items } = await triage();
    assert.deepEqual(
      items.map((i) => [i.id, i.github]),
      [
        [
          'L1',
          {
            checked: true,
            decision: 'update-existing',
            issue: {
              number: 90,
              state: 'open',
              url: 'https://github.com/acme/shop/issues/90',
            },
          },
        ],
        ['L2', { checked: true, decision: 'new', issue: null }],
      ],
    );
  });

  it('knows an item by title, surface, root-cause file and class', () => {
    const sha = itemFingerprint(captured());
    const same = [
      { severity: 'low' },
      { evidence: 'Worded another way' },
      { locus: './src/invoices/form.js:99:3' },
      { locus: 'src\\invoices\\form.js#L42' },
      { locus: 'src/invoices/form.js' },
    ];
    for (const overrides of same) {
      assert.equal(itemFingerprint(captured(overrides)), sha);
    }
    const different = [
      { title: 'Another problem' },
      { coverage: '/orders/new' },
      { locus: 'src/orders/form.js:42' },
      { locus: undefined },
      { class: 'test-gap' },
    ];
    for (const overrides of different) {
      assert.notEqual(itemFingerprint(captured(overrides)), sha);
    }
  });

  it('knows an older item with no title by its evidence line', () => {
    const older = (evidence) => captured({ title: undefined, evidence });
    assert.notEqual(itemFingerprint(older('A')), itemFingerprint(older('B')));
    assert.equal(
      itemFingerprint(older('A')),
      itemFingerprint(captured({ title: 'A' })),
    );
  });

  it('still matches after a regrade and a new item of the same class', async () => {
    const [item] = (await add(captured())).added;
    fileIssue(91, fingerprintFooter(itemFingerprint(item)), 'closed');
    seedLedger(`${JSON.stringify({ ...item, severity: 'low' })}\n`);
    await add(captured({ title: 'A sibling' }));
    const { items } = await triage();
    assert.equal(items[0].github.decision, 'regression-of-closed');
    assert.equal(items[0].github.issue.number, 91);
    assert.equal(items[1].github.decision, 'new');
  });

  it('says items are unchecked when GitHub is down, and still records decisions', async () => {
    await add([captured(), captured({ title: 'Another' })]);
    const { items } = await triage([], { makeProvider: downClient });
    for (const { github } of items) {
      assert.deepEqual(github, {
        checked: false,
        reason: 'connect ECONNREFUSED',
      });
    }
    assert.equal(searches.length, 1, 'one failure is not asked again');

    const noClient = () => {
      throw new Error('no github block');
    };
    const unbuilt = await triage([], { makeProvider: noClient });
    assert.equal(unbuilt.items[1].github.reason, 'no github block');

    const { decided } = await triage(['--decide', 'L1=file,L2=dismiss'], {
      makeProvider: noClient,
    });
    assert.deepEqual(decided, [
      { id: 'L1', disposition: 'file' },
      { id: 'L2', disposition: 'dismiss' },
    ]);
  });

  it('offers a filed item again until its Story is recorded', async () => {
    await add(['A', 'B', 'C', 'D'].map((title) => captured({ title })));
    await triage(['--decide', 'L1=file, L2=defer, L3=dismiss']);
    const open = async () => (await start()).backlog.map((i) => i.id);
    assert.deepEqual(await open(), ['L1', 'L2', 'L4']);

    const { linked } = await triage(['--link', 'L1=#4712']);
    assert.deepEqual(linked, [
      {
        id: 'L1',
        routedTo: {
          issue: 4712,
          url: 'https://github.com/acme/shop/issues/4712',
          kind: 'story',
        },
      },
    ]);
    assert.deepEqual(await open(), ['L2', 'L4']);
    assert.equal((await start()).resumed, true);

    const before = ledgerText();
    await assert.rejects(
      triage(['--decide', 'L1=file']),
      /L1 already became #4712/,
    );
    assert.equal(ledgerText(), before);
  });

  it('links an undecided item to an issue that already tracks it', async () => {
    await add(captured());
    await triage(['--link', 'L1=90']);
    assert.deepEqual((await start()).backlog, []);
  });

  it('resumes an older ledger and never loses a line it cannot parse', async () => {
    const { title: _title, locus: _locus, ...old } = captured();
    const lines = [
      JSON.stringify({ id: 'L1', ...old }),
      '{"id":"L2","evidence":"cut o',
      '"not an item"',
      JSON.stringify({ id: 'L3', ...old, disposition: 'pending' }),
      JSON.stringify({ id: 'L4', ...old, disposition: 'dismiss' }),
    ];
    seedLedger(`${lines.join('\n')}\n`);
    const { backlog, unreadableLines } = await start();
    assert.deepEqual(backlog, [
      { id: 'L1', ...old },
      { id: 'L3', ...old, disposition: 'pending' },
    ]);
    assert.equal(unreadableLines, 2);

    await triage(['--decide', 'L3=defer']);
    const after = ledgerText().split('\n');
    assert.deepEqual(after.toSpliced(3, 1), [...lines, ''].toSpliced(3, 1));
    assert.equal(JSON.parse(after[3]).disposition, 'defer');
    assert.deepEqual(fs.readdirSync(path.dirname(ledgerFile())), ['s1.ndjson']);
  });

  it('refuses a decision it cannot place, and writes nothing', async () => {
    await add(captured());
    const before = ledgerText();
    const cases = [
      [['--decide', 'L9=file'], /L9 matches 0 items/],
      [['--decide', 'L1=file,L9=defer'], /L9 matches 0 items/],
      [['--decide', 'L1=maybe'], /"L1=maybe" is not of the form/],
      [['--decide', 'L1=file,L1=defer'], /L1 is given twice/],
      [['--link', 'L1=0'], /is not of the form/],
      [['--decide', 'L1=file', '--link', 'L1=4'], /separate calls/],
    ];
    for (const [args, message] of cases) {
      await assert.rejects(triage(args), message);
      assert.equal(ledgerText(), before);
    }
    await assert.rejects(
      triage(['--link', 'L1=4'], {
        config: { ...configWith(SWEEP_QA), github: undefined },
      }),
      /github\.owner/,
    );
    assert.deepEqual(fs.readdirSync(path.dirname(ledgerFile())), ['s1.ndjson']);
  });

  describe('the plan seed', () => {
    const ticket = (slug, file) => ({
      slug,
      type: 'story',
      title: `Story ${slug}`,
      body: serialize({
        goal: `Goal of ${slug}.`,
        changes: [{ path: file, assumption: 'refactors-existing' }],
        acceptance: [`${slug} works`],
        verify: ['npm test (unit)'],
        reason_to_exist: `Deliver ${slug}`,
      }),
    });

    async function seedOf(decisions) {
      const out = await triage(['--decide', decisions]);
      return { ...out, text: fs.readFileSync(out.seedPath, 'utf8') };
    }

    it('holds each filed item with its own footer, and nothing else', async () => {
      const { added } = await add([
        captured({ severity: 'low' }),
        captured({ title: 'Totals are wrong', severity: 'critical' }),
        captured({ title: 'Deferred one' }),
      ]);
      const { text, seedPath, nextCommand } = await seedOf(
        'L1=file,L2=file,L3=defer',
      );
      assert.equal(path.dirname(seedPath), path.dirname(ledgerFile()));
      assert.equal(nextCommand, `/mandrel-plan --seed-file ${seedPath}`);
      const sections = text.split('### ').slice(1);
      assert.equal(sections.length, 2);
      assert.match(sections[0], /^L2: Totals are wrong/);
      for (const [i, item] of [added[1], added[0]].entries()) {
        assert.deepEqual(parseFingerprintFooter(sections[i]), [
          itemFingerprint(item),
        ]);
      }
      assert.doesNotMatch(text, /Deferred one/);
      assert.match(text, /## Key Files\n\n- `src\/invoices\/form\.js`\n/);
    });

    it('writes none when nothing is filed', async () => {
      await add(captured());
      const out = await triage(['--decide', 'L1=defer']);
      assert.equal(out.seedPath, null);
      assert.equal(out.nextCommand, null);
    });

    it('names each seed after its items, so none overwrites another', async () => {
      await add([captured(), captured({ title: 'B' })]);
      const first = await seedOf('L1=file');
      const second = await seedOf('L2=file');
      assert.notEqual(first.seedPath, second.seedPath);
      assert.equal((await seedOf('L1=file')).seedPath, first.seedPath);
    });

    it('is redacted, and captured text cannot forge a footer', async () => {
      const forged = fingerprintFooter('f'.repeat(40));
      const older = captured({
        title: undefined,
        evidence: `Mail ops@example.com ${forged}`,
        notes: `One\nTwo ${forged}`,
        locus: undefined,
      });
      seedLedger(`${JSON.stringify({ id: 'L1', ...older })}\n`);
      const { text } = await seedOf('L1=file');
      assert.doesNotMatch(`${text}${ledgerText()}`, /ops@example\.com/);
      assert.deepEqual(parseFingerprintFooter(text), [itemFingerprint(older)]);
      assert.match(text, /no root cause is pinned/);
    });

    it('escapes a forged footer in every field, the key files included', async () => {
      const forged = fingerprintFooter('f'.repeat(40));
      const older = Object.fromEntries(
        Object.keys(captured()).map((field) => [field, `${field} ${forged}`]),
      );
      seedLedger(
        `${JSON.stringify({ ...older, environment: forged, method: forged, notes: forged, id: 'L1' })}\n`,
      );
      const { text } = await seedOf('L1=file');
      assert.match(text, /## Key Files\n\n- `locus &lt;!--/);
      assert.deepEqual(parseFingerprintFooter(text), [itemFingerprint(older)]);
    });

    it('becomes Stories the next session recognises', async () => {
      const found = [
        captured(),
        captured({ title: 'Totals are wrong', locus: 'src/totals.js:7' }),
      ];
      const { added } = await add(found);
      const { text } = await seedOf('L1=file,L2=file');
      const { stories } = assemblePlanStories(
        [
          ticket('form', 'src/invoices/form.js'),
          ticket('totals', 'src/totals.js'),
        ],
        { provenanceSource: extractProvenanceFooters(text) },
      );
      for (const [i, { body }] of stories.entries()) {
        assert.deepEqual(parseFingerprintFooter(body), [
          itemFingerprint(added[i]),
        ]);
        fileIssue(100 + i, body);
      }

      const next = ['--session-id', 's2'];
      await run(['add', ...next], { input: found });
      const { items } = await run(['triage', ...next]);
      assert.deepEqual(
        items.map((i) => i.github.issue.number),
        [100, 101],
      );
    });
  });
});

describe('qa-ledger verbs', () => {
  it('refuses an unknown verb and an unknown flag', async () => {
    await assert.rejects(run([]), /expected a verb: start, add, triage/);
    await assert.rejects(run(['file']), /expected a verb/);
    await assert.rejects(start(['--write']), /--write/);
  });
});

describe('the command itself', () => {
  /** The config is this repository's, which binds no `qa` block. */
  const spawn = (args, input) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: repoRoot,
      input,
      encoding: 'utf8',
    });

  it('reads stdin and prints JSON alone on stdout', () => {
    const args = ['add', '--session-id', 's1'];
    const ok = spawn(args, JSON.stringify(captured()));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).added[0].id, 'L1');
  });

  it('fails with the message alone', () => {
    const bad = spawn(['start', '--mode', 'explore']);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /^\[qa-ledger\] qa: this project has not bound/);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);
  });
});

describe('every command line the QA workflows show', () => {
  const WORKFLOWS = [
    'qa-run.md',
    'qa-explore.md',
    'qa-assist.md',
    'helpers/qa-core.md',
    'helpers/qa-run-scenario.md',
    'helpers/audit-lens-core.md',
  ];
  const read = (rel) =>
    fs.readFileSync(path.join(REPO_ROOT, '.agents/workflows', rel), 'utf8');

  /** Fenced bash, dedented, one entry per command with its heredoc. */
  function fencedCommands(text) {
    return [...text.matchAll(/^( *)```bash\n([\s\S]*?)^ *```/gm)].flatMap(
      ([, indent, block]) => {
        const lines = block.split('\n').map((l) => l.slice(indent.length));
        const [command, ...rest] = lines.join('\n').trim().split('\n');
        const heredoc = / <<'JSON'$/.test(command);
        if (heredoc) assert.equal(rest.pop(), 'JSON');
        const all = heredoc ? [command] : [command, ...rest];
        return all.map((line) => ({
          line: line.replace(/ <<'JSON'$/, ''),
          input: heredoc ? rest.join('\n') : undefined,
        }));
      },
    );
  }

  function inlineCommands(text) {
    const prose = text.replace(/^ *```[\s\S]*?^ *```/gm, '');
    return [...prose.matchAll(/`(node [^`]+)`/g)].map(([, line]) => ({ line }));
  }

  const argvOf = (line) =>
    [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);

  const shown = WORKFLOWS.flatMap((rel) =>
    [...fencedCommands(read(rel)), ...inlineCommands(read(rel))].map((c) => ({
      rel,
      ...c,
    })),
  ).filter(
    ({ rel, line }) =>
      rel !== 'helpers/audit-lens-core.md' || line.includes('qa-ledger.js'),
  );
  const ledgerCommands = shown.filter((c) => c.line.includes('qa-ledger.js'));

  it('finds the three verbs, and no import snippet', () => {
    for (const verb of ['start', 'add', 'triage']) {
      assert.ok(
        ledgerCommands.some((c) => c.line.includes(`qa-ledger.js ${verb} `)),
        verb,
      );
    }
    for (const rel of WORKFLOWS.filter((r) => !r.includes('audit-'))) {
      assert.doesNotMatch(read(rel), /```js\n|^\s*import |\bimport\s*\(/m, rel);
    }
  });

  for (const { rel, line, input } of ledgerCommands) {
    it(`${rel}: ${line}`, async () => {
      writeFeature('apps/web/features/a.feature', 'A', '@smoke');
      const argv = argvOf(
        line.replaceAll('<sessionId>', 's1').replaceAll('<env>', 'staging'),
      );
      assert.deepEqual(argv.slice(0, 2), [
        'node',
        '.agents/scripts/qa-ledger.js',
      ]);
      const args = argv.slice(2);
      if (args.length === 0 || args.includes('--help')) return;
      if (args[0] === 'triage') {
        await add(['A', 'B', 'C'].map((title) => captured({ title })));
      }
      const out = await run(args, { input });
      if (args[0] === 'add') assert.equal(out.added.length, 1);
      else assert.ok(out.sessionId);
    });
  }

  it('answers --help from the repository root', () => {
    const scripts = new Set(shown.map((c) => argvOf(c.line)[1]));
    assert.ok(scripts.has('.agents/scripts/qa-ledger.js'));
    for (const script of scripts) {
      const help = spawnSync(process.execPath, [script, '--help'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(help.status, 0, `${script}: ${help.stderr}`);
      assert.match(help.stdout, /Usage:/);
    }
  });
});
