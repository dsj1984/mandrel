import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildComplexitySignals } from '../.agents/scripts/lib/orchestration/complexity-gate.js';
import {
  buildPlanContext,
  buildScopeTriageSignal,
  buildSystemPrompts,
  PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
  renderStoriesTemplate,
} from '../.agents/scripts/lib/orchestration/plan-context.js';
import {
  checkPlanPaths,
  makeBaseTree,
} from '../.agents/scripts/lib/orchestration/plan-paths.js';
import { validateTickets } from '../.agents/scripts/lib/orchestration/plan-persist/persist-helpers.js';
import {
  loadPlanContextEnvelope,
  PLAN_CONTEXT_FILENAME,
  resolvePlanContextPath,
} from '../.agents/scripts/lib/orchestration/plan-persist/plan-context-source.js';
import { assemblePlanStories } from '../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import { resolveSourceTicketIds } from '../.agents/scripts/lib/orchestration/plan-persist/supersede-ops.js';
import { serialize } from '../.agents/scripts/lib/story-body/story-body.js';
import {
  renderStoryAuthorCore,
  renderStorySplitRules,
  ticketsModePromptField,
} from '../.agents/scripts/lib/templates/decomposer-prompts.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  emitPlanContext,
  parseAmendsId,
  resolveDefaultOutPath,
} from '../.agents/scripts/plan-context.js';

const CLEAR_EPIC_BODY = `# Widget Epic

## Context

Users drop off during onboarding.

## Goal

Raise activation.

## Non-Goals

- Redesigning billing.

## Scope

- improve widget onboarding flow
- activation email
- progress meter

## Acceptance Criteria

- [ ] Activation rate is measured.
- [ ] Onboarding completes in one session.
`;

const ONE_PAGER = `# Widget onboarding

## Context

Users drop off during onboarding.

## Scope

- improve widget onboarding flow
- activation email
`;

const OPEN_STORIES = [
  {
    id: 9,
    title: 'Improve widget onboarding flow',
    body: '## Scope\n- widget onboarding improvements for user activation',
  },
  {
    id: 11,
    title: 'Unrelated database migration tooling',
    body: '## Scope\n- migrate schema pipeline',
  },
];

const storyUrl = (id) => `https://github.com/o/r/issues/${id}`;

function buildProvider({
  body = CLEAR_EPIC_BODY,
  openStories = OPEN_STORIES,
} = {}) {
  return {
    async getTicket(id) {
      return { id, number: id, title: 'Source ticket', body, labels: [] };
    },
    async listTicketsByLabel({ labels }) {
      if (labels !== 'type::story') return [];
      return openStories.map((s) => ({ ...s, url: storyUrl(s.id) }));
    },
  };
}

const SEED_MODE_KEYS = [
  'complexitySignals',
  'dependencyCandidates',
  'docsContext',
  'duplicates',
  'epicCandidates',
  'memoryPoolAdvisory',
  'mode',
  'priorFeedback',
  'seed',
  'systemPrompts',
];

const TICKETS_MODE_KEYS = [
  'complexitySignals',
  'dependencyCandidates',
  'docsContext',
  'duplicates',
  'epicCandidates',
  'instruction',
  'memoryPoolAdvisory',
  'mode',
  'priorFeedback',
  'sourceTickets',
  'systemPrompts',
];

const AMENDS_MODE_KEYS = [
  'amends',
  'complexitySignals',
  'docsContext',
  'duplicates',
  'mode',
  'systemPrompts',
];

const COMPLEXITY_SIGNAL_KEYS = [
  'advisory',
  'predictedPaths',
  'routingAuthority',
  'uiSurface',
];

describe('plan-context envelope schema (design §1 step 1)', () => {
  it('seed-file mode emits exactly the seed-mode key set', async () => {
    const env = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      seedFilePath: 'temp/seed-file.md',
      provider: buildProvider(),
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    });
    assert.deepEqual(Object.keys(env).sort(), SEED_MODE_KEYS);
    assert.equal(env.mode, 'seed-file');
    assert.equal(env.seed.content, ONE_PAGER);
  });

  it('emits memoryPoolAdvisory and never the retired memoryFreshness key (#4919)', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    });
    assert.ok(
      !('memoryFreshness' in env),
      'the retired memory-freshness pre-flight must not ride the envelope',
    );
    const advisory = env.memoryPoolAdvisory;
    assert.ok(advisory, 'memoryPoolAdvisory must be present');
    assert.deepEqual(Object.keys(advisory).sort(), [
      'entryCount',
      // The envelope shape is pinned in two places on purpose — here at the
      // planning envelope's edge and in the builder's own suite — so a field
      // reaching one and not the other is caught rather than absorbed.
      'indexBytes',
      'present',
      'reasons',
      'recommend',
    ]);
    assert.equal(typeof advisory.present, 'boolean');
    assert.equal(typeof advisory.recommend, 'boolean');
    assert.ok(Array.isArray(advisory.reasons));
  });

  it('seed mode emits the seed-mode key set (#4496)', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    });
    assert.deepEqual(Object.keys(env).sort(), SEED_MODE_KEYS);
    assert.equal(env.mode, 'seed');
    assert.equal(env.seed.text, ONE_PAGER);
    assert.ok(
      !('onePager' in env),
      'the legacy onePager field must not appear in seed mode',
    );
    assert.ok(
      !('onePagerSpec' in env),
      'the retired onePagerSpec descriptor must not appear in seed mode',
    );
  });

  it('tickets and amends modes emit their key set and carry the source body once', async () => {
    const body = `${ONE_PAGER}\nUnique-body-sentence.`;
    const build = (args) =>
      buildPlanContext({ ...args, provider: buildProvider({ body }) });
    const tickets = await build({ mode: 'tickets', ticketIds: [41] });
    const amends = await build({ mode: 'amends', amendsId: 41 });

    assert.deepEqual(Object.keys(tickets).sort(), TICKETS_MODE_KEYS);
    assert.deepEqual(Object.keys(amends).sort(), AMENDS_MODE_KEYS);
    assert.equal(tickets.sourceTickets[0].body, body);
    assert.equal(amends.amends.priorBody, body);
    for (const env of [tickets, amends]) {
      const copies = JSON.stringify(env).split('Unique-body-sentence').length;
      assert.equal(copies - 1, 1, env.mode);
      assert.deepEqual(
        Object.keys(env.complexitySignals).sort(),
        COMPLEXITY_SIGNAL_KEYS,
      );
    }
  });

  it('rejects an unknown mode and an empty seed', async () => {
    await assert.rejects(
      () => buildPlanContext({ mode: 'bogus', provider: buildProvider() }),
      /unknown mode/,
    );
    await assert.rejects(
      () =>
        buildPlanContext({
          mode: 'seed',
          seedText: '   ',
          provider: buildProvider(),
        }),
      /non-empty seed text/,
    );
  });

  it('refuses a mode whose input is missing, naming what it needs', async () => {
    const provider = buildProvider();
    for (const [args, message] of [
      [{ mode: 'seed-file' }, /requires --seed-file <path>/],
      [{ mode: 'seed-file', seedFileContent: ' \n' }, /is empty/],
      [{ mode: 'tickets', ticketIds: [] }, /one or more positive issue ids/],
      [
        { mode: 'tickets', ticketIds: [1], provider: {} },
        /requires provider\.getTicket/,
      ],
      [
        { mode: 'amends', amendsId: 1, provider: {} },
        /requires provider\.getTicket/,
      ],
    ]) {
      await assert.rejects(
        () => buildPlanContext({ provider, ...args }),
        message,
      );
    }
  });

  it('degrades to empty prior lists when the prior body does not parse', async () => {
    const env = await buildPlanContext({
      mode: 'amends',
      amendsId: 41,
      provider: buildProvider({
        body: '## Goal\n\nX.\n\n## Changes\n\n- rework it all by hand\n',
      }),
    });
    assert.deepEqual(env.amends.priorAcceptance, []);
    assert.deepEqual(env.amends.deliveredFiles, []);
  });
});

