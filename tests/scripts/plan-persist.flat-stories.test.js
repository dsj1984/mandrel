import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createGh,
  GhExecError,
  GhRateLimitError,
} from '../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../.agents/scripts/lib/Logger.js';
import {
  AGENT_LABELS,
  TYPE_LABELS,
} from '../../.agents/scripts/lib/label-constants.js';
import {
  resolveBaseBranchRef,
  validateTickets,
} from '../../.agents/scripts/lib/orchestration/plan-persist/persist-helpers.js';
import {
  reapStalePlanDirs,
  runPlanPersist,
} from '../../.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js';
import {
  assemblePlanStories,
  createStoryIssues,
  markStoriesReady,
  planStoryFingerprint,
  sanitizeAuthoredLabels,
} from '../../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import { resolveSourceTicketIds } from '../../.agents/scripts/lib/orchestration/plan-persist/supersede-ops.js';
import { serialize } from '../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { FANOUT_CONCURRENCY } from '../../.agents/scripts/lib/util/concurrent-map.js';
import { TicketGateway } from '../../.agents/scripts/providers/github/tickets.js';

/**
 * Story sizes for the fan-out guards below. Every assertion about *how* a
 * fan-out behaves — abandonment, phase ordering — has to run above the bound,
 * because at or below it `concurrentMap` dispatches the whole set up front and
 * the behaviour under test cannot occur. Derived from the bound rather than
 * hard-coded, so a re-tune cannot silently make these guards inert again.
 */
const ABOVE_FANOUT_BOUND = FANOUT_CONCURRENCY + 1;

/**
 * Committed paths the fixtures declare — one per distinct slug.
 *
 * Story #5332 armed the same-wave collision prediction as a hard refusal, so
 * a draft whose siblings all declare ONE path is now rejected before the
 * first `createIssue` — which is the policy, and exactly what these fixtures
 * are not testing. Each slug therefore gets its own path, drawn from the
 * committed test files beside this one rather than a hand-listed pool: every
 * entry must exist at `main` (two tests below assert the run reports zero
 * warnings, and a `refactors-existing` on an absent path warns), and the
 * enumeration keeps enough of them as the suite grows.
 */
const FIXTURE_PATHS = ['tests/scripts', 'tests/lib/orchestration']
  .flatMap((dir) =>
    readdirSync(path.join(import.meta.dirname, '..', '..', dir))
      .filter((name) => name.endsWith('.test.js'))
      .sort()
      .map((name) => `${dir}/${name}`),
  )
  .sort();

/** slug → its declared path, assigned once and stable for the whole file. */
const declaredPaths = new Map();

/**
 * The path a fixture Story declares: distinct per slug, so a multi-Story
 * draft never collides with itself, and stable across repeated `ticket()`
 * calls for the same slug (the resume fingerprint is sensitive to the body).
 */
function declaredPathFor(slug) {
  const existing = declaredPaths.get(slug);
  if (existing) return existing;
  const next = FIXTURE_PATHS[declaredPaths.size];
  if (!next) {
    throw new Error(
      `fixture pool exhausted at ${declaredPaths.size} slugs — two fixture ` +
        'Stories would declare one path and trip the collision gate',
    );
  }
  declaredPaths.set(slug, next);
  return next;
}

function ticket(slug) {
  const acceptance = [`${slug} done`];
  const verify = ['npm test (validate)'];
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance,
    verify,
    body: serialize({
      goal: `Goal of ${slug}.`,
      changes: [
        { path: declaredPathFor(slug), assumption: 'refactors-existing' },
      ],
      acceptance,
      verify,
    }),
  };
}

/**
 * A `ticket()` whose authored content varies independently of slug/title —
 * the axis the resume fingerprint has to be sensitive to.
 */
function ticketWithGoal(slug, goal) {
  const acceptance = [`${slug} done`];
  return {
    ...ticket(slug),
    body: serialize({
      goal,
      changes: [
        { path: declaredPathFor(slug), assumption: 'refactors-existing' },
      ],
      acceptance,
      verify: ['npm test (validate)'],
    }),
  };
}

function fakeProvider({ sources = [], createHook = null } = {}) {
  const issues = new Map();
  const comments = [];
  const updates = [];
  let nextId = 5000;
  for (const source of sources) {
    issues.set(source.id, {
      id: source.id,
      title: source.title ?? `Source ${source.id}`,
      body: source.body ?? '',
      labels: [...(source.labels ?? [])],
      state: source.state ?? 'open',
    });
  }
  return {
    issues,
    comments,
    updates,
    async createIssue({ title, body, labels }) {
      if (createHook) await createHook({ title, body, labels });
      const id = nextId++;
      issues.set(id, { id, title, body, labels: [...labels] });
      return { id, url: `https://example.test/${id}` };
    },
    async getTicket(id) {
      const issue = issues.get(id);
      if (!issue) throw new Error(`ticket #${id} not found`);
      return { ...issue, state: issue.state ?? 'open' };
    },
    async listIssuesByLabel({ state, labels }) {
      return [...issues.values()].filter(
        (issue) =>
          (issue.state ?? 'open') === state &&
          (issue.labels ?? []).includes(labels),
      );
    },
    async updateTicket(id, mutations) {
      updates.push({ id, mutations });
      const issue = issues.get(id);
      if (!issue) throw new Error(`ticket #${id} not found`);
      // Mirror the real provider's `{ labels: { add, remove } }` mutation
      // shape rather than blind-assigning it over `issue.labels`.
      const { labels: labelMutations, ...rest } = mutations;
      Object.assign(issue, rest);
      if (labelMutations) {
        const next = new Set(issue.labels ?? []);
        for (const l of labelMutations.remove ?? []) next.delete(l);
        for (const l of labelMutations.add ?? []) next.add(l);
        issue.labels = [...next];
      }
    },
    async getTicketComments(issueNumber) {
      return comments.filter((c) => c.issueNumber === issueNumber);
    },
    async postComment(issueNumber, payload) {
      const body = typeof payload === 'string' ? payload : payload.body;
      const id = comments.length + 1;
      comments.push({ id, issueNumber, body });
      return { commentId: id, id };
    },
    async updateComment(id, { body }) {
      const comment = comments.find((c) => c.id === id);
      if (!comment) return null;
      comment.body = body;
      return { commentId: id };
    },
  };
}

