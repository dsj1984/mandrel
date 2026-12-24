/**
 * Board setup and board adds over the one GitHub client: each case answers in
 * `gh`'s own words, exit code and all, and reads what the provider reports.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  classify,
  createGh,
  exec,
} from '../../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../../.agents/scripts/lib/Logger.js';
import { resetBoardAccessLatch } from '../../../.agents/scripts/lib/orchestration/board-access-latch.js';
import { GitHubProvider } from '../../../.agents/scripts/providers/github.js';
import { makeClock, makeLimitedSpawn } from '../../helpers/limited-gh.js';

const NO_USER = "gh: Could not resolve to a User with the login of 'acme'.";
const NO_ORG =
  "gh: Could not resolve to an Organization with the login of 'acme'.";
const NO_SCOPE =
  "gh: Your token has not been granted the required scopes to execute this query. The 'projectV2' field requires one of the following scopes: ['read:project'], but your token has only been granted the: ['repo'] scopes.";
const BLOCKED =
  'gh: GitHub GraphQL is not available from Claude Code sessions (HTTP 403)';

/**
 * A provider over a `gh` that answers each GraphQL query with the first rule
 * whose text it contains: a `data` object, or the stderr of an exit 1.
 */
function boardProvider(rules, config = {}) {
  const queries = [];
  const gh = createGh(async ({ args, input }) => {
    if (!args.includes('graphql')) {
      const issue = { id: 1, number: 7, node_id: 'NODE_7', title: 't' };
      return { stdout: JSON.stringify(issue), stderr: '', code: 0 };
    }
    const { query, variables } = JSON.parse(input);
    queries.push({ query, variables });
    const [, answer] = rules.find(([text]) => query.includes(text));
    if (typeof answer === 'string') {
      throw classify({ args, stderr: `${answer}\n`, stdout: '{}', code: 1 });
    }
    return { stdout: JSON.stringify({ data: answer }), stderr: '', code: 0 };
  });
  const provider = new GitHubProvider(
    { owner: 'acme', repo: 'app', ...config },
    { gh },
  );
  return { provider, queries };
}

const CREATED = { createProjectV2: { projectV2: { id: 'PVT_9', number: 9 } } };