describe('plan-context mode-specific field presence', () => {
  it('seed-file mode carries duplicates/seed.content and omits onePagerSpec', async () => {
    const opEnv = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.ok(Array.isArray(opEnv.duplicates));
    assert.equal(opEnv.seed.content, ONE_PAGER);
    assert.ok(
      !('text' in opEnv.seed),
      'seed.text must not leak into seed-file mode',
    );
    assert.ok(
      !('onePagerSpec' in opEnv),
      'onePagerSpec must not leak into seed-file mode',
    );
    assert.ok(
      !('clarity' in opEnv),
      'retired epic-mode clarity must not leak into seed-file mode',
    );
    assert.ok(
      !('replan' in opEnv),
      'retired epic-mode replan must not leak into seed-file mode',
    );
  });
});

describe('plan-context open-Story listing', () => {
  const PLAN_MARKER = '<!-- plan-story: ccdf61552bc55267 -->';
  const SOURCE = {
    id: 21,
    title: 'Export the ledger nightly',
    body: serialize({
      goal: 'Accountants receive yesterday in their inbox.',
      spec: 'Stream rows from the ledger and gzip the attachment.',
      changes: ['src/ledger/export.js'],
      acceptance: ['The attachment opens in a spreadsheet program.'],
      verify: ['npm test'],
    }),
  };
  const NEAR_COPY = {
    id: 22,
    title: 'Nightly accountant mail',
    body: SOURCE.body.replace('gzip', 'compress'),
  };
  const UNRELATED = {
    id: 23,
    title: 'Rotate refresh tokens',
    body: serialize({
      goal: 'Members stay signed in.',
      spec: 'Revoke sessions on password change.',
      changes: ['src/auth/session.js'],
      acceptance: ['A revoked token never authenticates.'],
      verify: ['npm test'],
    }),
  };

  /** Lists the given Stories and fails the test on any request beyond a listing. */
  function listingProvider(stories, { epics = [], sources = stories } = {}) {
    const listed = [];
    return {
      listed,
      async getTicket(id) {
        const ticket = sources.find((s) => s.id === id);
        assert.ok(ticket, `unexpected request for issue #${id}`);
        listed.push(`#${id}`);
        return { ...ticket, labels: [] };
      },
      async listTicketsByLabel({ state, labels }) {
        assert.equal(state, 'open');
        listed.push(labels);
        const rows = labels === 'type::epic' ? epics : stories;
        return rows.map((row) => ({ ...row, url: storyUrl(row.id) }));
      },
      async listIssuesByLabel() {
        assert.fail('the raw listing is not read');
      },
      async searchIssues() {
        assert.fail('no search request is made');
      },
    };
  }

  for (const mode of ['tickets', 'amends']) {
    for (const marker of ['', `\n\n${PLAN_MARKER}`]) {
      it(`${mode} mode finds an open near-copy, never the source (${marker ? 'with' : 'without'} a plan marker)`, async () => {
        const source = { ...SOURCE, body: `${SOURCE.body}${marker}` };
        const env = await buildPlanContext({
          mode,
          ticketIds: [21],
          amendsId: 21,
          provider: listingProvider([source, NEAR_COPY, UNRELATED]),
        });
        assert.deepEqual(
          env.duplicates.map((d) => d.id),
          [22],
        );
        assert.equal(env.duplicates[0].url, storyUrl(22));
      });
    }
  }

  it('reads the open Stories once for duplicates, dependencies and Epic ranking', async () => {
    const epic = {
      id: 30,
      title: 'Reporting',
      body: '## Goal\n\nMisc.\n\n## Stories\n\n- [ ] #22\n- [x] #19\n',
      labels: ['type::epic'],
    };
    const provider = listingProvider([SOURCE, NEAR_COPY, UNRELATED], {
      epics: [epic],
    });
    const env = await buildPlanContext({
      mode: 'tickets',
      ticketIds: [21],
      provider,
    });

    assert.deepEqual(provider.listed, ['#21', 'type::story', 'type::epic']);
    assert.deepEqual(
      env.duplicates.map((d) => d.id),
      [22],
    );
    assert.deepEqual(
      env.dependencyCandidates.map((c) => [c.id, c.overlappingPaths]),
      [[22, ['src/ledger/export.js']]],
    );
    assert.deepEqual(env.epicCandidates[0].childIds, [22, 19]);
    const childless = await buildPlanContext({
      mode: 'tickets',
      ticketIds: [21],
      provider: listingProvider([UNRELATED], {
        epics: [epic],
        sources: [SOURCE],
      }),
    });
    assert.ok(
      env.epicCandidates[0].score > childless.epicCandidates[0].score,
      'the open child title ranks its Epic',
    );
  });

  it('a seed that names no paths yields no dependency candidates', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: 'export the ledger every night',
      provider: listingProvider([SOURCE]),
    });
    assert.deepEqual(env.dependencyCandidates, []);
    assert.deepEqual(
      env.duplicates.map((d) => d.id),
      [21],
      'a one-line seed matches on the title',
    );
  });

  it('each of several source tickets can match on its own', async () => {
    const twin = { ...UNRELATED, id: 24, title: 'Keep members signed in' };
    const env = await buildPlanContext({
      mode: 'tickets',
      ticketIds: [21, 23],
      provider: listingProvider([SOURCE, NEAR_COPY, UNRELATED, twin]),
    });
    assert.deepEqual(env.duplicates.map((d) => d.id).sort(), [22, 24]);
  });

  async function digestFor(args) {
    const dir = await makeTempDir('plan-ctx-duplicates-');
    let captured = '';
    const envelope = await emitPlanContext({
      config: {},
      settings: {},
      outPath: path.join(dir, PLAN_CONTEXT_FILENAME),
      stdout: { write: (chunk) => (captured += chunk) },
      ...args,
    });
    await rm(dir, { recursive: true, force: true });
    return { envelope, digest: JSON.parse(captured) };
  }

  it('the digest names each duplicate with id, title, score and link', async () => {
    const { envelope, digest } = await digestFor({
      mode: 'tickets',
      ticketIds: [21],
      provider: listingProvider([SOURCE, NEAR_COPY]),
    });
    assert.deepEqual(digest.duplicates, [
      {
        id: 22,
        title: 'Nightly accountant mail',
        score: envelope.duplicates[0].score,
        url: storyUrl(22),
      },
    ]);
    assert.ok(digest.duplicates[0].score >= 0.3);
    assert.equal(digest.duplicateCheckError, null);
  });

  it('a failed listing finishes the plan and says the check did not run', async () => {
    for (const mode of ['seed', 'seed-file', 'tickets', 'amends']) {
      const provider = listingProvider([SOURCE]);
      provider.listTicketsByLabel = async () => {
        throw new Error('rate limited');
      };
      const { envelope, digest } = await digestFor({
        mode,
        seedText: SOURCE.title,
        seedFileContent: SOURCE.body,
        ticketIds: [21],
        amendsId: 21,
        provider,
      });
      assert.equal(envelope.mode, mode);
      for (const carrier of [envelope, digest]) {
        assert.equal(carrier.duplicates, null, 'never reads as no duplicates');
        assert.match(
          carrier.duplicateCheckError,
          /duplicate check did not run: open Stories could not be read \(rate limited\)/,
        );
      }
    }
  });
});

