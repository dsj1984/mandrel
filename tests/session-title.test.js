// session-title.js builds every host session title: the event table, the
// ticket-title summary and its fallback, id rendering, the 60-character cap,
// the disabled answer and the usage-error exits.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageTitle } from '../.agents/scripts/lib/orchestration/run-session-title.js';
import { runSessionTitle } from '../.agents/scripts/session-title.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'session-title.js');

async function run(argv, config = {}, deps = {}) {
  let out = '';
  let err = '';
  const lookups = [];
  const code = await runSessionTitle(
    { argv },
    {
      resolveConfigImpl: () => config,
      lookupTicketImpl: async (id) => {
        lookups.push(id);
        return {
          title: 'feat(titles): Session titles with ticket context (refs #12)',
        };
      },
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
      ...deps,
    },
  );
  return { code, out, err, lookups, json: out ? JSON.parse(out) : null };
}

const titleOf = async (argv, deps) => (await run(argv, {}, deps)).json.title;
const SUBJECT = 'Session titles with ticket context';

describe('session-title — the event table', () => {
  const cases = [
    [['--event', 'plan-seed', '--summary', 'auto titles'], '○ auto titles'],
    [['--event', 'plan-ticket', '--ids', '12'], `○ #12: ${SUBJECT}`],
    [['--event', 'planned', '--ids', '12'], `◔ #12: ${SUBJECT}`],
    [['--event', 'deliver', '--ids', '12'], `◑ #12: ${SUBJECT}`],
    [['--event', 'landing', '--ids', '12'], `◕ #12: ${SUBJECT}`],
    [['--event', 'deliver-prompt', '--summary', 'add a flag'], '◑ add a flag'],
    [['--event', 'delivered', '--ids', '12'], `● #12: ${SUBJECT}`],
    [['--event', 'blocked', '--ids', '12'], `⊗ #12: ${SUBJECT}`],
    [['--event', 'orchestrate'], '◑ Orchestrating'],
    [['--event', 'audit', '--lens', 'security'], '◑ Audit security'],
    [['--event', 'audited', '--lens', 'security'], '● Audit security'],
    [['--event', 'qa', '--summary', 'checkout'], '◑ QA checkout'],
    [['--event', 'qa-done', '--summary', 'checkout'], '● QA checkout'],
  ];
  for (const [argv, expected] of cases) {
    test(`${argv[1]} → ${expected}`, async () => {
      assert.equal(await titleOf(argv), expected);
    });
  }

  test('plan-seed prints the exact envelope when the key is unset', async () => {
    const { code, out } = await run([
      '--event',
      'plan-seed',
      '--summary',
      'session auto titles',
    ]);
    assert.equal(code, 0);
    assert.equal(out, '{"title":"○ session auto titles","apply":true}\n');
  });

  test('--json is accepted', async () => {
    const { code, json } = await run(['--event', 'orchestrate', '--json']);
    assert.equal(code, 0);
    assert.equal(json.title, '◑ Orchestrating');
  });

  test('summary events never look a ticket up', async () => {
    const { lookups } = await run(['--event', 'qa', '--summary', 'checkout']);
    assert.deepEqual(lookups, []);
  });
});