describe('board setup through gh', () => {
  it('finds an existing project of a user', async () => {
    const { provider, queries } = boardProvider(
      [['user(', { user: { projectV2: { id: 'PVT_1' } } }]],
      { projectNumber: 1 },
    );
    assert.deepEqual(await provider.resolveOrCreateProject(), {
      projectId: 'PVT_1',
      projectNumber: 1,
      created: false,
    });
    assert.deepEqual(queries[0].variables, { owner: 'acme', number: 1 });
  });

  it('finds an existing project of an organization after the user miss', async () => {
    const { provider, queries } = boardProvider(
      [
        ['user(', NO_USER],
        ['organization(', { organization: { projectV2: { id: 'PVT_2' } } }],
      ],
      { projectNumber: 2 },
    );
    const project = await provider.resolveOrCreateProject();
    assert.equal(project.projectId, 'PVT_2');
    assert.equal(queries.length, 2);
  });

  const OWNERS = {
    user: [['user(', { user: { id: 'U_1' } }]],
    organization: [
      ['user(', NO_USER],
      ['organization(', { organization: { id: 'U_1' } }],
    ],
  };
  for (const [kind, owner] of Object.entries(OWNERS)) {
    it(`creates a project owned by a ${kind}, in one request`, async () => {
      const { provider, queries } = boardProvider([
        ['createProjectV2', CREATED],
        ...owner,
      ]);
      assert.deepEqual(
        await provider.resolveOrCreateProject({ name: 'Board' }),
        { projectId: 'PVT_9', projectNumber: 9, created: true },
      );
      assert.equal(provider.projectNumber, 9);
      const creations = queries.filter(({ query }) =>
        query.includes('createProjectV2'),
      );
      assert.deepEqual(
        creations.map(({ variables }) => variables),
        [{ ownerId: 'U_1', title: 'Board' }],
      );
    });
  }

  it('does not repeat a creation whose answer was lost', async () => {
    const { provider, queries } = boardProvider([
      ['createProjectV2', 'gh: HTTP 502'],
      ['user(', { user: { id: 'U_1' } }],
    ]);
    await assert.rejects(provider.resolveOrCreateProject());
    assert.equal(queries.length, 2);
  });

  it('reports a missing project scope softly', async () => {
    const fresh = boardProvider([['', NO_SCOPE]]);
    assert.deepEqual(await fresh.provider.resolveOrCreateProject(), {
      scopesMissing: true,
    });
    const existing = boardProvider([['', NO_SCOPE]], { projectNumber: 1 });
    assert.deepEqual(await existing.provider.ensureStatusField(['Todo']), {
      status: 'scopes-missing',
      added: [],
    });
    assert.equal(fresh.queries.length + existing.queries.length, 2);
  });

  it('asks once per owner scope for an owner that is neither', async () => {
    const { provider, queries } = boardProvider([
      ['user(', NO_USER],
      ['organization(', NO_ORG],
    ]);
    await assert.rejects(provider.resolveOrCreateProject(), {
      name: 'GhNotFoundError',
      stderr: `${NO_ORG}\n`,
    });
    assert.equal(queries.length, 2);
  });

  // The miss names what was asked for: `network` and `503` read as transient.
  it('does not retry a miss whose name looks like an outage', async () => {
    const owner = boardProvider([
      ['', "gh: Could not resolve to a User with the login of 'acme-network'."],
    ]);
    await assert.rejects(owner.provider.resolveOrCreateProject());
    assert.equal(owner.queries.length, 2);
    const project = boardProvider(
      [['', 'gh: Could not resolve to a ProjectV2 with the number 503.']],
      { projectNumber: 503 },
    );
    await assert.rejects(
      project.provider.resolveOrCreateProject(),
      /Project #503 not found for acme/,
    );
    assert.equal(project.queries.length, 2);
  });

  it('still retries a lookup that met a real outage', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answers = ['gh: HTTP 502', { user: { projectV2: { id: 'PVT_1' } } }];
    const rule = ['user('];
    Object.defineProperty(rule, 1, { get: () => answers.shift() });
    const { provider, queries } = boardProvider([rule], { projectNumber: 1 });
    let settled = false;
    const pending = provider.resolveOrCreateProject().finally(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.runAll();
    }
    assert.equal((await pending).projectId, 'PVT_1');
    assert.equal(queries.length, 2);
  });

  it('a session that refuses GraphQL fails with the refusal, or finds no project', async () => {
    const fresh = boardProvider([['', BLOCKED]]);
    await assert.rejects(fresh.provider.resolveOrCreateProject(), {
      stderr: `${BLOCKED}\n`,
    });
    const existing = boardProvider([['', BLOCKED]], { projectNumber: 1 });
    await assert.rejects(
      existing.provider.resolveOrCreateProject(),
      /Project #1 not found for acme/,
    );
  });
});