/**
 * The supersede close is the only thing these assertions are about, but
 * `provider.updates` also records the terminal `agent::ready` flip persist
 * now performs on every created Story. Narrow to the state
 * mutations so a close assertion stays a close assertion.
 */
function closeUpdates(provider) {
  return provider.updates.filter((u) => u.mutations.state !== undefined);
}

describe('base-branch resolution (Story #4541)', () => {
  it('resolves the canonical project.baseBranch', () => {
    assert.equal(
      resolveBaseBranchRef({ project: { baseBranch: 'develop' } }),
      'develop',
    );
  });

  it('falls back to main when project.baseBranch is unset', () => {
    assert.equal(resolveBaseBranchRef({}), 'main');
    assert.equal(resolveBaseBranchRef(undefined), 'main');
  });

  it('ignores a flat top-level baseBranch key', () => {
    assert.equal(resolveBaseBranchRef({ baseBranch: 'trunk' }), 'main');
    assert.equal(
      resolveBaseBranchRef({
        baseBranch: 'stale',
        project: { baseBranch: 'develop' },
      }),
      'develop',
    );
  });

  it('probes origin/<base> when the checkout carries no local base branch', () => {
    // A CI pull-request checkout is detached with only `origin/main`
    // fetched. Probing the bare name there reads every path as absent.
    const git = (cwd, ...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    const upstream = makeTempDir('probe-ref-upstream-');
    git(upstream, 'init', '-q', '-b', 'main');
    git(upstream, 'config', 'user.email', 'test@example.com');
    git(upstream, 'config', 'user.name', 'Test');
    mkdirSync(path.join(upstream, 'src'));
    writeFileSync(path.join(upstream, 'src', 'tracked.js'), 'x\n');
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', 'seed');
    git(upstream, 'checkout', '-q', '-b', 'story-1');
    const clone = path.join(makeTempDir('probe-ref-clone-'), 'repo');
    git(tmpdir(), 'clone', '-q', '--branch', 'story-1', upstream, clone);

    const bareBullet = (slug) => {
      const t = ticket(slug);
      t.body = serialize({
        goal: `Goal of ${slug}.`,
        changes: [{ path: 'src/tracked.js', assumption: 'refactors-existing' }],
        acceptance: t.acceptance,
        verify: t.verify,
      }).replace('`src/tracked.js` — refactors-existing', 'src/tracked.js');
      return t;
    };

    // Only origin/main exists: the tracked file probes clean through it.
    const viaOrigin = validateTickets(
      [bareBullet('clone')],
      {},
      { cwd: clone },
    );
    assert.deepEqual(viaOrigin.errors, []);
    assert.deepEqual(viaOrigin.warnings, []);
    assert.equal(viaOrigin.repairs[0].assumption, 'refactors-existing');

    // A local branch wins when it exists.
    const viaLocal = validateTickets(
      [bareBullet('local')],
      {},
      { cwd: upstream },
    );
    assert.deepEqual(viaLocal.warnings, []);

    // Neither resolves (a shallow checkout, or a misconfigured branch):
    // the probes are skipped and say so, the bare bullet is taken as the
    // in-place edit it almost always is, and nothing is reported absent.
    const skipped = validateTickets(
      [bareBullet('shallow')],
      { project: { baseBranch: 'nope' } },
      { cwd: clone },
    );
    assert.deepEqual(skipped.errors, []);
    assert.equal(skipped.repairs[0].assumption, 'refactors-existing');
    assert.equal(skipped.warnings.length, 1);
    assert.match(skipped.warnings[0], /nope does not resolve in this checkout/);
    assert.match(skipped.warnings[0], /origin\/nope/);
  });

  it('threads the configured branch into the probes, not the literal main', () => {
    // Observable end-to-end: the freshness warning names the ref it probed.
    const undeclared = ticket('probe');
    undeclared.acceptance = [
      'The change is consistent with `.agents/scripts/does-not-exist.js`.',
    ];
    const validated = validateTickets([undeclared], {
      project: { baseBranch: 'a-branch-that-does-not-exist' },
    });
    assert.deepEqual(validated.errors, []);
    // A branch that resolves nowhere skips the probes and names
    // the configured branch in the one warning it leaves.
    assert.ok(
      validated.warnings.some((w) =>
        /a-branch-that-does-not-exist does not resolve/.test(w),
      ),
      JSON.stringify(validated.warnings),
    );
  });
});

describe('runPlanPersist — flat Story ops', () => {
  it('creates one Story by default with agent::ready, no grouping label and no comment', async () => {
    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [ticket('solo')],
        techSpecContent: '## Overview\n\nSmall folded spec.',
      },
      config: {},
      opts: { skipCleanup: true },
    });

    assert.equal(result.stories.length, 1);
    assert.equal(result.primaryStoryId, result.stories[0].id);

    const issue = provider.issues.get(result.primaryStoryId);
    assert.deepEqual(issue.labels, [TYPE_LABELS.STORY, AGENT_LABELS.READY]);
    assert.match(issue.body, /## Spec/);
    assert.deepEqual(provider.comments, []);
  });

  it('carries the planned title over the created Stories, null on a dry run or when off', async () => {
    const persist = (config, opts = {}) =>
      runPlanPersist({
        provider: fakeProvider(),
        artifacts: { stories: [ticket('solo')] },
        config,
        opts: { skipCleanup: true, ...opts },
      });
    const result = await persist({});
    assert.deepEqual(result.sessionTitle, {
      title: `◔ #${result.primaryStoryId}: ${result.stories[0].title}`,
      apply: true,
    });
    assert.equal((await persist({}, { dryRun: true })).sessionTitle, null);
    const off = await persist({
      delivery: { routing: { sessionTitles: false } },
    });
    assert.equal(off.sessionTitle, null);
  });

  it('offers delivering the created Stories as the next action, none on a dry run, titles off or not', async () => {
    const persist = (config, opts = {}) =>
      runPlanPersist({
        provider: fakeProvider(),
        artifacts: { stories: [ticket('one'), ticket('two')] },
        config,
        opts: { skipCleanup: true, ...opts },
      });
    for (const config of [
      {},
      { delivery: { routing: { sessionTitles: false } } },
    ]) {
      const result = await persist(config);
      const ids = result.stories.map((s) => s.id).join(' ');
      assert.deepEqual(result.nextActions, [
        { label: 'Deliver now', command: `/mandrel-deliver ${ids}` },
      ]);
    }
    assert.deepEqual((await persist({}, { dryRun: true })).nextActions, []);
  });

  it('offers delivering the container Epic, and titles by it, when one groups the run', async () => {
    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [ticket('one'), ticket('two'), ticket('three')] },
      config: {},
      opts: {
        skipCleanup: true,
        epic: { title: 'Container', goal: 'Group the three.' },
      },
    });
    assert.ok(result.epic?.id, 'the run created a container Epic');
    assert.deepEqual(result.nextActions, [
      { label: 'Deliver now', command: `/mandrel-deliver ${result.epic.id}` },
    ]);
    assert.deepEqual(result.sessionTitle, {
      title: `◔ #${result.epic.id}: Container`,
      apply: true,
    });
  });

  it('creates Stories WITHOUT agent::ready and flips them only after the last Story and edge exist', async () => {
    // Ready must mean the whole plan is on GitHub. Run ABOVE the fan-out
    // bound; only a run wider than the bound can expose an early flip.
    const order = [];
    const labelsAtCreate = [];
    const provider = fakeProvider({
      createHook: ({ labels }) => {
        order.push('create');
        labelsAtCreate.push([...labels]);
      },
    });
    provider.getDependencyWriteContext = () => ({
      owner: 'o',
      repo: 'r',
      gh: {
        api: async ({ method = 'GET' }) => {
          if (method === 'POST') order.push('edge');
          return { stdout: '[]' };
        },
      },
    });
    const { getTicket } = provider;
    provider.getTicket = async (id) => ({
      ...(await getTicket(id)),
      internalId: id * 10,
    });
    const { updateTicket } = provider;
    provider.updateTicket = async (id, mutations) => {
      if (mutations.labels?.add?.includes(AGENT_LABELS.READY)) {
        order.push('ready');
      }
      return updateTicket(id, mutations);
    };

    const stories = Array.from({ length: ABOVE_FANOUT_BOUND }, (_, i) => ({
      ...ticket(`story-${i}`),
      depends_on: i === 0 ? [] : ['story-0'],
    }));
    const result = await runPlanPersist({
      provider,
      artifacts: { stories },
      config: {},
      opts: { skipCleanup: true },
    });

    assert.deepEqual(
      labelsAtCreate,
      stories.map(() => [TYPE_LABELS.STORY]),
      'the creating POST carries type::story alone',
    );
    const edges = ABOVE_FANOUT_BOUND - 1;
    assert.deepEqual(order, [
      ...Array(ABOVE_FANOUT_BOUND).fill('create'),
      ...Array(edges).fill('edge'),
      ...Array(ABOVE_FANOUT_BOUND).fill('ready'),
    ]);
    for (const { id } of result.stories) {
      assert.ok(provider.issues.get(id).labels.includes(AGENT_LABELS.READY));
    }
  });

  it('resumes a cohort after a mid-creation failure instead of duplicating', async () => {
    // Retry alone cannot fix this (a POST whose response is lost
    // double-creates), so idempotency is the load-bearing half.
    const stories = [ticket('alpha'), ticket('beta'), ticket('gamma')];

    let creates = 0;
    const provider = fakeProvider({
      createHook: () => {
        creates += 1;
        if (creates === 3) throw new Error('502 Bad Gateway');
      },
    });
    await assert.rejects(
      () =>
        runPlanPersist({
          provider,
          artifacts: { stories },
          config: {},
          opts: { skipCleanup: true },
        }),
      /502 Bad Gateway/,
    );
    assert.equal(provider.issues.size, 2, 'two Stories are live and stranded');
    for (const issue of provider.issues.values()) {
      assert.ok(
        !issue.labels.includes(AGENT_LABELS.READY),
        'a stranded Story must not be picked up by /mandrel-deliver',
      );
    }

    const strandedIds = [...provider.issues.keys()];
    const result = await runPlanPersist({
      provider,
      artifacts: { stories },
      config: {},
      opts: { skipCleanup: true },
    });

    assert.equal(
      provider.issues.size,
      3,
      'the resume must complete the cohort, not create a second copy',
    );
    assert.equal(result.stories.length, 3);
    const adopted = result.stories.filter((s) => s.adopted).map((s) => s.id);
    assert.deepEqual(adopted.sort(), strandedIds.sort());
    for (const story of result.stories) {
      assert.ok(
        provider.issues.get(story.id).labels.includes(AGENT_LABELS.READY),
      );
    }
  });

  it('re-persisting the same plan adopts its Stories and posts no comment', async () => {
    const provider = fakeProvider();
    const persist = () =>
      runPlanPersist({
        provider,
        artifacts: { stories: [ticket('alpha'), ticket('beta')] },
        config: {},
        opts: { skipCleanup: true },
      });
    const first = await persist();
    const second = await persist();

    assert.deepEqual(
      second.stories.map((s) => s.id),
      first.stories.map((s) => s.id),
      'the re-persist must adopt the same Stories, not create new ones',
    );
    assert.deepEqual(provider.comments, []);
  });

  it('does not adopt a same-named Story whose authored content drifted', async () => {
    const provider = fakeProvider();
    const first = await runPlanPersist({
      provider,
      artifacts: { stories: [ticketWithGoal('alpha', 'Original goal.')] },
      config: {},
      opts: { skipCleanup: true },
    });
    const staleId = first.primaryStoryId;

    const second = await runPlanPersist({
      provider,
      artifacts: { stories: [ticketWithGoal('alpha', 'REVISED goal.')] },
      config: {},
      opts: { skipCleanup: true },
    });

    assert.notEqual(
      second.primaryStoryId,
      staleId,
      'an edited Story must not silently adopt the pre-edit issue',
    );
    assert.equal(second.stories[0].adopted, false);
    assert.match(
      provider.issues.get(second.primaryStoryId).body,
      /REVISED goal/,
      'the new Story carries the authored content',
    );
    assert.doesNotMatch(
      provider.issues.get(staleId).body,
      /REVISED goal/,
      'adoption never rewrites a body, so the stale Story stays as it was',
    );
  });

  it('still adopts when the authored content is unchanged (resume, not duplicate)', async () => {
    // Positive control for the tightening above: identical artifacts must
    // still resume, or the fingerprint would be useless.
    const provider = fakeProvider();
    const stories = [ticketWithGoal('alpha', 'Original goal.')];
    const first = await runPlanPersist({
      provider,
      artifacts: { stories },
      config: {},
      opts: { skipCleanup: true },
    });
    const second = await runPlanPersist({
      provider,
      artifacts: { stories },
      config: {},
      opts: { skipCleanup: true },
    });

    assert.equal(second.primaryStoryId, first.primaryStoryId);
    assert.equal(second.stories[0].adopted, true);
    assert.equal(provider.issues.size, 1, 'no duplicate was minted');
  });

  it('applies sanitized authored labels and drops runtime-owned axes', async () => {
    const provider = fakeProvider();
    const authored = ticket('labelled');
    authored.labels = [
      'type::story',
      'area::planning',
      'agent::done', // runtime-owned lifecycle axis
      'persona::architect', // retired axis
      '', // malformed
    ];

    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [authored] },
      config: {},
      opts: { skipCleanup: true },
    });

    const { labels } = provider.issues.get(result.primaryStoryId);
    assert.ok(labels.includes(TYPE_LABELS.STORY));
    assert.ok(labels.includes('area::planning'), 'authored label is applied');
    assert.ok(!labels.includes('agent::done'), 'agent::* is runtime-owned');
    assert.ok(!labels.includes('persona::architect'), 'persona::* is retired');
    assert.ok(!labels.includes(''));
  });

  it('lists both text-hygiene lints and the handle repair on one warning list', async () => {
    // The warning list renders each finding kind by its own
    // label, and the acceptance-handle strip is reported beside the
    // `changes[]` repairs rather than applied silently.
    const carried = ticket('carried');
    carried.body = serialize({
      goal: 'Goal of carried.',
      spec: 'The rollout order is TBD.',
      changes: [{ path: 'src/carried.js', assumption: 'creates' }],
    });
    carried.acceptance = [
      'AC-1: the `staffCan` helper refuses an unowned resource',
    ];
    carried.verify = ['npm test'];

    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [carried] },
      config: { project: { baseBranch: 'HEAD' } },
      opts: { skipCleanup: true },
    });

    assert.equal(result.stories.length, 1, 'every finding is advisory');
    assert.ok(
      result.warnings.some((w) => /open question in body/.test(w)),
      JSON.stringify(result.warnings),
    );
    assert.ok(
      result.warnings.some((w) =>
        /pinned identifier in acceptance\[\]/.test(w),
      ),
      JSON.stringify(result.warnings),
    );
    assert.ok(
      result.repairs.some(
        (r) => r.kind === 'acceptance-handle' && r.to.startsWith('the '),
      ),
      JSON.stringify(result.repairs),
    );
    // The persisted checkbox carries exactly one renderer handle.
    const created = [...provider.issues.values()].find((i) =>
      i.title.includes('carried'),
    );
    assert.match(
      created.body,
      /- \[ \] AC-1: the `staffCan` helper refuses an unowned resource/,
    );
    assert.doesNotMatch(created.body, /AC-1: AC-1:/);
  });

  it('warns on a footprint probe the base branch disagreed with, and persists (Story #5312)', async () => {
    // A `creates` on a path that exists at base is a warning the persist
    // proceeds past.
    const mismatched = ticket('drifted');
    mismatched.body = serialize({
      goal: 'Goal of drifted.',
      changes: [
        {
          // This file exists at HEAD, so declaring it as `creates` is a
          // genuine assumption mismatch.
          path: 'tests/scripts/plan-persist.flat-stories.test.js',
          assumption: 'creates',
        },
      ],
      acceptance: ['drifted done'],
      verify: ['npm test (validate)'],
    });

    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [mismatched] },
      // `HEAD` always resolves and the committed file is present at it, so
      // the mismatch is found on a CI `actions/checkout` too.
      config: { project: { baseBranch: 'HEAD' } },
      opts: { skipCleanup: true },
    });

    assert.equal(result.stories.length, 1, 'the persist proceeded');
    assert.ok(
      result.warnings.some((w) => /already exists at the base branch/.test(w)),
      JSON.stringify(result.warnings),
    );
  });

  it('says the paths went unchecked when no base ref resolves', async () => {
    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [ticket('shallow')] },
      config: { project: { baseBranch: 'a-branch-that-does-not-exist' } },
      opts: { skipCleanup: true },
    });
    assert.equal(result.warnings.length, 1);
    assert.match(
      result.warnings[0],
      /does not resolve in this checkout.*nothing checked the paths/,
    );
  });

  it('lists no warning when the gate ran and found nothing', async () => {
    const result = await runPlanPersist({
      provider: fakeProvider(),
      artifacts: { stories: [ticket('tidy')] },
      config: {},
      opts: { skipCleanup: true },
    });
    assert.deepEqual(result.warnings, []);
  });

  it('drops an author-supplied plan-run:: label with a warning, and applies none itself', async (t) => {
    const provider = fakeProvider();
    const authored = ticket('owned');
    authored.labels = ['type::story', 'plan-run::hand-authored', 'area::x'];
    const warned = t.mock.method(Logger, 'warn', () => {});
    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [authored] },
      opts: { skipCleanup: true },
    });
    const { labels } = provider.issues.get(result.primaryStoryId);
    assert.deepEqual(labels, [
      TYPE_LABELS.STORY,
      'area::x',
      AGENT_LABELS.READY,
    ]);
    assert.equal(
      warned.mock.calls.filter((c) =>
        /dropped 1 authored label\(s\).*plan-run::hand-authored/.test(
          c.arguments[0],
        ),
      ).length,
      1,
    );
  });
});