describe('plan-context systemPrompts fold', () => {
  it('renders story/storySplitRules from the shared prompt carriers', async () => {
    const env = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.equal('spec' in env.systemPrompts, false);
    assert.equal('acceptance' in env.systemPrompts, false);
    // the story prompt is the N=1 core; the schedule rules and
    // the collision refusal ride separately for a draft that splits.
    assert.equal(env.systemPrompts.story, renderStoryAuthorCore());
    assert.equal(env.systemPrompts.storySplitRules, renderStorySplitRules());
    assert.equal('decompose' in env.systemPrompts, false);
    // the tickets addendum is mode-conditional — a seed-file
    // envelope has no source ticket, so it must not carry the field.
    assert.equal('storyTicketsRules' in env.systemPrompts, false);
    assert.equal('riskHeuristics' in env, false);
    assert.equal('maxTickets' in env, false);
    assert.match(env.systemPrompts.story, /Emit exactly one Story by default/);
    assert.doesNotMatch(
      env.systemPrompts.story,
      /Persist refuses the whole plan/,
    );
    assert.match(
      env.systemPrompts.storySplitRules,
      /Persist refuses the whole plan/,
    );
    assert.deepEqual(env.systemPrompts, buildSystemPrompts());
  });

  it('carries no UI/TESTID or BRAND/COPY section, only a pointer (Story #5342)', async () => {
    const prompt = renderStoryAuthorCore();
    // The testid contract lives in the playwright stack skill now, and the
    // mandated brand/copy phrasing is gone.
    assert.doesNotMatch(prompt, /TESTID/);
    assert.doesNotMatch(prompt, /BRAND \/ COPY/);
    assert.doesNotMatch(prompt, /data-testid invariance:/);
    assert.doesNotMatch(prompt, /Silence on style sourcing is a smell/);
    assert.match(prompt, /\.agents\/skills\/stack\/qa\/playwright\/SKILL\.md/);
    assert.match(prompt, /docs\/style-guide\.md/);
    const skill = await readFile(
      new URL(
        '../.agents/skills/stack/qa/playwright/SKILL.md',
        import.meta.url,
      ),
      'utf8',
    );
    assert.match(skill, /## The testid contract/);
    assert.match(skill, /data-testid invariance:/);
    assert.match(skill, /tests\/e2e\/\*\.spec\.ts selector updated/);
  });
});

describe('plan-context stdout purity (Story #2278 discipline)', () => {
  it('the emit path writes exactly one JSON.parse-able payload to stdout', async () => {
    const dir = await makeTempDir('plan-ctx-purity-');
    // Capture everything that would land on the process stdout fd —
    // both the injected envelope stream and any stray console.log from
    // the folded builders (Logger routes to console.error once
    // routeAllOutputToStderr() has run; the CLI calls it before building).
    const { routeAllOutputToStderr } = await import(
      '../.agents/scripts/lib/Logger.js'
    );
    routeAllOutputToStderr();

    let captured = '';
    const capture = {
      write(chunk) {
        captured += chunk;
        return true;
      },
    };
    const originalLog = console.log;
    const strayStdout = [];
    console.log = (...args) => strayStdout.push(args.join(' '));
    let envelope;
    try {
      envelope = await emitPlanContext({
        mode: 'seed-file',
        seedFileContent: ONE_PAGER,
        provider: buildProvider(),
        config: {},
        settings: {},
        outPath: path.join(dir, PLAN_CONTEXT_FILENAME),
        stdout: capture,
      });
    } finally {
      console.log = originalLog;
    }

    assert.deepEqual(
      strayStdout,
      [],
      `no builder may write to stdout during the envelope build: ${strayStdout.join('\n')}`,
    );
    const lines = captured.split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 1, 'exactly one stdout line');
    // the envelope is always captured to disk, so the one stdout
    // line is the compact digest naming the artifacts — never the payload.
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.digest, 'plan-context');
    assert.equal(parsed.mode, 'seed-file');
    assert.equal(parsed.out, path.resolve(dir, PLAN_CONTEXT_FILENAME));
    assert.equal(
      parsed.bytes,
      Buffer.byteLength(JSON.stringify(envelope), 'utf8'),
    );
    await rm(dir, { recursive: true, force: true });
  });

  it('derives <tempRoot>/plan-<slug>/ when no --out is passed (Story #5342)', async () => {
    const dir = await makeTempDir('plan-ctx-default-out-');
    let captured = '';
    await emitPlanContext({
      mode: 'seed',
      seedText: 'Add a --json flag to doctor',
      provider: buildProvider(),
      config: { project: { paths: { tempRoot: dir } } },
      settings: {},
      cwd: dir,
      stdout: {
        write(chunk) {
          captured += chunk;
          return true;
        },
      },
    });
    const digest = JSON.parse(captured.trim());
    const expected = path.resolve(
      dir,
      'plan-add-a-json-flag-to-doctor',
      PLAN_CONTEXT_FILENAME,
    );
    assert.equal(digest.out, expected);
    assert.equal(
      digest.storiesTemplate,
      path.join(path.dirname(expected), 'stories.template.json'),
    );
    // Both artifacts exist on disk — persist auto-discovers them from there.
    assert.ok(JSON.parse(await readFile(expected, 'utf8')).mode === 'seed');
    assert.ok(
      Array.isArray(JSON.parse(await readFile(digest.storiesTemplate, 'utf8'))),
    );
    await rm(dir, { recursive: true, force: true });
  });

  it('the digest carries the opening title for its entry form, null when titles are off', async () => {
    const dir = await makeTempDir('plan-ctx-title-');
    const titleFor = async (args, config = {}) => {
      let captured = '';
      await emitPlanContext({
        provider: buildProvider(),
        config,
        settings: {},
        outPath: path.join(dir, PLAN_CONTEXT_FILENAME),
        stdout: { write: (chunk) => (captured += chunk) },
        ...args,
      });
      return JSON.parse(captured.trim()).sessionTitle;
    };
    const titled = (title) => ({ title, apply: true });
    assert.deepEqual(
      await titleFor({
        mode: 'seed',
        seedText: 'Add a --json flag to `doctor`',
      }),
      titled('○ Add a --json flag to `doctor`'),
    );
    assert.deepEqual(
      await titleFor({
        mode: 'seed-file',
        seedFilePath: 'temp/notes/big_idea-v2.md',
        seedFileContent: ONE_PAGER,
      }),
      titled('○ big idea v2'),
    );
    assert.deepEqual(
      await titleFor({ mode: 'tickets', ticketIds: [4525, 4526] }),
      titled('○ #4525 #4526: Source ticket'),
    );
    const epicProvider = {
      ...buildProvider(),
      getTicket: async (id) => ({
        id,
        number: id,
        title: 'Container',
        body: CLEAR_EPIC_BODY,
        labels: ['type::epic'],
      }),
    };
    assert.deepEqual(
      await titleFor({
        mode: 'tickets',
        ticketIds: [4525],
        provider: epicProvider,
      }),
      titled('○ Epic #4525: Container'),
    );
    assert.deepEqual(
      await titleFor({ mode: 'amends', amendsId: 4525 }),
      titled('○ #4525: Source ticket'),
    );
    assert.equal(
      await titleFor(
        { mode: 'seed', seedText: 'x' },
        { delivery: { routing: { sessionTitles: false } } },
      ),
      null,
    );
    await rm(dir, { recursive: true, force: true });
  });

  it('resolveDefaultOutPath names the directory from each entry form', () => {
    const config = { project: { paths: { tempRoot: '/t' } } };
    const at = (args) =>
      path.basename(
        path.dirname(resolveDefaultOutPath({ ...args, config, cwd: '/r' })),
      );
    assert.equal(at({ mode: 'amends', amendsId: 42 }), 'plan-amends-42');
    assert.equal(
      at({ mode: 'tickets', ticketIds: [7, 8] }),
      'plan-tickets-7-8',
    );
    assert.equal(
      at({ mode: 'seed-file', seedFilePath: 'temp/notes/Big Idea.md' }),
      'plan-big-idea',
    );
    assert.equal(at({ mode: 'seed', seedText: '!!!' }), 'plan-plan');
  });
});