describe('session-title — ticket-title summary', () => {
  test('the first id is the one looked up', async () => {
    const { lookups } = await run(['--event', 'deliver', '--ids', '7,3']);
    assert.deepEqual(lookups, ['7']);
  });

  test('a failed lookup leaves the id-only title and exits 0', async () => {
    const { code, json } = await run(
      ['--event', 'deliver', '--ids', '12'],
      {},
      {
        lookupTicketImpl: async () => {
          throw new Error('network down');
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(json.title, '◑ #12');
  });

  test('a lookup past the timeout leaves the id-only title', async () => {
    const title = await titleOf(['--event', 'blocked', '--ids', '12'], {
      lookupTicketImpl: () => new Promise(() => {}),
      lookupTimeoutMs: 10,
    });
    assert.equal(title, '⊗ #12');
  });

  test('a missing ticket title leaves the id-only title', async () => {
    const title = await titleOf(['--event', 'planned', '--ids', '12'], {
      lookupTicketImpl: async () => null,
    });
    assert.equal(title, '◔ #12');
  });

  test('normalisation strips a Conventional-Commit prefix and a trailing ref', () => {
    for (const [ticketTitle, subject] of [
      ['fix(ci)!: Shard the suite (#61)', ': Shard the suite'],
      ['chore: tidy  up\tthings', ': tidy up things'],
      ['Plain title (refs #9)', ': Plain title'],
      [
        'Dispatch board: serialise launches',
        ': Dispatch board: serialise launches',
      ],
      [undefined, ''],
    ]) {
      assert.equal(
        stageTitle({}, 'deliver', { ids: [1], ticketTitle }).title,
        `◑ #1${subject}`,
      );
    }
  });
});

describe('session-title — ids', () => {
  const noTitle = { lookupTicketImpl: async () => null };

  test('one to three ids lead the title, # dropped and re-added', async () => {
    assert.equal(
      await titleOf(['--event', 'deliver', '--ids', '#7, 3,#5'], noTitle),
      '◑ #7 #3 #5',
    );
  });

  test('the id group takes a colon only when a summary follows', async () => {
    assert.equal(
      await titleOf(['--event', 'deliver', '--ids', '7,3']),
      `◑ #7 #3: ${SUBJECT}`,
    );
  });

  test('more than three ids render as a min–max range with a count', async () => {
    assert.equal(
      await titleOf(
        ['--event', 'deliver', '--ids', '6110,6108,6111,6109'],
        noTitle,
      ),
      '◑ #6108–#6111 (4)',
    );
  });
});

describe('session-title — a single Epic', () => {
  const epic = (title) => ({
    lookupTicketImpl: async () => ({ title, labels: ['type::epic'] }),
  });

  for (const [event, glyph] of [
    ['plan-ticket', '○'],
    ['planned', '◔'],
    ['deliver', '◑'],
    ['blocked', '⊗'],
    ['delivered', '●'],
  ]) {
    test(`${event} names the Epic`, async () => {
      assert.equal(
        await titleOf(['--event', event, '--ids', '12'], epic('Board')),
        `${glyph} Epic #12: Board`,
      );
    });
  }

  test('an Epic among several ids keeps the plain id form', async () => {
    assert.equal(
      await titleOf(['--event', 'deliver', '--ids', '12,13'], epic('Board')),
      '◑ #12 #13: Board',
    );
  });

  test('the cap shortens only the summary', async () => {
    const title = await titleOf(
      ['--event', 'deliver', '--ids', '6112'],
      epic('Dispatch board that serialises every launch across all sessions'),
    );
    assert.ok([...title].length <= 60);
    assert.match(title, /^◑ Epic #6112: Dispatch board .*…$/);
  });
});

describe('session-title — text and the 60-character cap', () => {
  test('control characters are stripped and whitespace collapsed', async () => {
    assert.equal(
      await titleOf(['--event', 'qa', '--summary', ' a\u0007\tb \n  c ']),
      '◑ QA a b c',
    );
    assert.equal(
      await titleOf(['--event', 'qa', '--summary', 'a\u0007b']),
      '◑ QA ab',
    );
  });

  test('a long ticket title is cut at a word boundary, keeping the glyph and ids', async () => {
    const title = await titleOf(['--event', 'delivered', '--ids', '6185'], {
      lookupTicketImpl: async () => ({
        title:
          'fix: dispatch board: serialise launches per Story, write the record atomically',
      }),
    });
    assert.ok([...title].length <= 60);
    assert.equal(
      title,
      '● #6185: dispatch board: serialise launches per Story,…',
    );
  });

  test('a summary with no word that fits is dropped', async () => {
    assert.equal(
      await titleOf(['--event', 'audit', '--lens', 'x'.repeat(80)]),
      '◑ Audit',
    );
  });

  test('a title at the cap is left whole', async () => {
    const text = 'y'.repeat(60 - '◑ QA '.length);
    assert.equal(
      await titleOf(['--event', 'qa', '--summary', text]),
      `◑ QA ${text}`,
    );
  });
});

describe('session-title — disabled', () => {
  test('sessionTitles: false answers apply: false and exits 0', async () => {
    const { code, out } = await run(['--event', 'orchestrate'], {
      delivery: { routing: { sessionTitles: false } },
    });
    assert.equal(code, 0);
    assert.equal(out, '{"title":null,"apply":false,"reason":"disabled"}\n');
  });

  test('sessionTitles: false never looks a ticket up', async () => {
    const { json, lookups } = await run(['--event', 'deliver', '--ids', '12'], {
      delivery: { routing: { sessionTitles: false } },
    });
    assert.equal(json.apply, false);
    assert.deepEqual(lookups, []);
  });
});

describe('session-title — usage errors exit 2', () => {
  const bad = [
    ['an unknown event', ['--event', 'nope']],
    ['a missing event', ['--ids', '1']],
    ['a missing input', ['--event', 'deliver']],
    ['an extra input', ['--event', 'deliver', '--ids', '1', '--lens', 'x']],
    ['an input on orchestrate', ['--event', 'orchestrate', '--summary', 'x']],
    ['the wrong input', ['--event', 'deliver', '--summary', 'x']],
    ['a non-numeric id', ['--event', 'deliver', '--ids', '12,abc']],
    ['an empty summary', ['--event', 'qa', '--summary', ' \t ']],
    ['an unknown flag', ['--event', 'orchestrate', '--bogus']],
  ];
  for (const [name, argv] of bad) {
    test(name, async () => {
      const { code, out, err } = await run(argv);
      assert.equal(code, 2);
      assert.equal(out, '');
      assert.match(err, /Usage: node \.agents\/scripts\/session-title\.js/);
    });
  }

  test('the real CLI exits 2 on a usage error and 0 on --help', () => {
    const fail = spawnSync(process.execPath, [CLI, '--event', 'nope'], {
      encoding: 'utf8',
    });
    assert.equal(fail.status, 2);
    const help = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: /);
    assert.match(help.stdout, /qa-done/);
    assert.match(help.stdout, /landing +--ids +◕ <ids>: <ticket title>/);
  });
});

describe('stageTitle — the title every entry envelope carries', () => {
  const RAW = 'feat(titles): Session titles with ticket context (refs #12)';
  const LONG =
    'fix: dispatch board: serialise launches per Story, write the record atomically';

  const cases = [
    ['plan-ticket', ['12'], RAW],
    ['planned', ['12', '13'], RAW],
    ['deliver', ['4', '1', '3', '2'], RAW],
    ['landing', ['12'], LONG],
    ['delivered', ['12'], null],
    ['blocked', ['12', '13', '14'], undefined],
  ];
  for (const [event, ids, ticketTitle] of cases) {
    test(`${event} over ${ids} equals what the CLI prints`, async () => {
      const { json } = await run(
        ['--event', event, '--ids', ids.join(',')],
        {},
        { lookupTicketImpl: async () => ({ title: ticketTitle }) },
      );
      assert.deepEqual(
        stageTitle({}, event, { ids: ids.map(Number), ticketTitle }),
        json,
      );
    });
  }

  test('a prompt keeps its punctuation and equals what the CLI prints', async () => {
    const text = '--json `rm -rf` $(boom) "quoted" and; more';
    const title = stageTitle({}, 'deliver-prompt', { text });
    assert.deepEqual(title, { title: `◑ ${text}`, apply: true });
    const { json } = await run([
      '--event',
      'deliver-prompt',
      `--summary=${text}`,
    ]);
    assert.deepEqual(title, json);
  });

  test('only the length limit cuts a prompt', () => {
    const { title } = stageTitle({}, 'plan-seed', {
      text: 'one two three four five six seven eight nine ten eleven twelve thirteen',
    });
    assert.equal(
      title,
      '○ one two three four five six seven eight nine ten eleven…',
    );
  });

  test('a text event with no text is null, and so is every event when titles are off', () => {
    assert.equal(stageTitle({}, 'plan-seed', { text: ' \n ' }), null);
    assert.equal(stageTitle({}, 'plan-seed'), null);
    const off = { delivery: { routing: { sessionTitles: false } } };
    assert.equal(stageTitle(off, 'orchestrate'), null);
    assert.equal(stageTitle(off, 'deliver', { ids: [12] }), null);
  });
});