describe('runPlanPersist — superseded source tickets (Story #4535)', () => {
  function supersedingTicket(slug, supersedes) {
    return { ...ticket(slug), supersedes };
  }

  function sourceComments(provider, id) {
    return provider.comments
      .filter((comment) => comment.issueNumber === id)
      .map((comment) => comment.body)
      .join('\n');
  }

  it('comments naming the claiming Story and closes as duplicate', async () => {
    const provider = fakeProvider({
      sources: [{ id: 900, title: 'Old idea' }],
    });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [900])],
      },
      opts: { skipCleanup: true, sourceTicketIds: [900], rewriteSource: false },
    });

    const storyId = result.primaryStoryId;
    assert.deepEqual(result.supersede.closed, [900]);
    assert.deepEqual(result.supersede.failed, []);

    const body = sourceComments(provider, 900);
    assert.match(body, new RegExp(`Superseded by #${storyId}`));
    assert.match(body, /Story solo/);
    assert.match(body, new RegExp(`type="superseded-by" story="${storyId}"`));
    // Names the specific Story, not a blanket plan-run reference.
    assert.doesNotMatch(body, /superseded by this plan-run/i);

    assert.deepEqual(closeUpdates(provider), [
      { id: 900, mutations: { state: 'closed', state_reason: 'duplicate' } },
    ]);
    assert.equal(provider.issues.get(900).state, 'closed');
  });

  it('renders the per-supersede note authored on the Story', async () => {
    const provider = fakeProvider({ sources: [{ id: 901 }] });
    await runPlanPersist({
      provider,
      artifacts: {
        stories: [
          supersedingTicket('solo', [
            {
              id: 901,
              note: 'The filed fix is provably inert — recorded here.',
            },
          ]),
        ],
      },
      opts: { skipCleanup: true, sourceTicketIds: [901], rewriteSource: false },
    });

    assert.match(
      sourceComments(provider, 901),
      /The filed fix is provably inert — recorded here\./,
    );
  });

  it('maps each source to exactly one Story when N>1', async () => {
    const provider = fakeProvider({ sources: [{ id: 910 }, { id: 911 }] });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [
          supersedingTicket('one', [910]),
          supersedingTicket('two', [911]),
        ],
      },
      opts: { skipCleanup: true, sourceTicketIds: [910, 911] },
    });

    const byslug = new Map(result.stories.map((s) => [s.slug, s.id]));
    assert.match(
      sourceComments(provider, 910),
      new RegExp(`Superseded by #${byslug.get('one')}`),
    );
    assert.match(
      sourceComments(provider, 911),
      new RegExp(`Superseded by #${byslug.get('two')}`),
    );
    assert.doesNotMatch(sourceComments(provider, 910), /plan-run/);
  });

  it('assigns an unclaimed source id to the primary Story and closes it (Story #5342)', async () => {
    const provider = fakeProvider({ sources: [{ id: 920 }, { id: 921 }] });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [920])],
      },
      opts: { skipCleanup: true, sourceTicketIds: [920, 921] },
    });
    // Both sources are superseded and closed — the default assignment is a
    // completion of the map, not a silent drop.
    assert.deepEqual(result.supersede.closed.sort(), [920, 921]);
    assert.ok(
      result.warnings.some((w) => /#921 was claimed by no Story/.test(w)),
      `the default assignment is reported: ${result.warnings.join('\n')}`,
    );
  });

  it('rejects a Story claiming a ticket that was not a source', async () => {
    const provider = fakeProvider({ sources: [{ id: 930 }] });
    await assert.rejects(
      () =>
        runPlanPersist({
          provider,
          artifacts: {
            stories: [supersedingTicket('solo', [930, 999])],
          },
          opts: { skipCleanup: true, sourceTicketIds: [930] },
        }),
      /#999, which was not passed to --tickets/,
    );
    assert.equal(provider.issues.size, 1);
  });

  it('--no-close-superseded leaves sources open but still creates Stories', async () => {
    const provider = fakeProvider({ sources: [{ id: 940 }] });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [940])],
      },
      opts: {
        skipCleanup: true,
        sourceTicketIds: [940],
        closeSuperseded: false,
      },
    });

    assert.equal(result.stories.length, 1);
    assert.equal(result.supersede.enabled, false);
    assert.equal(result.supersede.reason, 'disabled-by-flag');
    assert.equal(sourceComments(provider, 940), '');
    assert.deepEqual(closeUpdates(provider), []);
    assert.equal(provider.issues.get(940).state, 'open');
  });

  it('--dry-run writes nothing and reports what it would have done', async () => {
    const provider = fakeProvider({ sources: [{ id: 950 }] });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [950])],
      },
      opts: {
        skipCleanup: true,
        sourceTicketIds: [950],
        dryRun: true,
        rewriteSource: false,
      },
    });

    assert.equal(result.supersede.dryRun, true);
    // Reported by slug: dry-run creates no issue, so the only Story
    // identifier that means anything here is the slug.
    assert.deepEqual(result.supersede.planned, [
      { ticket: 950, storySlug: 'solo' },
    ]);
    assert.deepEqual(result.supersede.closed, []);
    assert.equal(sourceComments(provider, 950), '');
    assert.deepEqual(closeUpdates(provider), []);
    assert.equal(provider.issues.get(950).state, 'open');
  });

  it('skips an already-closed source rather than re-commenting', async () => {
    const provider = fakeProvider({
      sources: [{ id: 960, state: 'closed' }],
    });
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [960])],
      },
      opts: { skipCleanup: true, sourceTicketIds: [960] },
    });

    assert.deepEqual(result.supersede.closed, []);
    assert.deepEqual(result.supersede.skipped, [
      { ticket: 960, reason: 'already-closed' },
    ]);
    assert.equal(sourceComments(provider, 960), '');
    assert.deepEqual(closeUpdates(provider), []);
  });

  it('skips an inaccessible source without failing the run', async () => {
    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [970])],
      },
      opts: { skipCleanup: true, sourceTicketIds: [970] },
    });

    assert.equal(result.stories.length, 1);
    assert.deepEqual(result.supersede.closed, []);
    assert.equal(result.supersede.skipped[0].ticket, 970);
    assert.match(result.supersede.skipped[0].reason, /inaccessible/);
  });

  it('reports a close failure without failing the run or orphaning Stories', async () => {
    const provider = fakeProvider({ sources: [{ id: 980 }, { id: 981 }] });
    provider.updateTicket = async (id) => {
      if (id === 980) throw new Error('403 forbidden');
      provider.issues.get(id).state = 'closed';
    };

    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [980, 981])],
      },
      opts: { skipCleanup: true, sourceTicketIds: [980, 981] },
    });

    // The Story survives — bookkeeping never fails the run.
    assert.equal(result.stories.length, 1);
    assert.ok(provider.issues.get(result.primaryStoryId));
    assert.deepEqual(result.supersede.closed, [981]);
    assert.deepEqual(result.supersede.failed, [
      { ticket: 980, reason: '403 forbidden' },
    ]);
  });

  it('runs no close phase in seed mode (no source tickets)', async () => {
    const provider = fakeProvider();
    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [ticket('solo')] },
      opts: { skipCleanup: true },
    });

    assert.equal(result.stories.length, 1);
    assert.equal(result.supersede.enabled, false);
    assert.equal(result.supersede.reason, 'no-source-tickets');
    assert.equal(result.supersede.sourceTicketOrigin, 'none');
    assert.deepEqual(closeUpdates(provider), []);
  });

  // The flagless path. `--source-tickets` is never passed; the
  // ids come off the plan-context envelope the run already emitted.
  it('closes the source ticket when the ids were derived from the envelope, with no --source-tickets flag', async () => {
    const provider = fakeProvider({ sources: [{ id: 4525, title: 'Old' }] });
    const { ids, origin } = resolveSourceTicketIds({
      envelope: {
        mode: 'tickets',
        sourceTickets: [{ id: 4525, title: 'Old', body: '' }],
      },
    });

    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: [supersedingTicket('solo', [4525])],
      },
      opts: {
        skipCleanup: true,
        sourceTicketIds: ids,
        sourceTicketOrigin: origin,
        rewriteSource: false,
      },
    });

    assert.equal(result.supersede.sourceTicketOrigin, 'envelope');
    assert.deepEqual(result.supersede.closed, [4525]);
    assert.equal(provider.issues.get(4525).state, 'closed');
  });

  // The vacuous-pass hole itself: an envelope-derived source set turns a
  // forgotten `supersedes[]` into an audible outcome instead of an empty-set
  // pass that reported success.
  it('assigns the envelope source to the primary Story when no Story claims it', async () => {
    const provider = fakeProvider({ sources: [{ id: 4525 }] });
    const { ids } = resolveSourceTicketIds({
      envelope: { mode: 'tickets', sourceTickets: [{ id: 4525 }] },
    });

    const result = await runPlanPersist({
      provider,
      artifacts: { stories: [ticket('solo')] },
      opts: { skipCleanup: true, sourceTicketIds: ids, rewriteSource: false },
    });
    assert.ok(
      result.warnings.some((w) => /#4525 was claimed by no Story/.test(w)),
    );
    assert.deepEqual(result.supersede.closed, [4525]);
    assert.equal(provider.issues.get(4525).state, 'closed');
  });
});