describe('plan-context envelope byte ceiling — truncates, never refuses (Story #5312 AC-6)', () => {
  // The sizes that matter come from a consumer's seed or
  // --tickets source bodies — real operator input — so the envelope is now
  // written truncated, with a `truncated` note naming what was cut.
  const OVER_CEILING_SEED = 'lorem ipsum dolor sit amet consectetur. '.repeat(
    9000,
  );

  it('writes an over-ceiling seed envelope truncated, with the cut named', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: OVER_CEILING_SEED,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    const bytes = Buffer.byteLength(JSON.stringify(env), 'utf-8');
    assert.ok(
      bytes <= PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
      `truncated envelope is ${bytes} bytes — ceiling is ${PLAN_CONTEXT_ENVELOPE_BYTE_CEILING}`,
    );
    assert.ok(Array.isArray(env.truncated) && env.truncated.length > 0);
    const [cut] = env.truncated;
    assert.equal(cut.field, 'seed');
    assert.ok(cut.keptBytes < cut.originalBytes);
    assert.match(cut.note, /cut to a prefix/);
    assert.ok(env.seed.text.length < OVER_CEILING_SEED.length);
    assert.match(env.seed.text, /truncated by plan-context/);
  });

  it('truncates over-ceiling seed-file and tickets envelopes too', async () => {
    // Every mode returns through the one choke point, so none of them can
    // emit an unbounded envelope — and none of them refuses.
    const seedFile = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: OVER_CEILING_SEED,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(seedFile), 'utf-8') <=
        PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
    );
    assert.equal(seedFile.truncated[0].field, 'seed');

    const tickets = await buildPlanContext({
      mode: 'tickets',
      ticketIds: [1],
      provider: buildProvider({ body: OVER_CEILING_SEED }),
      config: {},
      settings: {},
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(tickets), 'utf-8') <=
        PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
    );
    assert.deepEqual(
      tickets.truncated.map((t) => t.field),
      ['sourceTickets'],
    );
  });

  it('cuts the long ticket bodies, keeps every ticket, id and short body', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => 500 + i);
    const provider = buildProvider();
    provider.getTicket = async (id) => ({
      id,
      title: `Ticket ${id}`,
      body: id === 500 ? ONE_PAGER : OVER_CEILING_SEED,
      labels: [],
    });
    const env = await buildPlanContext({
      mode: 'tickets',
      ticketIds: ids,
      provider,
    });
    const bytes = Buffer.byteLength(JSON.stringify(env), 'utf-8');
    assert.ok(bytes <= PLAN_CONTEXT_ENVELOPE_BYTE_CEILING);
    assert.ok(
      bytes > PLAN_CONTEXT_ENVELOPE_BYTE_CEILING * 0.95,
      `the cut spends the budget it has, not a fraction (${bytes})`,
    );
    assert.deepEqual(resolveSourceTicketIds({ envelope: env }).ids, ids);
    const [short, ...long] = env.sourceTickets;
    assert.equal(short.body, ONE_PAGER);
    for (const ticket of long) {
      assert.match(ticket.body, /^lorem ipsum[\s\S]*truncated by plan-context/);
    }
    assert.deepEqual(
      env.truncated.map((t) => t.field),
      ['sourceTickets'],
    );
    assert.match(env.truncated[0].note, /all 30 tickets kept/);
  });

  it('keeps every ticket even when cutting all bodies is not enough', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
    const provider = buildProvider();
    provider.getTicket = async (id) => ({ id, title: 'x'.repeat(250) });
    const env = await buildPlanContext({
      mode: 'tickets',
      ticketIds: ids,
      provider,
    });
    assert.deepEqual(resolveSourceTicketIds({ envelope: env }).ids, ids);
  });

  it('cuts an over-long candidate list from its tail', async () => {
    const provider = buildProvider();
    const { listTicketsByLabel } = provider;
    provider.listTicketsByLabel = async (filters) =>
      filters.labels === 'type::epic'
        ? Array.from({ length: 1500 }, (_, i) => ({
            id: 1000 + i,
            title: `Epic ${'x'.repeat(200)}`,
            body: '',
            labels: ['type::epic'],
          }))
        : listTicketsByLabel(filters);
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider,
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(env), 'utf-8') <=
        PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
    );
    assert.equal(env.truncated[0].field, 'epicCandidates');
    assert.match(env.truncated[0].note, /^kept \d+ of 1500 entries$/);
    assert.equal(env.epicCandidates[0].id, 1000);
  });

  it('leaves an envelope under the ceiling untouched — no truncated field', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.equal('truncated' in env, false);
  });
});

describe('plan-context envelope byte ceiling (PR2 named risk)', () => {
  it('seed-file and seed envelopes stay under the ceiling', async () => {
    const seedFileEnv = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    const seedEnv = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    for (const [name, env] of [
      ['seed-file', seedFileEnv],
      ['seed', seedEnv],
    ]) {
      const bytes = Buffer.byteLength(JSON.stringify(env), 'utf-8');
      assert.ok(
        bytes < PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
        `${name} envelope is ${bytes} bytes — ceiling is ${PLAN_CONTEXT_ENVELOPE_BYTE_CEILING}`,
      );
    }
  });

  it('holds even for a seed far larger than the retired planning-context cap', async () => {
    const hugeBody = `${CLEAR_EPIC_BODY}\n## Appendix\n\n${'lorem ipsum dolor sit amet consectetur. '.repeat(4000)}`;
    const env = await buildPlanContext({
      mode: 'seed-file',
      seedFileContent: hugeBody,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    const bytes = Buffer.byteLength(JSON.stringify(env), 'utf-8');
    assert.ok(
      bytes < PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
      `budget-capped envelope is ${bytes} bytes — ceiling is ${PLAN_CONTEXT_ENVELOPE_BYTE_CEILING}`,
    );
    // Seed-file mode carries the raw content verbatim — deliberate
    assert.equal(env.seed.content, hugeBody);
  });

  it('carries no dead budget artifacts on the envelope (Story #4541)', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.ok(!('bodySummary' in env));
    assert.ok(!('epic' in env));
  });
});

describe('plan-context scopeTriage helper (exported only, #4496 fix 6)', () => {
  it('is not embedded in the seed envelope after the v2 Stage 3 planning cutover', async () => {
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
    });
    assert.ok(
      !('scopeTriage' in env),
      'scopeTriage must not be embedded in seed-mode envelopes',
    );
  });

  it('verdicts epic when the seed enumerates 3+ candidate capabilities', () => {
    const signal = buildScopeTriageSignal({
      seedText:
        'Build the reporting surface:\n- export engine\n- scheduling\n- share links\n- audit log\n',
    });
    assert.equal(signal.verdict, 'epic');
    assert.match(signal.reasons[0], /enumerates 4 candidate capabilities/);
  });

  it('verdicts story for a short enumeration and for a delta-shaped seed', () => {
    const enumerated = buildScopeTriageSignal({
      seedText: 'Improve onboarding:\n- add a progress meter\n',
    });
    assert.equal(enumerated.verdict, 'story');

    const delta = buildScopeTriageSignal({
      seedText:
        'Fix the flaky retry in the evidence gate so CI stops re-running.',
    });
    assert.equal(delta.verdict, 'story');
    assert.match(delta.reasons[0], /delta-shaped seed/);
  });

  it('verdicts borderline when there is no enumeration and no delta signal', () => {
    const signal = buildScopeTriageSignal({
      seedText:
        'A better way to think about how planning context reaches the model.',
    });
    assert.equal(signal.verdict, 'borderline');
  });

  it('verdicts epic for a broad prose seed with no enumeration', () => {
    const signal = buildScopeTriageSignal({
      seedText: `${'word '.repeat(260)}`,
    });
    assert.equal(signal.verdict, 'epic');
    assert.match(signal.reasons[0], /broad prose seed/);
  });
});

