/**
 * Persist checks a plan once and writes only what delivery reads. The in-memory
 * provider records every write, so a check added after the first create fails
 * the refusal table here; the command itself runs against a fake `gh`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createLightReceipt } from '../../.agents/scripts/deliver-light.js';
import { Logger } from '../../.agents/scripts/lib/Logger.js';
import {
  AGENT_LABELS,
  TYPE_LABELS,
} from '../../.agents/scripts/lib/label-constants.js';
import { runPlanPersist } from '../../.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js';
import { serialize } from '../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const CLI = fileURLToPath(
  new URL('../../.agents/scripts/plan-persist.js', import.meta.url),
);

/** Committed paths, one per slug, so no draft collides unless a case says so. */
const PATHS = {
  alpha: 'tests/scripts/plan-persist.flat-stories.test.js',
  beta: 'tests/scripts/plan-persist.reachability.test.js',
  gamma: 'tests/scripts/plan-persist.rewrite-source.test.js',
};

function story(slug, { body = {}, ...overrides } = {}) {
  const acceptance = [`${slug} is delivered`];
  const verify = ['npm test'];
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance,
    verify,
    body: serialize({
      goal: `Goal of ${slug}.`,
      changes: [{ path: PATHS[slug] ?? PATHS.alpha }],
      acceptance,
      verify,
      ...body,
    }),
    ...overrides,
  };
}

/** Every provider method the pipeline may call that is not a write. */
const READS = new Set([
  'getTicket',
  'listIssuesByLabel',
  'listTicketsByLabel',
  'getTicketComments',
]);

/** An in-memory GitHub whose `writes` names each mutation, in order. */
function recordingProvider(seed = []) {
  const issues = new Map(
    seed.map((issue) => [
      issue.id,
      {
        title: `Issue ${issue.id}`,
        body: '',
        labels: [],
        state: 'open',
        ...issue,
      },
    ]),
  );
  const comments = [];
  const writes = [];
  const withLabel = ({ state, labels }) =>
    [...issues.values()].filter(
      (i) => i.state === state && i.labels.includes(labels),
    );
  let nextId = 6000;
  const surface = {
    createIssue: async ({ title, body, labels }) => {
      const id = nextId++;
      issues.set(id, { id, title, body, labels: [...labels], state: 'open' });
      return { id, internalId: id * 10, url: `https://example.test/${id}` };
    },
    getTicket: async (id) => {
      const issue = issues.get(id);
      if (!issue) throw new Error(`ticket #${id} not found`);
      return { ...issue, internalId: id * 10, labels: [...issue.labels] };
    },
    listIssuesByLabel: async (query) => withLabel(query),
    listTicketsByLabel: async (query) => withLabel(query),
    updateTicket: async (id, { labels = {}, _ticketSnapshot, ...rest }) => {
      const issue = issues.get(id);
      const next = new Set(issue.labels);
      for (const l of labels.remove ?? []) next.delete(l);
      for (const l of labels.add ?? []) next.add(l);
      Object.assign(issue, rest, { labels: [...next] });
    },
    getTicketComments: async (id) => comments.filter((c) => c.issue === id),
    postComment: async (issue, { body }) => {
      comments.push({ id: comments.length + 1, issue, body });
      return { commentId: comments.length };
    },
    ensureLabels: async (defs) => ({
      created: defs.map((d) => d.name),
      skipped: [],
      missing: [],
    }),
  };
  const provider = Object.fromEntries(
    Object.entries(surface).map(([name, fn]) => [
      name,
      async (...args) => {
        if (!READS.has(name)) writes.push({ name, args });
        return fn(...args);
      },
    ]),
  );
  provider.getDependencyWriteContext = () => ({
    owner: 'o',
    repo: 'r',
    gh: {
      api: async ({ method = 'GET', endpoint }) => {
        if (method !== 'GET') writes.push({ name: 'edge', args: [endpoint] });
        return { stdout: '[]' };
      },
    },
  });
  return { provider, issues, comments, writes };
}