describe('sanitizeAuthoredLabels (Story #4541)', () => {
  it('always guarantees type::story and dedupes', () => {
    assert.deepEqual(sanitizeAuthoredLabels(undefined, 's'), [
      TYPE_LABELS.STORY,
    ]);
    assert.deepEqual(sanitizeAuthoredLabels([], 's'), [TYPE_LABELS.STORY]);
    assert.deepEqual(sanitizeAuthoredLabels(['area::x', 'area::x'], 's'), [
      TYPE_LABELS.STORY,
      'area::x',
    ]);
  });

  it('drops the axes the runtime owns and the retired persona axis', () => {
    assert.deepEqual(
      sanitizeAuthoredLabels(
        ['agent::ready', 'type::epic', 'persona::qa', 'area::planning'],
        's',
      ),
      [TYPE_LABELS.STORY, 'area::planning'],
    );
  });

  it('drops hand-authored route::* entries — the route axis is runtime-derived (Story #4707)', () => {
    assert.deepEqual(
      sanitizeAuthoredLabels(['route::lite', 'route::full', 'area::x'], 's'),
      [TYPE_LABELS.STORY, 'area::x'],
    );
  });

  it('drops malformed entries rather than posting them', () => {
    assert.deepEqual(
      sanitizeAuthoredLabels(['  ', 42, null, 'x'.repeat(51), 'ok'], 's'),
      [TYPE_LABELS.STORY, 'ok'],
    );
  });

  it('trims surrounding whitespace', () => {
    assert.deepEqual(sanitizeAuthoredLabels(['  area::x  '], 's'), [
      TYPE_LABELS.STORY,
      'area::x',
    ]);
  });
});