describe('a board add through gh', () => {
  beforeEach(() => resetBoardAccessLatch());

  const FOUND = ['user(', { user: { projectV2: { id: 'PVT_1' } } }];
  const adds = async (provider, count = 1) => {
    const outcomes = [];
    for (let n = 0; n < count; n += 1) {
      const { boardAdd } = await provider.createIssue({ title: 't', body: '' });
      outcomes.push(boardAdd);
    }
    return outcomes;
  };

  it('looks the board up once, then adds each new issue', async () => {
    const { provider, queries } = boardProvider(
      [['addProjectV2ItemById', {}], FOUND],
      { projectNumber: 1 },
    );
    assert.deepEqual(await adds(provider, 2), [
      { added: true },
      { added: true },
    ]);
    assert.deepEqual(
      queries.map(({ variables }) => variables),
      [
        { owner: 'acme', number: 1 },
        { projectId: 'PVT_1', contentId: 'NODE_7' },
        { projectId: 'PVT_1', contentId: 'NODE_7' },
      ],
    );
  });

  it('does not repeat an add whose answer was lost', async (t) => {
    const warned = [];
    t.mock.method(Logger, 'warn', (m) => warned.push(String(m)));
    const { provider, queries } = boardProvider(
      [['addProjectV2ItemById', 'gh: HTTP 502'], FOUND],
      { projectNumber: 1 },
    );
    assert.deepEqual(await adds(provider), [{ added: false, reason: 'error' }]);
    assert.equal(queries.length, 2);
    assert.match(warned.join('\n'), /Issue #7 to project: gh: HTTP 502$/);
  });

  it('treats an owner that is neither user nor organization as no board', async () => {
    const { provider } = boardProvider(
      [
        ['user(', NO_USER],
        ['organization(', NO_ORG],
      ],
      { projectNumber: 1 },
    );
    assert.deepEqual(await adds(provider), [{ added: true }]);
  });

  const REFUSALS = {
    'insufficient-scope': {
      text: NO_SCOPE,
      outcome: { reason: 'insufficient-scope', scope: 'project' },
    },
    'graphql-blocked': {
      text: BLOCKED,
      outcome: { reason: 'graphql-blocked' },
    },
  };
  for (const [reason, { text, outcome }] of Object.entries(REFUSALS)) {
    it(`reports ${reason} for each issue, with one warning`, async (t) => {
      const warned = [];
      t.mock.method(Logger, 'warn', (m) => warned.push(String(m)));
      const { provider, queries } = boardProvider([['', text]], {
        projectNumber: 1,
      });
      const expected = { added: false, ...outcome };
      assert.deepEqual(await adds(provider, 3), [expected, expected, expected]);
      assert.equal(warned.length, 1, warned.join('\n'));
      assert.equal(queries.length, 3, 'the second owner scope is not asked');
    });
  }
});

describe('the gh login token stays in gh', () => {
  const KEYS = ['GITHUB_TOKEN', 'GH_TOKEN'];
  let saved;
  beforeEach(() => {
    saved = KEYS.map((key) => [key, process.env[key]]);
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const answerTo = (args, setup) => {
    if (!args.includes('graphql')) return '{"id":1,"number":7,"node_id":"N"}';
    return JSON.stringify({
      data: setup
        ? { user: { id: 'U_1' }, ...CREATED }
        : { user: { projectV2: { id: 'PVT_1' } } },
    });
  };
  const COMMANDS = {
    'a board setup': (provider) => provider.resolveOrCreateProject(),
    'a board add': (provider) => {
      provider.projectNumber = 1;
      return provider.createIssue({ title: 't', body: 'b' });
    },
  };
  for (const [name, run] of Object.entries(COMMANDS)) {
    it(`${name} never asks for the token, and no child receives one`, async () => {
      const github = makeLimitedSpawn({
        now: makeClock().now,
        answer: (args) => answerTo(args, name === 'a board setup'),
      });
      const spawned = [];
      const spawnImpl = (cmd, args, opts) => {
        spawned.push({ args, env: opts.env });
        return github.spawnImpl(cmd, args);
      };
      const gh = createGh((opts) => exec({ ...opts, spawnImpl }));
      await run(new GitHubProvider({ owner: 'acme', repo: 'app' }, { gh }));

      assert.ok(spawned.length >= 2);
      for (const { args, env } of spawned) {
        assert.equal(args[0], 'api');
        for (const key of KEYS) assert.equal(env[key], undefined);
      }
      const names = Object.keys(process.env).filter((key) =>
        /^(?:GITHUB_TOKEN|GH_TOKEN|MANDREL_GH_.*)$/.test(key),
      );
      assert.deepEqual(names, []);
      const child = spawnSync(
        process.execPath,
        ['-p', "'GITHUB_TOKEN' in process.env || 'GH_TOKEN' in process.env"],
        { encoding: 'utf8' },
      );
      assert.equal(child.stdout.trim(), 'false');
    });
  }
});