describe('plan-context tickets mode — concurrent source-ticket fetch', () => {
  function deferred() {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('hydrates multiple ticket ids concurrently and preserves order', async () => {
    const ids = [101, 102, 103, 104];
    let inFlight = 0;
    let peak = 0;
    const release = deferred();
    const allStarted = deferred();

    const provider = buildProvider();
    provider.getTicket = async (id) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (peak >= ids.length) allStarted.resolve();
      await release.promise;
      inFlight--;
      return {
        id,
        number: id,
        title: `Ticket ${id}`,
        body: `Body for ${id}`,
        labels: ['type::story'],
        html_url: `https://github.com/o/r/issues/${id}`,
        state: 'open',
      };
    };

    const pending = buildPlanContext({
      mode: 'tickets',
      ticketIds: ids,
      provider,
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    });

    await Promise.race([
      allStarted.promise,
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `timed out waiting for concurrent getTicket (peak=${peak})`,
              ),
            ),
          2000,
        ),
      ),
    ]);
    assert.equal(peak, ids.length, 'expected all ids to fetch concurrently');
    release.resolve();

    const env = await pending;
    assert.equal(env.mode, 'tickets');
    assert.deepEqual(
      env.sourceTickets.map((t) => t.id),
      ids,
    );
    assert.deepEqual(
      env.sourceTickets.map((t) => t.title),
      ids.map((id) => `Ticket ${id}`),
    );
    for (const t of env.sourceTickets) {
      assert.deepEqual(t.labels, ['type::story']);
      assert.equal(t.url, `https://github.com/o/r/issues/${t.id}`);
      assert.equal(t.state, 'open');
    }
  });

  it('throws ticket #N not found when getTicket returns null', async () => {
    const provider = buildProvider();
    provider.getTicket = async (id) =>
      id === 202 ? null : { id, title: `T${id}`, body: '', labels: [] };

    await assert.rejects(
      () =>
        buildPlanContext({
          mode: 'tickets',
          ticketIds: [201, 202, 203],
          provider,
          config: {},
          settings: {},
        }),
      /ticket #202 not found/,
    );
  });
});