function persist(
  provider,
  stories,
  { config = {}, artifacts = {}, ...opts } = {},
) {
  const tempRoot = makeTempDir('plan-single-pass-');
  return runPlanPersist({
    provider,
    artifacts: { stories, ...artifacts },
    config: {
      ...config,
      project: { baseBranch: 'HEAD', paths: { tempRoot } },
    },
    opts: { skipCleanup: true, ...opts },
  });
}

/** Everything the run logs, in order. */
function captureLog(t) {
  const lines = [];
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(Logger, level, (m) => lines.push(String(m)));
  }
  return lines;
}

/** Names a file that is not there and carries a noted bullet: one of each. */
function warnedAndRepaired(slug) {
  return {
    ...story(slug),
    body: [
      '## Goal',
      `Goal of ${slug}, like src/nowhere.ts.`,
      '',
      '## Changes',
      `- ${PATHS[slug]} (extend)`,
      '- `src/brand-new.ts`',
      '',
      '## Acceptance',
      `- [ ] ${slug} is delivered`,
      '',
      '## Verify',
      '- npm test',
    ].join('\n'),
  };
}

describe('one pass (AC-1)', () => {
  it('reports each warning and repair once, and never denies the writes it is about to make', async (t) => {
    const log = captureLog(t);
    const { provider } = recordingProvider();
    const result = await persist(provider, [warnedAndRepaired('alpha')]);

    assert.equal(result.repairs.length, 1);
    assert.equal(result.repairs[0].path, PATHS.alpha);
    const count = (lines, re) => lines.filter((l) => re.test(l)).length;
    for (const re of [
      /repaired to/,
      /names src\/nowhere\.ts, which is absent/,
    ]) {
      assert.equal(count(result.warnings, re), 1, `warnings[] ${re}`);
      assert.equal(count(log, re), 1, `log ${re}`);
    }
    assert.equal(new Set(result.warnings).size, result.warnings.length);
    assert.equal(count(log, /Running cross-validation/), 1);
    assert.equal(count(log, /nothing was written/), 0);
    assert.deepEqual(result.newPaths, ['src/brand-new.ts']);
    assert.equal(count(log, /src\/brand-new\.ts/), 1);
    assert.equal(
      count(log, /Declared paths new at \S+: src\/brand-new\.ts\.$/),
      1,
    );
  });

  it('says nothing about the paths of a correct plan but the one line (AC-1 of #6461)', async (t) => {
    const log = captureLog(t);
    const { provider } = recordingProvider();
    const plan = {
      ...story('alpha'),
      body: {
        goal: 'Goal of alpha.',
        changes: [PATHS.alpha, 'src/brand-new.ts', 'src/other-new.ts'],
        references: ['package.json'],
      },
    };
    const result = await persist(provider, [plan]);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.repairs, []);
    const naming = log.filter((l) => /\.(ts|js|json)\b/.test(l));
    assert.equal(naming.length, 1, naming.join('\n'));
    assert.match(naming[0], /: src\/brand-new\.ts, src\/other-new\.ts\.$/);
    t.mock.restoreAll();

    const quiet = captureLog(t);
    await persist(provider, [story('beta')]);
    assert.ok(quiet.some((l) => /Declared paths new at \S+: none\.$/.test(l)));
  });

  it('returns exactly the documented result fields', async () => {
    const { provider } = recordingProvider();
    const result = await persist(provider, [story('alpha')]);
    assert.deepEqual(Object.keys(result).sort(), [
      'epic',
      'newPaths',
      'nextActions',
      'primaryStoryId',
      'reachability',
      'repairs',
      'rewrite',
      'sessionTitle',
      'stories',
      'supersede',
      'warnings',
      'waveTable',
    ]);
  });
});

