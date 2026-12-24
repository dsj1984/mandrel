/**
 * Persist-side coverage for deterministic draft reachability on the flat
 * Story persist path:
 *
 *   - a new page with no owner → NAMED SOFT FAILURE
 *     (`PLAN_REACHABILITY_ORPHANS`) with ZERO provider calls, for an object
 *     body and a markdown body alike;
 *   - an owned page, an edit or a removal → persist completes;
 *   - unconfigured `planning.navigation`, or no readable base → a reported
 *     skip.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { Logger } from '../../.agents/scripts/lib/Logger.js';
import { AGENT_LABELS } from '../../.agents/scripts/lib/label-constants.js';
import { runPlanPersist } from '../../.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js';
import {
  parse,
  serialize,
} from '../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const OPERATOR = 'plan-persist-reachability-tester';

const SHAPES = ['object', 'string'];

/** The template's shape, or the same Story as markdown. */
function ticket(slug, { filePath, acceptance = [`${slug} done`], shape } = {}) {
  const fields = { goal: `Goal of ${slug}.`, changes: [filePath] };
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    body: shape === 'string' ? serialize(parse(fields).body) : fields,
    depends_on: [],
    acceptance,
    verify: ['npm test'],
  };
}

/**
 * A checkout on a Story branch whose local `main` is one commit behind
 * `origin/main`; the commit it lacks added `pages/late.tsx`.
 */
function staleCheckout() {
  const cwd = makeTempDir('plan-persist-reach-repo-');
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const commit = (file) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', file);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  commit('pages/home.tsx');
  git('checkout', '-q', '-b', 'story-1');
  commit('pages/late.tsx');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return cwd;
}

function buildStubProvider() {
  let nextId = 9700;
  let nextCommentId = 2000;
  const issues = new Map();
  const comments = new Map();
  return {
    issues,
    comments,
    createIssueCalls: 0,
    async createIssue({ title, body, labels }) {
      this.createIssueCalls += 1;
      const id = nextId++;
      issues.set(id, { id, title, body, labels: labels ?? [], state: 'open' });
      return { id, url: `https://stub/issues/${id}` };
    },
    // Persist's terminal step flips every created Story to `agent::ready`
    // once all of them exist, so a provider driving a full run must accept the label mutation.
    async updateTicket(id, mutations) {
      const issue = issues.get(id);
      if (!issue) throw new Error(`ticket #${id} not found`);
      const next = new Set(issue.labels ?? []);
      for (const l of mutations.labels?.remove ?? []) next.delete(l);
      for (const l of mutations.labels?.add ?? []) next.add(l);
      issue.labels = [...next];
    },
    async getTicketComments(id) {
      return comments.get(id) ?? [];
    },
    async createComment(id, body) {
      const cid = nextCommentId++;
      const arr = comments.get(id) ?? [];
      arr.push({ id: cid, body });
      comments.set(id, arr);
      return { id: cid, body };
    },
    async postComment(id, payload) {
      const body = typeof payload === 'string' ? payload : payload.body;
      return this.createComment(id, body);
    },
    async deleteComment() {
      return false;
    },
  };
}

let sandbox;
let config;
let cwd;

before(() => {
  cwd = staleCheckout();
});

beforeEach(() => {
  sandbox = makeTempDir('plan-persist-reach-');
  config = {
    github: { operatorHandle: OPERATOR },
    project: { paths: { tempRoot: path.join(sandbox, 'temp') } },
  };
});

afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

const NAV_PLANNING = {
  navigation: {
    routeGlobs: ['pages/**'],
    navRegistry: ['nav-registry.ts'],
  },
};

function baseInput(provider, { artifacts = {}, planning, opts = {} } = {}) {
  return {
    provider,
    artifacts: {
      stories: [ticket('default', { filePath: 'src/default.js' })],
      techSpecContent: '## Overview\nReachability fixture.\n',
      ...artifacts,
    },
    config: planning ? { ...config, planning } : config,
    opts: { skipCleanup: true, cwd, ...opts },
  };
}

/** Counts every provider call, reads included. */
function countCalls(provider) {
  const counter = { calls: 0 };
  counter.provider = new Proxy(provider, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== 'function') return value;
      return (...args) => {
        counter.calls += 1;
        return value.apply(target, args);
      };
    },
  });
  return counter;
}