describe('plan-context --out envelope capture (Story #4554)', () => {
  const sink = { write: () => true };

  // The producer half of the flagless `--tickets` supersede path: persist can
  // only derive source ids from an envelope that actually reached disk.
  it('writes an envelope persist can read the source ids back out of', async () => {
    const dir = await makeTempDir('plan-ctx-out-');
    const outPath = path.join(dir, PLAN_CONTEXT_FILENAME);

    const envelope = await emitPlanContext({
      mode: 'tickets',
      ticketIds: [4525, 4526],
      provider: buildProvider(),
      config: {},
      settings: {},
      outPath,
      stdout: sink,
    });
    assert.deepEqual(
      envelope.sourceTickets.map((t) => t.id),
      [4525, 4526],
    );

    // Round-trip through the exact reader plan-persist.js uses.
    const loaded = await loadPlanContextEnvelope(
      resolvePlanContextPath(null, dir),
    );
    assert.deepEqual(resolveSourceTicketIds({ envelope: loaded }), {
      ids: [4525, 4526],
      origin: 'envelope',
    });
    await rm(dir, { recursive: true, force: true });
  });

  it('creates missing parent directories for --out', async () => {
    const dir = await makeTempDir('plan-ctx-mkdir-');
    const outPath = path.join(dir, 'nested', 'deeper', PLAN_CONTEXT_FILENAME);

    await emitPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
      outPath,
      stdout: sink,
    });

    const written = JSON.parse(await readFile(outPath, 'utf8'));
    assert.equal(written.mode, 'seed-file');
    await rm(dir, { recursive: true, force: true });
  });

  // one-shot authoring — a captured envelope is always
  // accompanied by the ready-to-fill stories template, so the authoring
  // middle starts from a fillable skeleton instead of discovering the
  // serializer contract by reading story-body.js source.
  it('emits the ready-to-fill stories template next to the envelope', async () => {
    const dir = await makeTempDir('plan-ctx-template-');
    const outPath = path.join(dir, PLAN_CONTEXT_FILENAME);

    await emitPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
      outPath,
      stdout: sink,
    });

    const template = JSON.parse(
      await readFile(path.join(dir, 'stories.template.json'), 'utf8'),
    );
    assert.ok(Array.isArray(template) && template.length === 1);
    assert.equal(template[0].type, 'story');
    assert.ok(Array.isArray(template[0].acceptance));
    assert.ok(Array.isArray(template[0].verify));
    await rm(dir, { recursive: true, force: true });
  });

  // with --out the envelope is on disk, so stdout carries
  // a compact digest naming the artifact instead of the ~40KB payload.
  it('emits a compact digest on stdout when --out captures the envelope', async () => {
    const dir = await makeTempDir('plan-ctx-digest-');
    const outPath = path.join(dir, PLAN_CONTEXT_FILENAME);
    let captured = '';
    const capture = {
      write(chunk) {
        captured += chunk;
        return true;
      },
    };

    await emitPlanContext({
      mode: 'tickets',
      ticketIds: [4525],
      provider: buildProvider(),
      config: {},
      settings: {},
      outPath,
      stdout: capture,
    });

    const lines = captured.split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 1, 'exactly one stdout line');
    const digest = JSON.parse(lines[0]);
    assert.equal(digest.digest, 'plan-context');
    assert.equal(digest.out, path.resolve(outPath));
    assert.deepEqual(digest.sourceTickets, [4525]);
    assert.ok(
      lines[0].length < 2048,
      `digest line is ${lines[0].length} bytes — must stay under the ~2KB output contract`,
    );
    assert.ok(
      digest.bytes > lines[0].length,
      'full envelope is larger than the digest',
    );
    await rm(dir, { recursive: true, force: true });
  });

  it('writes nothing when --out is omitted (stdout-only remains the default)', async () => {
    const dir = await makeTempDir('plan-ctx-noout-');
    await emitPlanContext({
      mode: 'seed-file',
      seedFileContent: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
      stdout: sink,
    });
    assert.deepEqual(await readdir(dir), []);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('renderStoriesTemplate — correct-by-construction skeleton (Story #4723)', () => {
  const sink = { write: () => true };

  /** Fixture base-branch state: exactly these paths exist. */
  const FIXTURE_FILES = new Set(['lib/existing/module.js']);
  const fixtureSignals = () =>
    buildComplexitySignals({
      seedText:
        'Refactor lib/existing/module.js, add lib/new/feature.js, and pin it in tests/new/feature.test.js.',
    });

  it('emits verify[] placeholders as bare commands — no tier tag (Story #5312)', () => {
    const template = JSON.parse(renderStoriesTemplate());
    for (const entry of template[0].verify) {
      assert.doesNotMatch(entry, /\((?:unit|contract|e2e|validate)\)\s*$/);
    }
  });

  it('emits predicted changes[] paths as bare strings (Story #5342)', () => {
    const template = JSON.parse(
      renderStoriesTemplate({ complexitySignals: fixtureSignals() }),
    );
    assert.deepEqual(template[0].body.changes, [
      'lib/existing/module.js',
      'lib/new/feature.js',
      'tests/new/feature.test.js',
    ]);
  });

  it('falls back to the instructive placeholder entry without predicted paths', () => {
    const template = JSON.parse(renderStoriesTemplate());
    assert.deepEqual(template[0].body.changes, ['path/to/file.ext']);
  });

  it('a faithfully-filled skeleton passes the persist ticket validators with no round-trip', () => {
    const template = JSON.parse(
      renderStoriesTemplate({ complexitySignals: fixtureSignals() }),
    );
    const story = template[0];
    story.slug = 'harden-widget-pipeline';
    story.title = 'Harden the widget pipeline';
    story.body.goal = 'Harden the widget pipeline against stale snapshots.';
    story.body.spec =
      'Contract: lib/existing/module.js keeps its exported signature.';
    story.body.references = ['lib/existing/module.js'];
    story.acceptance = [
      'The hardened pipeline resolves the snapshot and the pinned test passes',
    ];
    story.verify = ['npm test'];

    // The persist checks themselves, against a base that mirrors the fixture
    // repo: nothing to repair, nothing to warn about, new paths listed.
    const validated = validateTickets([story]);
    assert.deepEqual(validated.repairs, []);
    assert.deepEqual(validated.warnings, []);
    const { stories } = assemblePlanStories(validated);
    const report = checkPlanPaths({
      stories,
      base: makeBaseTree({ ref: 'main', files: [...FIXTURE_FILES] }),
    });
    assert.deepEqual(report, {
      errors: [],
      warnings: [],
      newPaths: ['lib/new/feature.js', 'tests/new/feature.test.js'],
    });
  });

  it('emitPlanContext threads the envelope signals into the written template', async () => {
    const dir = await makeTempDir('plan-ctx-resolved-');
    const repo = path.join(dir, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'real.js'), '// fixture\n', 'utf8');
    const outPath = path.join(dir, PLAN_CONTEXT_FILENAME);

    await emitPlanContext({
      mode: 'seed-file',
      seedFileContent: 'Update src/real.js and add src/missing.js.',
      provider: buildProvider(),
      config: {},
      settings: {},
      outPath,
      cwd: repo,
      stdout: sink,
    });

    const template = JSON.parse(
      await readFile(path.join(dir, 'stories.template.json'), 'utf8'),
    );
    assert.deepEqual(template[0].body.changes, [
      'src/real.js',
      'src/missing.js',
    ]);
    for (const entry of template[0].verify) {
      assert.doesNotMatch(entry, /\((?:unit|contract|e2e|validate)\)\s*$/);
    }
    await rm(dir, { recursive: true, force: true });
  });
});

/** A shipped Story body the amendment envelope composes its delta from. */
const PRIOR_STORY_BODY = serialize({
  goal: 'Ship the widget exporter.',
  changes: [
    { path: 'lib/export/widget.js', assumption: 'creates' },
    { path: 'lib/export/index.js', assumption: 'refactors-existing' },
  ],
  acceptance: [
    'The exporter writes a valid CSV.',
    'Empty input yields an empty file.',
  ],
  verify: ['npm test (unit)'],
});

// the advisory UI-surface offer. Two observables ANDed: the
// project is web-capable at all, and a predicted path matches one of the
// `target: "web"` lens filePatterns in audit-rules.json.
//
// The signal cannot fire in a frontend-less checkout, which is the point of
// AC-8; the unfired cases use a web-free temp root for that, and exercising
// the fired case needs a synthetic web-surface fixture. `planning.navigation.routeGlobs` is the cheapest one:
// `hasWebSurface` treats a configured route-glob set as a determinate web
// signal and returns before it touches the filesystem, so the fixture needs no
// temp tree and cannot be perturbed by the process-lifetime fs memo.
describe('plan-context uiSurface offer (Story #4765)', () => {
  const WEB_CONFIG = {
    planning: { navigation: { routeGlobs: ['app/**/page.tsx'] } },
  };

  const UI_SEED = [
    '# Runs dashboard',
    '',
    '## Scope',
    '',
    '- render the run list in src/components/RunList.tsx',
    '- style it from styles/dashboard.css',
    '',
  ].join('\n');

  const NON_UI_SEED = [
    '# Resolve stories faster',
    '',
    '## Scope',
    '',
    '- memoize the probe in lib/orchestration/resolve-stories.js',
    '',
  ].join('\n');

  const envelopeFor = (seedText, config, cwd) =>
    buildPlanContext({
      mode: 'seed',
      seedText,
      provider: buildProvider(),
      config,
      settings: {},
      cwd,
    });

  const webFreeRoot = async () => {
    const dir = await makeTempDir('plan-ctx-no-web-');
    await writeFile(path.join(dir, 'package.json'), '{"name":"cli"}');
    return dir;
  };

  it('fires on a web-capable project whose predicted footprint touches UI paths (AC-5)', async () => {
    const env = await envelopeFor(UI_SEED, WEB_CONFIG);
    const ui = env.complexitySignals.uiSurface;
    assert.equal(ui.detected, true);
    assert.equal(ui.webSurface, true);
    // Derived from the audit-rules web filePatterns via matchesAnyFilePattern —
    // both named paths match (`**/components/**/*.{tsx,…}` and `**/*.css`).
    assert.deepEqual(ui.matchedPaths.sort(), [
      'src/components/RunList.tsx',
      'styles/dashboard.css',
    ]);
    assert.equal(ui.matchedPathCount, 2);
    assert.match(ui.reasons[0], /\/prototype/);
  });

  it('carries no routing authority — advisory, never automatic (AC-8)', async () => {
    const env = await envelopeFor(UI_SEED, WEB_CONFIG);
    const ui = env.complexitySignals.uiSurface;
    assert.equal(ui.advisory, true);
    assert.equal(
      ui.automatic,
      false,
      'a truthy uiSurface must never reroute /mandrel-plan — the operator invokes /prototype',
    );
    // The signal adds no gate: the enclosing signal bag is still advisory-only.
    assert.equal(env.complexitySignals.routingAuthority, false);
  });

  it('self-disables when no predicted path matches a web filePattern', async () => {
    const ui = (await envelopeFor(NON_UI_SEED, WEB_CONFIG)).complexitySignals
      .uiSurface;
    assert.equal(ui.detected, false);
    assert.equal(ui.webSurface, true);
    assert.deepEqual(ui.matchedPaths, []);
    assert.match(ui.reasons[0], /no predicted path matches/);
  });

  it('resolves falsey in a frontend-less repository even for a UI-shaped seed (AC-8)', async () => {
    // No routeGlobs, no web framework in package.json, no .html/.css/.jsx/.tsx
    // in the tree: hasWebSurface is determinately false there, so the offer
    // cannot fire however the seed is written.
    const ui = (await envelopeFor(UI_SEED, {}, await webFreeRoot()))
      .complexitySignals.uiSurface;
    assert.equal(ui.webSurface, false);
    assert.equal(
      ui.detected,
      false,
      'mandrel ships no rendered frontend — the offer must be a silent no-op here',
    );
    assert.match(ui.reasons[0], /no rendered web surface/);
  });

  it('rides nested under complexitySignals — every mode key set stays byte-stable', async () => {
    const env = await envelopeFor(UI_SEED, WEB_CONFIG);
    assert.deepEqual(Object.keys(env).sort(), SEED_MODE_KEYS);
    assert.ok(
      !('uiSurface' in env),
      'uiSurface must not become a top-level envelope key',
    );
  });

  it('adds no gate: a fired and an unfired signal build the same envelope shape (AC-8)', async () => {
    // The signal has no refusal path. A fired offer and an unfired one both
    // resolve through the same successful build, leave every other advisory
    // field intact, and produce an identical key set — so no /mandrel-plan exit code
    // can depend on it.
    const fired = await envelopeFor(UI_SEED, WEB_CONFIG);
    const unfired = await envelopeFor(UI_SEED, {}, await webFreeRoot());
    assert.equal(fired.complexitySignals.uiSurface.detected, true);
    assert.equal(unfired.complexitySignals.uiSurface.detected, false);
    assert.deepEqual(
      Object.keys(fired.complexitySignals).sort(),
      Object.keys(unfired.complexitySignals).sort(),
    );
    // no gate echo rides the signals either.
    assert.equal('gate' in fired.complexitySignals, false);
    assert.equal('gate' in unfired.complexitySignals, false);
  });

  it('rides the --out stdout digest alongside the other advisory signals (AC-6)', async () => {
    const dir = await makeTempDir('plan-ctx-ui-');
    const outPath = path.join(dir, PLAN_CONTEXT_FILENAME);
    let captured = '';
    await emitPlanContext({
      mode: 'seed',
      seedText: UI_SEED,
      provider: buildProvider(),
      config: WEB_CONFIG,
      settings: {},
      outPath,
      stdout: {
        write(chunk) {
          captured += chunk;
          return true;
        },
      },
    });
    const line = captured.split('\n').filter((l) => l.length > 0)[0];
    const digest = JSON.parse(line);
    assert.equal(digest.complexitySignals.uiSurface.detected, true);
    assert.equal(digest.complexitySignals.uiSurface.automatic, false);
    assert.equal(
      'deliverLightSuggestion' in digest.complexitySignals,
      false,
      'the retired light-path offer no longer rides the digest (Story #5312)',
    );
    assert.ok(
      line.length < 2048,
      `digest line is ${line.length} bytes — uiSurface must not blow the ~2KB output contract`,
    );
    await rm(dir, { recursive: true, force: true });
  });

  it('bounds the matched-path sample so a UI-heavy seed cannot blow the digest', async () => {
    const many = Array.from(
      { length: 20 },
      (_, i) => `- edit src/components/Widget${i}.tsx`,
    ).join('\n');
    const ui = (
      await envelopeFor(`# Many widgets\n\n## Scope\n\n${many}\n`, WEB_CONFIG)
    ).complexitySignals.uiSurface;
    assert.equal(ui.detected, true);
    assert.equal(ui.matchedPathCount, 20);
    assert.equal(
      ui.matchedPaths.length,
      5,
      'the carried sample is bounded; matchedPathCount keeps the full total',
    );
    assert.match(ui.reasons[0], /\+15 more/);
  });
});

describe('plan-context parseAmendsId (Story #4741 AC-4)', () => {
  it('accepts a bare id and a #-prefixed id', () => {
    assert.equal(parseAmendsId('4700'), 4700);
    assert.equal(parseAmendsId('#4700'), 4700);
    assert.equal(parseAmendsId('  #12 '), 12);
  });

  it('rejects a non-positive or non-integer id', () => {
    assert.throws(() => parseAmendsId(''), /requires a single prior Story id/);
    assert.throws(() => parseAmendsId('0'), /positive integer/);
    assert.throws(() => parseAmendsId('nope'), /positive integer/);
  });
});

describe('plan-context amends mode — delta envelope (Story #4741 AC-4)', () => {
  function amendsProvider(body = PRIOR_STORY_BODY) {
    const provider = buildProvider();
    provider.getTicket = async (id) => ({
      id,
      number: id,
      title: 'Widget exporter',
      body,
      labels: ['type::story'],
    });
    return provider;
  }

  it('composes the delta from the prior body, acceptance, and delivered file map', async () => {
    const env = await buildPlanContext({
      mode: 'amends',
      amendsId: 4700,
      provider: amendsProvider(),
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    });
    assert.equal(env.mode, 'amends');
    assert.equal(env.amends.id, 4700);
    assert.equal(env.amends.priorBody, PRIOR_STORY_BODY);
    assert.deepEqual(env.amends.priorAcceptance, [
      'The exporter writes a valid CSV.',
      'Empty input yields an empty file.',
    ]);
    assert.deepEqual(env.amends.deliveredFiles, [
      'lib/export/widget.js',
      'lib/export/index.js',
    ]);
  });

  it('carries a delta, NOT a from-scratch repo interrogation', async () => {
    const env = await buildPlanContext({
      mode: 'amends',
      amendsId: 4700,
      provider: amendsProvider(),
      config: {},
      settings: {},
    });
    // None of the from-scratch planning reads
    // ride the amendment envelope — the prior artifacts stand in for them.
    for (const heavy of [
      'memoryPoolAdvisory',
      'priorFeedback',
      'sourceTickets',
      'ticketSchema',
    ]) {
      assert.ok(!(heavy in env), `${heavy} must not ride the amends envelope`);
    }
    // But the semantic steps that reach the ticket are preserved (AC-2):
    // duplicate detection and the authoring prompts.
    assert.ok(Array.isArray(env.duplicates));
    assert.equal(typeof env.systemPrompts.story, 'string');
  });

  it('throws when the prior Story is not found', async () => {
    const provider = buildProvider();
    provider.getTicket = async () => null;
    await assert.rejects(
      () =>
        buildPlanContext({
          mode: 'amends',
          amendsId: 999,
          provider,
          config: {},
          settings: {},
        }),
      /prior Story not found/,
    );
  });

  it('degrades to empty prior-artifact lists on an unparseable prior body', async () => {
    const env = await buildPlanContext({
      mode: 'amends',
      amendsId: 4700,
      provider: amendsProvider('just some freeform prose, no sections'),
      config: {},
      settings: {},
    });
    assert.deepEqual(env.amends.priorAcceptance, []);
    assert.deepEqual(env.amends.deliveredFiles, []);
  });
});

describe('plan-context concurrent envelope gathers (Story #4952)', () => {
  /**
   * A provider whose open-Story listing settles after every other gather.
   *
   * This is the axis concurrency actually risks: the listing, the feedback and
   * memory reads, and the docs digest are in flight together, so
   * an envelope that depended on their *completion order* would differ run to
   * run. Delaying one gather past the others is what makes that order differ.
   */
  /**
   * Serialize an envelope for byte comparison, neutralising the one field that
   * is a function of *when* the build ran rather than *what* it was built
   * from: `priorFeedback.fetchedAt`, the wall clock the feedback fetcher
   * stamps on its own result. Everything else must match byte for byte.
   */
  function stableEnvelope(env) {
    return JSON.stringify(env, (key, value) =>
      key === 'fetchedAt' ? '<stamped>' : value,
    );
  }

  function slowListingProvider(delayMs = 40) {
    const provider = buildProvider();
    const { listTicketsByLabel } = provider;
    provider.listTicketsByLabel = async (filters) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return listTicketsByLabel(filters);
    };
    return provider;
  }

  it('seed-file: the envelope is byte-identical whichever gather settles first', async () => {
    const args = {
      mode: 'seed-file',
      seedFilePath: '/tmp/one-pager.md',
      seedFileContent: ONE_PAGER,
      config: {},
      settings: {},
    };
    const natural = await buildPlanContext({
      ...args,
      provider: buildProvider(),
    });
    const reordered = await buildPlanContext({
      ...args,
      provider: slowListingProvider(),
    });
    assert.equal(stableEnvelope(reordered), stableEnvelope(natural));
    // Guard against a vacuous pass: the gathered fields must carry content.
    assert.ok(natural.duplicates.length > 0);
    assert.equal(natural.mode, 'seed-file');
  });

  it('tickets: the envelope is byte-identical whichever gather settles first', async () => {
    const args = {
      mode: 'tickets',
      ticketIds: [301, 302],
      config: { github: { owner: 'o', repo: 'r' } },
      settings: {},
    };
    const natural = await buildPlanContext({
      ...args,
      provider: buildProvider(),
    });
    const reordered = await buildPlanContext({
      ...args,
      provider: slowListingProvider(),
    });
    assert.equal(stableEnvelope(reordered), stableEnvelope(natural));
    assert.deepEqual(
      natural.sourceTickets.map((t) => t.id),
      [301, 302],
    );
  });

  it('amends: the envelope is byte-identical whichever gather settles first', async () => {
    const args = { mode: 'amends', amendsId: 4700, config: {}, settings: {} };
    const priorTicket = async (id) => ({
      id,
      number: id,
      title: 'Widget exporter',
      body: PRIOR_STORY_BODY,
      labels: ['type::story'],
    });

    const fast = buildProvider();
    fast.getTicket = priorTicket;
    const slow = slowListingProvider();
    slow.getTicket = priorTicket;

    const natural = await buildPlanContext({ ...args, provider: fast });
    const reordered = await buildPlanContext({ ...args, provider: slow });
    assert.equal(stableEnvelope(reordered), stableEnvelope(natural));
    assert.equal(natural.amends.priorBody, PRIOR_STORY_BODY);
  });

  it('starts the docs digest while the open-Story listing is still in flight', async () => {
    // The digest reads `settings.docsContextFiles` as it is entered, so a
    // counting getter shows whether it started. Serial, it is unreachable
    // until the listing resolves.
    let docsContextReads = 0;
    const settings = {
      get docsContextFiles() {
        docsContextReads += 1;
        return [];
      },
    };

    let openGate;
    const gate = new Promise((resolve) => {
      openGate = resolve;
    });
    const provider = buildProvider();
    const { listTicketsByLabel } = provider;
    provider.listTicketsByLabel = async (filters) => {
      await gate;
      return listTicketsByLabel(filters);
    };

    const pending = buildPlanContext({
      mode: 'seed-file',
      seedFilePath: '/tmp/one-pager.md',
      seedFileContent: ONE_PAGER,
      provider,
      config: {},
      settings,
    });

    await new Promise((resolve) => setImmediate(resolve));
    const readsBeforeListing = docsContextReads;
    openGate();
    const env = await pending;
    assert.ok(readsBeforeListing > 0, 'the digest waited for the listing');
    assert.ok(env.duplicates.length > 0);
  });
});