describe('planStoryFingerprint (Story #4541)', () => {
  it('is deterministic across runs over the same authored artifacts', () => {
    const story = { slug: 'alpha', title: 'Story alpha' };
    assert.equal(
      planStoryFingerprint(story),
      planStoryFingerprint({ ...story }),
    );
  });

  it('distinguishes different slugs and titles', () => {
    const base = planStoryFingerprint({ slug: 'alpha', title: 'T' });
    assert.notEqual(base, planStoryFingerprint({ slug: 'beta', title: 'T' }));
    assert.notEqual(base, planStoryFingerprint({ slug: 'alpha', title: 'U' }));
  });

  it('depends on the body — a same-named Story with different content is not the same Story', () => {
    // The safety property of adoption: a fingerprint hit must mean "this open
    // Story is byte-identical to what we would author". Keying on slug+title
    // alone let an unrelated later plan adopt (and never rewrite) a stale
    // Story, and let an edited stories.json resume onto its own pre-edit body.
    assert.notEqual(
      planStoryFingerprint({ slug: 'a', title: 'T', body: 'one' }),
      planStoryFingerprint({ slug: 'a', title: 'T', body: 'two' }),
    );
  });

  it('is stable across a run and its resume (assembled body, slug depends_on)', () => {
    // The rationale that kept the body out was that creation substitutes real
    // issue ids into depends_on footers. It does — but only into the *posted*
    // body, in renderStoryBodyForCreate. The fingerprint is taken over the
    // assembled body, which is a pure function of stories.json, so a resume
    // reproduces it exactly.
    const assembled = { slug: 'a', title: 'T', body: 'goal\n\nblocked by b' };
    assert.equal(
      planStoryFingerprint(assembled),
      planStoryFingerprint({ ...assembled }),
    );
  });

  it('treats a missing body as empty rather than throwing', () => {
    assert.equal(
      planStoryFingerprint({ slug: 'a', title: 'T' }),
      planStoryFingerprint({ slug: 'a', title: 'T', body: '' }),
    );
  });
});