for (const shape of SHAPES) {
  describe(`plan-persist — navigation check on a ${shape} body`, () => {
    const adds = (extra = {}) =>
      ticket('reports', { filePath: 'pages/reports.tsx', shape, ...extra });
    const run = (stories, extra = {}) =>
      runPlanPersist(
        baseInput(extra.provider ?? buildStubProvider(), {
          artifacts: { stories, techSpecContent: extra.techSpec ?? null },
          planning: NAV_PLANNING,
          opts: extra.opts,
        }),
      );

    for (const dryRun of [false, true]) {
      it(`refuses a new page with no owner before any provider call${dryRun ? ', dry run included' : ''}`, async () => {
        const counter = countCalls(buildStubProvider());
        await assert.rejects(
          run([adds()], { provider: counter.provider, opts: { dryRun } }),
          (err) => {
            assert.equal(err.code, 'PLAN_REACHABILITY_ORPHANS');
            assert.match(err.message, /reports: pages\/reports\.tsx/);
            assert.match(err.message, /nav-registry\.ts/);
            assert.match(err.message, /stories\.json/);
            assert.deepEqual(err.orphans, [
              { story: 'reports', paths: ['pages/reports.tsx'] },
            ]);
            return true;
          },
        );
        assert.equal(counter.calls, 0);
      });
    }

    it('persists once a top-level acceptance item names the registry', async () => {
      const provider = buildStubProvider();
      const acceptance = ['page is registered in nav-registry.ts'];
      const result = await run([adds({ acceptance })], { provider });
      assert.equal(result.reachability.status, 'ok');
      const issue = provider.issues.get(result.primaryStoryId);
      assert.ok(issue.labels.includes(AGENT_LABELS.READY));
    });

    it('reads the shared tech spec as part of the Story', async () => {
      const result = await run([adds()], {
        techSpec: 'Menu entry: nav-registry.ts.',
      });
      assert.equal(result.reachability.status, 'ok');
    });

    it('passes an edit and a removal of a page, on a stale checkout too', async () => {
      const edits = ticket('edits', { filePath: 'pages/late.tsx', shape });
      const removes = ticket('removes', {
        filePath: { path: 'pages/home.tsx', assumption: 'deletes' },
        shape,
      });
      const result = await run([edits, removes]);
      assert.equal(result.reachability.status, 'ok');
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(result.newPaths, []);
    });
  });
}

describe('plan-persist — navigation check, skipped', () => {
  it('is a silent no-op when planning.navigation is unconfigured — the result says why', async () => {
    const result = await runPlanPersist(
      baseInput(buildStubProvider(), {
        artifacts: {
          stories: [ticket('orphan-page', { filePath: 'pages/reports.tsx' })],
        },
      }),
    );
    assert.equal(result.reachability.status, 'skipped');
    assert.match(
      result.reachability.reasons[0],
      /No planning\.navigation\.routeGlobs/,
    );
    assert.deepEqual(result.newPaths, ['pages/reports.tsx']);
  });

  it('says once that both checks were skipped when no base branch can be read, and persists', async (t) => {
    const lines = [];
    for (const level of ['info', 'warn']) {
      t.mock.method(Logger, level, (m) => lines.push(String(m)));
    }
    const provider = buildStubProvider();
    const input = baseInput(provider, {
      artifacts: {
        stories: [
          ticket('reports', {
            filePath: 'pages/reports.tsx',
            acceptance: ['src/nowhere.ts is gone'],
          }),
        ],
      },
      planning: NAV_PLANNING,
    });
    input.config.project.baseBranch = 'nope';
    const result = await runPlanPersist(input);
    assert.equal(provider.createIssueCalls, 1);
    assert.equal(result.reachability.status, 'skipped');
    assert.equal(result.newPaths, null);
    assert.equal(result.warnings.length, 1);
    assert.match(
      result.warnings[0],
      /^base branch nope cannot be read .*origin\/nope.*path checks and the navigation check were skipped/,
    );
    assert.equal(lines.filter((l) => /skipped/.test(l)).length, 1);
  });
});