describe('--dry-run (AC-2)', () => {
  const plan = () => [
    warnedAndRepaired('alpha'),
    story('beta', { depends_on: ['alpha'] }),
    story('gamma', { supersedes: [40] }),
  ];
  const opts = {
    sourceTicketIds: [40],
    epic: { title: 'Container', goal: 'Group them.' },
  };

  it('reports what the real run reports, and writes nothing', async () => {
    const dry = recordingProvider([{ id: 40 }]);
    const wet = recordingProvider([{ id: 40 }]);
    const dryResult = await persist(dry.provider, plan(), {
      ...opts,
      dryRun: true,
    });
    const wetResult = await persist(wet.provider, plan(), opts);

    assert.deepEqual(dry.writes, []);
    assert.ok(wet.writes.length > 0, 'the control run writes');
    for (const field of [
      'warnings',
      'repairs',
      'newPaths',
      'waveTable',
      'reachability',
    ]) {
      assert.deepEqual(dryResult[field], wetResult[field], field);
    }
    assert.deepEqual(dryResult.nextActions, []);
  });

  it('refuses what the real run refuses', async () => {
    const { provider, writes } = recordingProvider();
    await assert.rejects(
      persist(provider, [story('alpha', { acceptance: [] })], { dryRun: true }),
      /lack an inline acceptance contract/,
    );
    assert.deepEqual(writes, []);
  });
});