describe('reapStalePlanDirs (Story #4541)', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('reaps abandoned plan dirs, keeps fresh ones and non-plan dirs', async () => {
    const workRoot = makeTempDir('plan-reap-');
    try {
      const config = { project: { paths: { tempRoot: workRoot } } };
      const make = (name, ageMs) => {
        const dir = path.join(workRoot, name);
        mkdirSync(dir, { recursive: true });
        const when = new Date(Date.now() - ageMs);
        utimesSync(dir, when, when);
        return dir;
      };
      const stale = make('plan-abandoned', 30 * DAY);
      const fresh = make('plan-in-progress', 1 * DAY);
      const current = make('plan-current', 30 * DAY);
      const unrelated = make('epic-4541', 30 * DAY);

      const { reaped } = await reapStalePlanDirs({ config, keepDir: current });

      assert.deepEqual(reaped, [stale]);
      assert.equal(existsSync(stale), false);
      assert.equal(existsSync(fresh), true, 'a live run must survive');
      assert.equal(existsSync(current), true, 'this run keeps its own dir');
      assert.equal(existsSync(unrelated), true, 'only plan-* is in scope');
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it('is a silent no-op when the temp root does not exist', async () => {
    const missing = path.join(tmpdir(), 'plan-reap-absent-does-not-exist');
    assert.deepEqual(
      await reapStalePlanDirs({
        config: { project: { paths: { tempRoot: missing } } },
      }),
      { reaped: [] },
    );
  });
});

/**
 * Wrap a provider method so the test can observe how many calls are in flight
 * at once, and hold each call open long enough for overlap to be visible.
 *
 * A serial loop can never exceed a peak of 1; a bounded fan-out must exceed 1
 * and must never exceed its bound.
 */
function trackInFlight(target, method, { hold = 5 } = {}) {
  const original = target[method].bind(target);
  const state = { peak: 0, inFlight: 0, calls: [] };
  target[method] = async (...args) => {
    state.inFlight += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    state.calls.push(args[0]);
    try {
      await new Promise((resolve) => setTimeout(resolve, hold));
      return await original(...args);
    } finally {
      state.inFlight -= 1;
    }
  };
  return state;
}

describe('markStoriesReady — bounded concurrency (Story #4952)', () => {
  it('flips every Story concurrently, under the bound, in created order', async () => {
    const provider = fakeProvider();
    const created = Array.from({ length: 9 }, (_, i) => ({
      id: 7000 + i,
      slug: `story-${i}`,
    }));
    for (const story of created) {
      provider.issues.set(story.id, { id: story.id, labels: [] });
    }

    const flips = trackInFlight(provider, 'updateTicket');
    const { readied } = await markStoriesReady({ provider, created });

    assert.deepEqual(
      readied,
      created.map((s) => s.id),
      'readied[] follows created[] order, as the serial loop produced it',
    );
    assert.ok(flips.peak > 1, `expected concurrent flips, peak=${flips.peak}`);
    assert.ok(
      flips.peak <= 4,
      `expected a bounded fan-out, peak=${flips.peak}`,
    );
    for (const story of created) {
      assert.ok(
        provider.issues.get(story.id).labels.includes(AGENT_LABELS.READY),
      );
    }
  });

  it('collects every failure instead of fast-failing on the first one', async () => {
    // The contract the conversion must not lose: the closing error names the
    // COMPLETE set of ids that still need the label by hand, so every Story is
    // attempted even after an earlier PATCH rejects. concurrentMap's
    // first-rejection-wins policy would abandon the rest.
    //
    // Sized ABOVE the bound on purpose. At n <= concurrency every
    // unit is dispatched before the first rejection can be observed, so an
    // implementation that DID abandon the remainder would still attempt all of
    // them and this assertion could never fail. The failures are seeded in the
    // first dispatched window so the abandoned tail is the one being counted.
    const provider = fakeProvider();
    const size = ABOVE_FANOUT_BOUND + 4;
    const created = Array.from({ length: size }, (_, i) => ({
      id: 7100 + i,
      slug: `story-${i}`,
    }));
    assert.ok(
      created.length > FANOUT_CONCURRENCY,
      'the guard is only meaningful above the fan-out bound',
    );
    for (const story of created) {
      provider.issues.set(story.id, { id: story.id, labels: [] });
    }
    const failing = new Set([7100, 7102]);
    const attempted = [];
    provider.updateTicket = async (id) => {
      attempted.push(id);
      // Yield so the first rejections land while later units are still
      // undispatched — the exact window an abandoning implementation loses.
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (failing.has(id)) {
        throw new Error(`boom ${id}`);
      }
      provider.issues.get(id).labels.push(AGENT_LABELS.READY);
    };

    await assert.rejects(
      () => markStoriesReady({ provider, created }),
      (err) => {
        assert.match(err.message, /#7100 \(story-0\): boom 7100/);
        assert.match(err.message, /#7102 \(story-2\): boom 7102/);
        assert.match(err.message, /2 Story\(ies\) were created/);
        return true;
      },
    );
    assert.deepEqual(
      attempted.sort((a, b) => a - b),
      created.map((s) => s.id),
      'the first failure must not abandon the remaining flips',
    );
    // Every Story that could be flipped still was — including the tail an
    // abandoning fan-out would never have reached.
    for (const story of created) {
      if (failing.has(story.id)) continue;
      assert.ok(
        provider.issues.get(story.id).labels.includes(AGENT_LABELS.READY),
        `#${story.id} must still have been flipped`,
      );
    }
  });

  it('keeps collecting every failure when the flips run through the real retrying write path (Story #4961)', async () => {
    // The two halves of this Story meet here: the ready flip now goes through
    // `withTransientRetry` inside TicketGateway, and `markStoriesReady` must
    // still report the COMPLETE failure set on the other side of it. Driven
    // through the real gateway rather than a hand-rolled fake, so the retry is
    // the production one.
    //
    // #7200 is rate-limited once and then succeeds — it must NOT appear as a
    // failure. #7201 is refused permanently — it must, and on the first
    // attempt, because a permanent error is not retry-eligible.
    const rateLimitedOnce = new Set([7200]);
    const calls = [];
    const exec = async ({ args }) => {
      const id = Number(args[3].match(/issues\/(\d+)/)[1]);
      calls.push(id);
      if (rateLimitedOnce.has(id)) {
        rateLimitedOnce.delete(id);
        throw new GhRateLimitError('gh-exec: gh API rate limit exceeded');
      }
      if (id === 7201) {
        throw new GhExecError('gh-exec: gh exited with code 422: refused');
      }
      return { stdout: '{}', stderr: '', code: 0 };
    };
    const provider = new TicketGateway({
      gh: createGh(exec),
      owner: 'o',
      repo: 'r',
    });
    const created = [
      { id: 7200, slug: 'retried' },
      { id: 7201, slug: 'refused' },
      { id: 7202, slug: 'clean' },
    ];

    await assert.rejects(
      () => markStoriesReady({ provider, created }),
      (err) => {
        assert.match(err.message, /#7201 \(refused\): .*refused/);
        assert.doesNotMatch(
          err.message,
          /#7200/,
          'a retried-then-successful flip is not a failure',
        );
        assert.match(err.message, /1 Story\(ies\) were created/);
        return true;
      },
    );
    assert.deepEqual(
      calls.filter((id) => id === 7200).length,
      2,
      'the rate-limited flip was retried',
    );
    assert.equal(
      calls.filter((id) => id === 7201).length,
      1,
      'the permanent refusal was not retried',
    );
    assert.ok(calls.includes(7202), 'the remaining flip was still attempted');
  });
});

describe('createStoryIssues — deliberately serial (Story #4952 AC-3)', () => {
  it('creates dependency-ordered Stories one at a time so idBySlug is filled in order', async () => {
    // NOT an independent fan-out: renderStoryBodyForCreate resolves a Story's
    // depends_on slugs against ids its siblings were just minted with, and
    // idBySlug fills in loop order. Concurrent creation would render
    // `#undefined` dependency refs.
    const provider = fakeProvider();
    const creates = trackInFlight(provider, 'createIssue');

    const { stories } = assemblePlanStories([
      { ...ticket('base'), depends_on: [] },
      { ...ticket('middle'), depends_on: ['base'] },
      { ...ticket('leaf'), depends_on: ['middle'] },
    ]);
    const { created } = await createStoryIssues({ provider, stories });

    assert.equal(
      creates.peak,
      1,
      `createStoryIssues must stay serial, peak=${creates.peak}`,
    );
    assert.deepEqual(
      created.map((s) => s.slug),
      ['base', 'middle', 'leaf'],
      'creation follows the dependency order',
    );

    const idBySlug = new Map(created.map((s) => [s.slug, s.id]));
    const middleBody = provider.issues.get(idBySlug.get('middle')).body;
    const leafBody = provider.issues.get(idBySlug.get('leaf')).body;
    assert.match(middleBody, new RegExp(`#${idBySlug.get('base')}`));
    assert.match(leafBody, new RegExp(`#${idBySlug.get('middle')}`));
    assert.doesNotMatch(middleBody, /#undefined/);
    assert.doesNotMatch(leafBody, /#undefined/);
  });
});

describe('supersede close — bounded concurrency (Story #4952)', () => {
  function supersedingTicket(slug, supersedes) {
    return { ...ticket(slug), supersedes };
  }

  it('closes distinct tickets concurrently, keeping probe → comment → close per ticket', async () => {
    const sourceIds = [940, 941, 942, 943, 944];
    const provider = fakeProvider({
      sources: sourceIds.map((id) => ({ id, title: `Source ${id}` })),
    });

    const log = new Map(sourceIds.map((id) => [id, []]));
    let inFlight = 0;
    let peak = 0;

    const { getTicket } = provider;
    provider.getTicket = async (id, opts) => {
      if (log.has(id)) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        log.get(id).push('probe');
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      }
      return getTicket(id, opts);
    };
    const { postComment } = provider;
    provider.postComment = async (issueNumber, payload) => {
      if (log.has(issueNumber)) log.get(issueNumber).push('comment');
      return postComment(issueNumber, payload);
    };
    const { updateTicket } = provider;
    provider.updateTicket = async (id, mutations) => {
      if (log.has(id) && mutations.state === 'closed') {
        log.get(id).push('close');
      }
      return updateTicket(id, mutations);
    };

    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: sourceIds.map((id, i) =>
          supersedingTicket(`story-${i}`, [id]),
        ),
      },
      opts: { skipCleanup: true, sourceTicketIds: sourceIds },
    });

    assert.deepEqual(
      result.supersede.closed,
      sourceIds,
      'report order is stable',
    );
    assert.deepEqual(result.supersede.failed, []);
    assert.ok(
      peak > 1,
      `expected concurrent probes across tickets, peak=${peak}`,
    );
    assert.ok(peak <= 4, `expected a bounded fan-out, peak=${peak}`);
    for (const id of sourceIds) {
      assert.deepEqual(
        log.get(id),
        ['probe', 'comment', 'close'],
        `#${id} must stay probe → comment → close`,
      );
    }
  });

  it('keeps per-unit failures per-unit — one bad ticket never abandons the rest', async () => {
    // Sized above the fan-out bound. At n <= concurrency every
    // unit is already dispatched when the first one refuses, so a unit that
    // let its rejection escape would still leave the rest closed and this
    // assertion could not fail. The refusal is seeded in the first dispatched
    // window so the tail is genuinely at risk.
    const sourceIds = Array.from(
      { length: ABOVE_FANOUT_BOUND + 2 },
      (_, i) => 950 + i,
    );
    const refusedId = 951;
    const provider = fakeProvider({
      sources: sourceIds.map((id) => ({ id })),
    });
    const { updateTicket } = provider;
    provider.updateTicket = async (id, mutations) => {
      if (id === refusedId && mutations.state === 'closed') {
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error('close refused');
      }
      return updateTicket(id, mutations);
    };

    const result = await runPlanPersist({
      provider,
      artifacts: {
        stories: sourceIds.map((id, i) =>
          supersedingTicket(`story-${i}`, [id]),
        ),
      },
      opts: { skipCleanup: true, sourceTicketIds: sourceIds },
    });

    const expectedClosed = sourceIds.filter((id) => id !== refusedId);
    assert.deepEqual(
      result.supersede.closed,
      expectedClosed,
      'one refused unit must not abandon the tail',
    );
    assert.deepEqual(result.supersede.failed, [
      { ticket: refusedId, reason: 'close refused' },
    ]);
    for (const id of expectedClosed) {
      assert.equal(provider.issues.get(id).state, 'closed', `#${id} closed`);
    }
  });
});