describe('plan-context systemPrompts — tickets addendum (Story #5323)', () => {
  it('carries storyTicketsRules only in tickets mode', () => {
    const ticketsPrompts = buildSystemPrompts({ mode: 'tickets' });
    assert.equal(
      ticketsPrompts.storyTicketsRules,
      ticketsModePromptField('tickets').storyTicketsRules,
      'tickets mode renders the addendum from its shared carrier',
    );

    for (const mode of ['seed', 'seed-file', 'amends', undefined]) {
      assert.equal(
        'storyTicketsRules' in buildSystemPrompts({ mode }),
        false,
        `mode ${String(mode)} must not carry the tickets addendum`,
      );
    }
    for (const mode of ['tickets', 'seed', undefined]) {
      const prompts = buildSystemPrompts({ mode });
      for (const field of ['story', 'storySplitRules']) {
        assert.equal(typeof prompts[field], 'string');
      }
      for (const retired of ['spec', 'acceptance']) {
        assert.equal(retired in prompts, false);
      }
    }
  });
});

describe('plan-context planning guidance (PLANNING.md)', () => {
  const GUIDANCE =
    '# Rules\nState what holds when an irreversible call retries.';
  const CLOSE = '\n</project-planning-guidance>';

  async function guidedDir(files = { 'PLANNING.md': GUIDANCE }) {
    const dir = await makeTempDir('plan-ctx-guidance-');
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    return dir;
  }

  function guidedProvider() {
    const provider = buildProvider();
    provider.getTicket = async (id) => ({
      id,
      number: id,
      title: 'Widget exporter',
      body: ONE_PAGER,
      labels: ['type::story'],
    });
    return provider;
  }

  const MODES = [
    { mode: 'seed', seedText: ONE_PAGER },
    { mode: 'seed-file', seedFileContent: ONE_PAGER },
    { mode: 'tickets', ticketIds: [1] },
    { mode: 'amends', amendsId: 4700 },
  ];

  it('appends a root PLANNING.md after the story rules in every mode', async () => {
    const cwd = await guidedDir();
    for (const args of MODES) {
      const env = await buildPlanContext({
        ...args,
        provider: guidedProvider(),
        config: {},
        settings: {},
        cwd,
      });
      const { story } = env.systemPrompts;
      assert.ok(story.startsWith(renderStoryAuthorCore()), args.mode);
      assert.ok(
        story.endsWith(`<project-planning-guidance>\n${GUIDANCE}${CLOSE}`),
        args.mode,
      );
      assert.equal(env.systemPrompts.storySplitRules, renderStorySplitRules());
      assert.equal('planningGuidance' in env, false);
    }
    await rm(cwd, { recursive: true, force: true });
  });

  it('precedes the block with the one fixed precedence sentence', async () => {
    const cwd = await guidedDir();
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: {},
      settings: {},
      cwd,
    });
    const tail = env.systemPrompts.story.slice(renderStoryAuthorCore().length);
    const [, sentence, element] = tail.split('\n\n');
    assert.match(sentence, /cannot relax any framework rule/);
    assert.match(
      sentence,
      /body-format lint, the story schema or a security rule/,
    );
    assert.ok(element.startsWith('<project-planning-guidance>'));
    await rm(cwd, { recursive: true, force: true });
  });

  it('planning.guidanceFile replaces PLANNING.md; missing or empty is a no-op', async () => {
    const cwd = await guidedDir({
      'PLANNING.md': 'root rules',
      'docs/plan.md': 'custom rules',
      'docs/empty.md': '  \n',
    });
    const run = (planning) =>
      buildPlanContext({
        mode: 'seed',
        seedText: ONE_PAGER,
        provider: buildProvider(),
        config: {},
        settings: { planning },
        cwd,
      });
    const custom = await run({ guidanceFile: 'docs/plan.md' });
    assert.match(custom.systemPrompts.story, /custom rules\n<\/project/);
    assert.doesNotMatch(custom.systemPrompts.story, /root rules/);
    for (const guidanceFile of ['docs/missing.md', 'docs/empty.md']) {
      const env = await run({ guidanceFile });
      assert.deepEqual(env.systemPrompts, buildSystemPrompts(), guidanceFile);
    }
    await rm(cwd, { recursive: true, force: true });
  });

  it('a guidance path outside the project root is not read', async () => {
    const outer = await guidedDir({ 'secret.md': 'outside rules' });
    const cwd = path.join(outer, 'project');
    await mkdir(cwd);
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: ONE_PAGER,
      provider: buildProvider(),
      config: { planning: { guidanceFile: '../secret.md' } },
      settings: {},
      cwd,
    });
    assert.deepEqual(env.systemPrompts, buildSystemPrompts());
    await rm(outer, { recursive: true, force: true });
  });

  it('cuts guidance over 8,000 characters, records it, warns on stderr only', async () => {
    const cwd = await guidedDir({ 'PLANNING.md': 'y'.repeat(8_500) });
    const { routeAllOutputToStderr, setLevel } = await import(
      '../.agents/scripts/lib/Logger.js'
    );
    routeAllOutputToStderr();
    setLevel('info');
    let stdout = '';
    const stderr = [];
    const originalError = console.error;
    console.error = (...args) => stderr.push(args.join(' '));
    let env;
    try {
      env = await emitPlanContext({
        mode: 'seed',
        seedText: ONE_PAGER,
        provider: buildProvider(),
        config: {},
        settings: {},
        cwd,
        outPath: path.join(cwd, PLAN_CONTEXT_FILENAME),
        stdout: {
          write(chunk) {
            stdout += chunk;
            return true;
          },
        },
      });
    } finally {
      console.error = originalError;
      setLevel(null);
    }
    assert.ok(
      env.systemPrompts.story.endsWith(`\n${'y'.repeat(8_000)}${CLOSE}`),
    );
    assert.doesNotMatch(env.systemPrompts.story, /y{8001}/);
    assert.deepEqual(env.planningGuidance, {
      file: 'PLANNING.md',
      charsNotRendered: 500,
    });
    assert.ok(stderr.some((l) => /PLANNING\.md truncated at 8000/.test(l)));
    const lines = stdout.split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).digest, 'plan-context');
    await rm(cwd, { recursive: true, force: true });
  });

  it('an envelope cut to the ceiling keeps the guidance block whole', async () => {
    const guidance = 'z'.repeat(8_000);
    const cwd = await guidedDir({ 'PLANNING.md': guidance });
    const env = await buildPlanContext({
      mode: 'seed',
      seedText: 'lorem ipsum dolor sit amet consectetur. '.repeat(9000),
      provider: buildProvider(),
      config: {},
      settings: {},
      cwd,
    });
    assert.ok(env.truncated.length > 0);
    assert.ok(
      Buffer.byteLength(JSON.stringify(env), 'utf-8') <=
        PLAN_CONTEXT_ENVELOPE_BYTE_CEILING,
    );
    assert.ok(
      env.systemPrompts.story.endsWith(
        `<project-planning-guidance>\n${guidance}${CLOSE}`,
      ),
    );
    assert.match(env.systemPrompts.story, /cannot relax any framework rule/);
    await rm(cwd, { recursive: true, force: true });
  });
});