describe('a refusal writes nothing (AC-3)', () => {
  const pair = (second, first = {}) => [
    story('alpha', first),
    story('beta', second),
  ];
  const seed = [
    { id: 40 },
    { id: 50, labels: [TYPE_LABELS.STORY] },
    { id: 51, labels: [TYPE_LABELS.EPIC], state: 'closed' },
    { id: 52, labels: [TYPE_LABELS.STORY], state: 'closed' },
    { id: 53, labels: [TYPE_LABELS.EPIC] },
  ];
  const CASES = [
    ['no Story at all', [], /non-empty array/],
    [
      'a cut seed that lost its audit footers',
      [story('alpha')],
      /truncated the seed/,
      {
        artifacts: {
          planContextEnvelope: {
            seed: { content: 'cut' },
            truncated: [{ field: 'seed' }],
          },
        },
      },
    ],
    ['a non-Story ticket', [story('alpha', { type: 'epic' })], /not Stories/],
    ['a repeated slug', [story('alpha'), story('alpha')], /Duplicate slug/],
    [
      'an empty acceptance[]',
      [story('alpha', { acceptance: [] })],
      /lack an inline acceptance contract/,
    ],
    [
      'a verify[] entry that discards its exit status',
      [story('alpha', { verify: ['npm test || true'] })],
      /can exit 0 after a failure/,
    ],
    [
      'a malformed provenance',
      [story('alpha', { provenance: { fingerprints: ['short'] } })],
      /provenance field\(s\) are malformed/,
    ],
    [
      'an unknown depends_on slug',
      [story('alpha', { depends_on: ['ghost'] })],
      /unknown slugs/,
    ],
    [
      'a dependency cycle',
      pair({ depends_on: ['alpha'] }, { depends_on: ['beta'] }),
      /Circular dependency/,
    ],
    [
      'a body that does not parse',
      [
        {
          ...story('alpha'),
          body: story('alpha').body.replace(
            `\`${PATHS.alpha}\``,
            'Rework the whole persist module.',
          ),
        },
      ],
      /is prose, not a path/,
    ],
    [
      'a deletes entry absent at base',
      [
        {
          ...story('alpha'),
          body: story('alpha').body.replace(
            `\`${PATHS.alpha}\``,
            '`lib/never-there.js` — deletes',
          ),
        },
      ],
      /ticket validation failed/,
    ],
    [
      'an unknown path label',
      [
        {
          ...story('alpha'),
          body: {
            goal: 'g',
            changes: [{ path: 'a.js', assumption: 'delete' }],
          },
        },
      ],
      /not a valid PathEntry/,
    ],
    [
      'an orphaned route',
      [
        {
          ...story('alpha'),
          body: story('alpha').body.replace(PATHS.alpha, 'pages/reports.tsx'),
        },
      ],
      /reachability orphans/,
      {
        config: {
          planning: {
            navigation: { routeGlobs: ['pages/**'], navRegistry: ['nav.ts'] },
          },
        },
      },
    ],
    [
      'an --epic that is not a container',
      [story('alpha')],
      /not a container Epic/,
      { adoptEpicId: 50 },
    ],
    ['a closed --epic', [story('alpha')], /#51 is closed/, { adoptEpicId: 51 }],
    [
      'an --epic that cannot be read',
      [story('alpha')],
      /could not be read/,
      { adoptEpicId: 99 },
    ],
    [
      'an external blocker that is not an open Story',
      [story('alpha', { depends_on: ['#52', '#40'] })],
      /2 external depends_on reference/,
    ],
    [
      'body and top-level contracts that disagree',
      [story('alpha', { acceptance: ['something else'] })],
      /mismatched top-level and body acceptance/,
    ],
    [
      'a shared tech spec over two Stories',
      pair(),
      /cannot be folded into N>1/,
      { artifacts: { techSpecContent: 'One spec.' } },
    ],
    [
      'a malformed supersedes entry',
      [story('alpha', { supersedes: ['nope'] })],
      /invalid supersedes entry/,
    ],
    [
      'a supersede claim on a ticket that was no source',
      [story('alpha', { supersedes: [41] })],
      /Only source tickets may be superseded/,
      { sourceTicketIds: [40] },
    ],
    [
      'a source claimed by two Stories',
      pair({ supersedes: [40] }, { supersedes: [40] }),
      /claimed by 2 Stories/,
      { sourceTicketIds: [40] },
    ],
    [
      'a body with an empty goal',
      [story('alpha', { body: { goal: '' } })],
      /body\.goal must be a non-empty string/,
    ],
    [
      'a body with no changes[]',
      [story('alpha', { body: { changes: [] } })],
      /body\.changes must list at least one bullet/,
    ],
    [
      'a missing slug',
      [story('alpha', { slug: undefined })],
      /requires a non-empty slug/,
    ],
    [
      'an unknown provenance field',
      [story('alpha', { provenance: { owner: [] } })],
      /provenance field\(s\) are malformed/,
    ],
    [
      'a verify[] loop with no failing exit',
      [story('alpha', { verify: ['for f in a b; do test -f $f; done'] })],
      /can exit 0 after a failure/,
    ],
    [
      'body and top-level verify[] that disagree',
      [story('alpha', { verify: ['npm run lint'] })],
      /mismatched top-level and body verify/,
    ],
    [
      'an external blocker that is a container Epic',
      [story('alpha', { depends_on: ['#53'] })],
      /1 external depends_on reference/,
    ],
    [
      'an external blocker that cannot be read',
      [story('alpha', { depends_on: ['#99'] })],
      /#99 could not be read/,
    ],
    [
      'an --epic id that is no issue number',
      [story('alpha')],
      /expects a positive issue id/,
      { adoptEpicId: -1 },
    ],
    [
      'a non-array supersedes',
      [story('alpha', { supersedes: 40 })],
      /non-array supersedes/,
    ],
    [
      'a source claimed twice by one Story',
      [story('alpha', { supersedes: [40, 40] })],
      /claims #40 twice/,
      { sourceTicketIds: [40] },
    ],
    [
      'a same-wave collision',
      pair({
        body: {
          changes: [{ path: PATHS.alpha }],
        },
      }),
      /same-wave collision/,
    ],
  ];

  for (const [kind, stories, message, opts] of CASES) {
    it(kind, async () => {
      const { provider, writes } = recordingProvider(seed);
      await assert.rejects(persist(provider, stories, opts), message);
      assert.deepEqual(writes, []);
    });
  }
});

describe('what a plan leaves on GitHub (AC-4, AC-6)', () => {
  it('files Stories with no grouping label and no comment, ready last', async () => {
    const { provider, issues, comments, writes } = recordingProvider();
    const result = await persist(provider, [
      story('alpha'),
      story('beta', { depends_on: ['alpha'] }),
    ]);

    assert.deepEqual(
      writes.map((w) => w.name),
      ['createIssue', 'createIssue', 'edge', 'updateTicket', 'updateTicket'],
    );
    assert.deepEqual(comments, []);
    for (const { id } of result.stories) {
      assert.deepEqual(issues.get(id).labels, [
        TYPE_LABELS.STORY,
        AGENT_LABELS.READY,
      ]);
    }
  });

  it('comments only on a closed source, naming the primary Story whatever the authoring order', async () => {
    const { provider, issues, comments } = recordingProvider([{ id: 40 }]);
    const result = await persist(
      provider,
      [story('alpha', { depends_on: ['beta'] }), story('beta')],
      { sourceTicketIds: [40] },
    );
    const blocker = result.stories.find((s) => s.slug === 'beta').id;
    assert.equal(result.primaryStoryId, blocker);
    assert.deepEqual(
      comments.map((c) => c.issue),
      [40],
    );
    assert.match(comments[0].body, new RegExp(`Superseded by #${blocker}`));
    assert.equal(issues.get(40).state, 'closed');
  });

  it('opens a light receipt in one write, with no grouping label', async () => {
    const { provider, issues, writes } = recordingProvider();
    const { storyId } = await createLightReceipt({
      provider,
      title: 'feat: print doctor results as JSON',
      prompt: 'Add a --json flag to doctor',
      changedFiles: [PATHS.alpha],
    });
    assert.deepEqual(
      writes.map((w) => w.name),
      ['createIssue'],
    );
    assert.deepEqual(issues.get(storyId).labels, [TYPE_LABELS.STORY]);
  });

  it('a light receipt is adopted under another title, which a planned Story is not', async () => {
    const { provider, issues } = recordingProvider();
    const receipt = (title) =>
      createLightReceipt({
        provider,
        title,
        prompt: 'Add a --json flag to doctor',
        changedFiles: [PATHS.alpha],
      });
    const first = await receipt('feat: print doctor results as JSON');
    const again = await receipt('feat: add JSON output to doctor');
    assert.equal(again.storyId, first.storyId);
    assert.equal(issues.size, 1);
    assert.equal(
      issues.get(first.storyId).title,
      'feat: print doctor results as JSON',
    );

    const planned = await persist(provider, [story('beta')]);
    const retitled = await persist(provider, [
      story('beta', { title: 'Another title' }),
    ]);
    assert.notEqual(retitled.primaryStoryId, planned.primaryStoryId);
  });

  it('files the same bodies for the same artifacts', async () => {
    const bodies = [];
    for (let run = 0; run < 2; run += 1) {
      const { provider, issues } = recordingProvider();
      const result = await persist(provider, [story('alpha')]);
      bodies.push(issues.get(result.primaryStoryId).body);
    }
    assert.equal(bodies[0], bodies[1]);
  });

  it('a failed run leaves nothing ready, and its re-run adopts instead of duplicating', async () => {
    const { provider, issues } = recordingProvider();
    const { createIssue } = provider;
    let calls = 0;
    provider.createIssue = async (payload) => {
      calls += 1;
      if (calls === 2) throw new Error('502 Bad Gateway');
      return createIssue(payload);
    };
    const plan = () => [story('alpha'), story('beta')];
    await assert.rejects(persist(provider, plan()), /502/);
    assert.deepEqual(
      [...issues.values()].map((i) => i.labels),
      [[TYPE_LABELS.STORY]],
    );

    const result = await persist(provider, plan());
    assert.equal(issues.size, 2);
    assert.deepEqual(
      result.stories.map((s) => s.adopted),
      [true, false],
    );
    for (const issue of issues.values()) {
      assert.ok(issue.labels.includes(AGENT_LABELS.READY));
    }
  });
});

describe('finding the plan again (AC-7)', () => {
  it('names created and adopted ids in delivery order with the deliver command', async (t) => {
    const { provider } = recordingProvider();
    // Blocker second in the draft, first in delivery order.
    const plan = () => [
      story('alpha', { depends_on: ['beta'] }),
      story('beta'),
      story('gamma'),
    ];
    for (const adopted of [false, true]) {
      const log = captureLog(t);
      const result = await persist(provider, plan());
      assert.deepEqual(
        result.stories.map((s) => [s.slug, s.adopted]),
        [
          ['beta', adopted],
          ['alpha', adopted],
          ['gamma', adopted],
        ],
      );
      const [beta, alpha, gamma] = result.stories.map((s) => s.id);
      const command = `/mandrel-deliver ${beta} ${alpha} ${gamma}`;
      assert.deepEqual(result.nextActions, [{ label: 'Deliver now', command }]);
      assert.ok(log.some((l) => l.endsWith(`Deliver with: ${command}`)));
      assert.ok(
        log.some((l) =>
          l.endsWith(
            `Delivery order: #${beta} (beta), #${alpha} (alpha), #${gamma} (gamma).`,
          ),
        ),
        log.join('\n'),
      );
      t.mock.restoreAll();
    }
  });
});

describe('cross-Story overlap (AC-8)', () => {
  const sharing = (slug, extra = {}) =>
    story(slug, {
      ...extra,
      body: {
        changes: [{ path: 'lib/shared-new.js' }],
      },
    });

  it('refuses a same-wave pair, naming both Stories, the path and both remedies', async (t) => {
    const log = captureLog(t);
    const { provider } = recordingProvider();
    await assert.rejects(
      persist(provider, [sharing('alpha'), sharing('beta')]),
      (err) => {
        assert.match(err.message, /"alpha" \+ "beta" both declare/);
        assert.match(err.message, /lib\/shared-new\.js/);
        assert.match(err.message, /merge each pair/i);
        assert.match(err.message, /`depends_on`/);
        return true;
      },
    );
    assert.deepEqual(
      log.filter((l) => l.includes('shared-new')),
      [],
      'the refusal is the only place the overlap is named',
    );
  });

  it('prints no note for a pair in different waves, ordered or not', async (t) => {
    const log = captureLog(t);
    const { provider } = recordingProvider();
    // `gamma` waits on `beta`, so it sits a wave below `alpha`, unordered.
    for (const blocker of ['beta', 'alpha']) {
      const result = await persist(provider, [
        sharing('alpha'),
        story('beta'),
        sharing('gamma', { depends_on: [blocker] }),
      ]);
      assert.equal(result.stories.length, 3);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(result.newPaths, ['lib/shared-new.js']);
    }
    assert.equal(
      log.filter((l) => l.includes('shared-new')).length,
      2,
      'only the new-paths line, once per run',
    );
  });
});

/** Answers every REST call from memory, logging one `METHOD endpoint` a line. */
const FAKE_GH = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = (...names) => {
  const at = args.findIndex((a) => names.includes(a));
  return at === -1 ? null : args[at + 1];
};
const endpoint = args.find((a) => /repos\\//.test(a)) ?? args.join(' ');
const method = flag('--method', '-X') ?? 'GET';
fs.appendFileSync(process.env.FAKE_GH_LOG, method + ' ' + endpoint + '\\n');
const reply = (value) => console.log(JSON.stringify(value));
if (method === 'POST' && /\\/issues$/.test(endpoint)) {
  const log = fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8');
  const number = 700 + log.split('\\n').filter((l) => /^POST .*\\/issues$/.test(l)).length;
  reply({ number, id: number * 10, node_id: 'I_' + number, html_url: 'https://example.test/' + number });
} else {
  reply([]);
}
`;

describe('the plan-persist command', {
  skip: process.platform === 'win32' && 'the fake gh is a shebang script',
}, () => {
  function run(stories, extraArgs = [], config = {}) {
    const cwd = makeTempDir('plan-persist-cli-');
    const ghLog = path.join(cwd, 'gh.log');
    fs.writeFileSync(ghLog, '');
    fs.writeFileSync(path.join(cwd, 'gh'), FAKE_GH, { mode: 0o755 });
    fs.writeFileSync(path.join(cwd, 'stories.json'), JSON.stringify(stories));
    fs.writeFileSync(
      path.join(cwd, '.agentrc.json'),
      JSON.stringify({
        project: {
          paths: {
            agentRoot: '.agents',
            docsRoot: 'docs',
            tempRoot: path.join(cwd, 'temp'),
          },
          baseBranch: 'HEAD',
        },
        github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
        ...config,
      }),
    );
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [CLI, '--stories', path.join(cwd, 'stories.json'), ...extraArgs],
      {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${cwd}${path.delimiter}${process.env.PATH}`,
          AP_AGENTRC_CWD: cwd,
          FAKE_GH_LOG: ghLog,
          GITHUB_TOKEN: 'fake',
          GH_TOKEN: 'fake',
        },
      },
    );
    const calls = fs.readFileSync(ghLog, 'utf8').split('\n').filter(Boolean);
    return { status, stdout, stderr, calls };
  }
  const writesOf = (calls) => calls.filter((c) => !c.startsWith('GET '));

  it('files a Story in three requests: list, create, ready', () => {
    const { status, stdout, stderr, calls } = run([story('alpha')]);
    assert.equal(status, 0, stderr);
    assert.deepEqual(writesOf(calls), [
      'POST /repos/o/r/issues',
      'POST /repos/o/r/issues/701/labels',
    ]);
    const requests = calls.filter((c) => c.includes('/repos/o/r/'));
    assert.equal(requests.length, 3, calls.join('\n'));
    assert.doesNotMatch(calls.join('\n'), /label create|comments/);

    const result = JSON.parse(stdout);
    assert.deepEqual(
      result.stories.map((s) => s.id),
      [701],
    );
    assert.equal(result.nextActions[0].command, '/mandrel-deliver 701');
    assert.match(stderr, /Delivery order: #701 \(alpha\)/);
    assert.match(stderr, /Deliver with: \/mandrel-deliver 701/);
    assert.equal(stderr.match(/Running cross-validation/g).length, 1);
    assert.doesNotMatch(stderr, /nothing was written/);
  });

  it('--dry-run says nothing was written, and is right', () => {
    const { status, stdout, stderr, calls } = run(
      [story('alpha')],
      ['--dry-run'],
    );
    assert.equal(status, 0, stderr);
    assert.deepEqual(writesOf(calls), []);
    assert.match(stderr, /nothing was written to GitHub/);
    assert.deepEqual(JSON.parse(stdout).nextActions, []);
  });

  for (const [kind, args, message] of [
    ['a container title without a goal', ['--epic-title', 'X'], /together/],
    [
      '--epic beside a new container',
      ['--epic', '5', '--epic-title', 'X', '--epic-goal', 'Y'],
      /mutually exclusive/,
    ],
    ['a malformed --epic', ['--epic', 'nope'], /positive issue id/],
    ['a malformed source id', ['--source-tickets', 'x'], /positive issue ids/],
    [
      'a missing --plan-context',
      ['--plan-context', '/nowhere/plan-context.json'],
      /Cannot read plan-context envelope/,
    ],
    [
      'a missing tech spec',
      ['--tech-spec', '/nowhere/techspec.md'],
      /Cannot read/,
    ],
    ['a missing draft', ['--stories', '/nowhere/stories.json'], /Cannot read/],
    ['a draft that is not JSON', ['--stories', CLI], /Failed to parse stories/],
    ['a retired flag', ['--force-review'], /--force-review/],
    ['the retired chain alias', ['--chain-on-clean'], /--chain-on-clean/],
  ]) {
    it(`refuses ${kind} before any request`, () => {
      const { status, stderr, calls } = run([story('alpha')], args);
      assert.notEqual(status, 0);
      assert.match(stderr, message);
      assert.deepEqual(calls, []);
    });
  }

  for (const [shape, body] of Object.entries({
    markdown: story('alpha').body.replace(PATHS.alpha, 'pages/reports.tsx'),
    object: { goal: 'Goal of alpha.', changes: ['pages/reports.tsx'] },
  })) {
    it(`exits 3 with the report on stdout when a ${shape} body orphans a page`, () => {
      const { status, stdout, calls } = run([{ ...story('alpha'), body }], [], {
        planning: {
          navigation: { routeGlobs: ['pages/**'], navRegistry: ['nav.ts'] },
        },
      });
      assert.equal(status, 3);
      assert.match(stdout, /reachability orphans/);
      assert.match(stdout, /alpha: pages\/reports\.tsx/);
      assert.deepEqual(calls, []);
    });
  }
});
