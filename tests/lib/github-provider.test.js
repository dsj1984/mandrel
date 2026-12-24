import assert from 'node:assert/strict';
import test from 'node:test';
import { createGh } from '../../.agents/scripts/lib/gh-exec.js';
import { GitHubProvider } from '../../.agents/scripts/providers/github.js';

const originalFetch = global.fetch;
process.env.GITHUB_TOKEN = 'mock-token';

/**
 * Build a fake gh-exec facade that routes on the argv shape
 * `['api', '-X', <METHOD>, <ENDPOINT>, ...]` produced by `gh.api(...)`.
 *
 * @param {Record<string, { status: number, json: unknown }>} routes
 *   Keys of the form `"<METHOD> <endpoint substring>"`.
 */
function makeFakeGh(routes) {
  const calls = [];
  const exec = async ({ args, input }) => {
    calls.push({ args, input });
    const method = args[2] ?? 'GET';
    const endpoint = args[3] ?? '';
    let matched = null;
    for (const [key, val] of Object.entries(routes)) {
      const [m, ...rest] = key.split(' ');
      if (m === method && endpoint.includes(rest.join(' '))) {
        matched = val;
        break;
      }
    }
    const final = matched ?? { status: 200, json: {} };
    if (final.status >= 200 && final.status < 300) {
      // Search-first `getTickets` hits `/search/issues?q=...`,
      // which returns a `{ total_count, items }` envelope rather than a bare
      // array. Wrap an array-shaped route payload into that envelope so a
      // route keyed on `GET /issues` (matched here by substring) serves the
      // search path correctly; page>1 returns an empty batch to stop the loop.
      if (endpoint.startsWith('/search/issues?')) {
        const items = Array.isArray(final.json) ? final.json : [];
        const pageMatch = /\bpage=(\d+)\b/.exec(endpoint);
        const page = pageMatch ? Number(pageMatch[1]) : 1;
        return {
          stdout: JSON.stringify({
            total_count: items.length,
            items: page === 1 ? items : [],
          }),
          stderr: '',
          code: 0,
        };
      }
      return {
        stdout: JSON.stringify(final.json ?? {}),
        stderr: '',
        code: 0,
      };
    }
    const err = new Error(`gh-exec: gh exited with code ${final.status}`);
    err.code = final.status;
    err.stderr = '';
    err.stdout = '';
    throw err;
  };
  exec.calls = calls;
  const gh = createGh(exec);
  gh.__exec = exec;
  return gh;
}

test('GitHubProvider: getTicket handles simple ticket', async () => {
  const gh = makeFakeGh({
    'GET /issues/123': {
      status: 200,
      json: {
        number: 123,
        id: 456,
        node_id: 'node_123',
        title: 'Test Ticket',
        body: 'Parent: #1\n**Focus Areas**: lib',
        labels: [{ name: 'type::task' }],
        assignees: [],
        state: 'open',
      },
    },
  });
  const provider = new GitHubProvider({ owner: 'owner', repo: 'repo' }, { gh });
  const ticket = await provider.getTicket(123);
  assert.equal(ticket.id, 123);
  assert.equal(ticket.title, 'Test Ticket');
  assert.ok(ticket.labels.includes('type::task'));
});

test('GitHubProvider: getEpic returns the raw body without linked-issue parsing (Story #4324)', async () => {
  const legacyBody =
    '## Planning Artifacts\n- [ ] PRD: #2\n- [ ] Tech Spec: #3\n';
  const gh = makeFakeGh({
    'GET /issues/1': {
      status: 200,
      json: {
        number: 1,
        id: 111,
        node_id: 'node_1',
        title: 'Epic Title',
        body: legacyBody,
        labels: [{ name: 'type::story' }],
      },
    },
  });
  const provider = new GitHubProvider({ owner: 'owner', repo: 'repo' }, { gh });
  const epic = await provider.getEpic(1);
  assert.equal(epic.id, 1);
  assert.equal(epic.body, legacyBody);
  assert.ok(!('linkedIssues' in epic));
});

test('GitHubProvider: postComment accepts a bare string body', async () => {
  const gh = makeFakeGh({
    'POST /issues/1/comments': {
      status: 201,
      json: { id: 'comment-1' },
    },
  });
  const provider = new GitHubProvider({ owner: 'owner', repo: 'repo' }, { gh });
  const result = await provider.postComment(1, 'Hello');
  assert.equal(result.commentId, 'comment-1');
});

test('GitHubProvider._updateLabels: add-only fast path uses labels endpoint', async () => {
  const gh = makeFakeGh({
    'POST /issues/42/labels': { status: 200, json: {} },
  });
  const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
  const result = await provider._updateLabels(
    42,
    { add: ['agent::executing'] },
    /* hasOtherPatchFields */ false,
  );

  assert.equal(result.skipPatch, true);
  assert.equal(gh.__exec.calls.length, 1);
  assert.ok(gh.__exec.calls[0].args[3].endsWith('/issues/42/labels'));
  assert.equal(gh.__exec.calls[0].args[2], 'POST');
});

test('GitHubProvider._updateLabels: removal path merges current labels', async () => {
  const gh = makeFakeGh({
    'GET /issues/42': {
      status: 200,
      json: {
        number: 42,
        id: 42,
        node_id: 'n',
        title: 't',
        body: '',
        labels: [{ name: 'agent::executing' }, { name: 'type::task' }],
        assignees: [],
        state: 'open',
      },
    },
  });
  const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
  const result = await provider._updateLabels(
    42,
    { add: ['agent::done'], remove: ['agent::executing'] },
    /* hasOtherPatchFields */ false,
  );

  assert.equal(result.skipPatch, false);
  assert.ok(result.mergedLabels.includes('agent::done'));
  assert.ok(result.mergedLabels.includes('type::task'));
  assert.ok(!result.mergedLabels.includes('agent::executing'));
});

test('GitHubProvider._updateLabels: combined patch path skips fast endpoint', async () => {
  const gh = makeFakeGh({
    'GET /issues/42': {
      status: 200,
      json: {
        number: 42,
        id: 42,
        node_id: 'n',
        title: 't',
        body: '',
        labels: [],
        assignees: [],
        state: 'open',
      },
    },
  });
  const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
  const result = await provider._updateLabels(
    42,
    { add: ['x'] },
    /* hasOtherPatchFields */ true,
  );

  assert.equal(result.skipPatch, false);
  assert.ok(result.mergedLabels.includes('x'));
  assert.ok(
    !gh.__exec.calls.some((c) =>
      (c.args[3] ?? '').endsWith('/issues/42/labels'),
    ),
  );
});

test('GitHubProvider: getTicket memoizes within an instance', async () => {
  let execCount = 0;
  const gh = makeFakeGh({
    'GET /issues/77': {
      status: 200,
      json: {
        number: 77,
        id: 770,
        node_id: 'node_77',
        title: 'Memo Ticket',
        body: '',
        labels: [{ name: 'type::task' }],
        assignees: [],
        state: 'open',
      },
    },
  });
  const origExec = gh.__exec;
  gh.api = async (opts) => {
    execCount += 1;
    return origExec({
      args: [
        'api',
        '-X',
        opts.method,
        opts.endpoint,
        ...(opts.body ? ['--input', '-'] : []),
      ],
      input: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  };

  const provider = new GitHubProvider({ owner: 'owner', repo: 'repo' }, { gh });
  await provider.getTicket(77);
  await provider.getTicket(77);
  await provider.getTicket(77);
  assert.equal(execCount, 1, 'only one REST round-trip for repeated reads');
});

test('GitHubProvider: getNativeSubIssues paginates the GraphQL subIssues query', async () => {
  // Build a custom exec that tells the GraphQL pages apart from REST reads.
  const calls = [];
  const exec = async ({ args, input }) => {
    calls.push({ args, input });
    const method = args[2] ?? 'GET';
    const endpoint = args[3] ?? '';

    if (method === 'POST' && endpoint === 'graphql') {
      const body = input ? JSON.parse(input) : {};
      const cursor = body.variables?.cursor;
      if (!cursor) {
        return {
          stdout: JSON.stringify({
            data: {
              node: {
                subIssues: {
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                  nodes: [
                    {
                      number: 10,
                      databaseId: 1010,
                      id: 'node-10',
                      title: 'Child 10',
                      body: '',
                      state: 'OPEN',
                      labels: { nodes: [{ name: 'type::task' }] },
                      assignees: { nodes: [] },
                    },
                  ],
                },
              },
            },
          }),
          stderr: '',
          code: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          data: {
            node: {
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    number: 11,
                    databaseId: 1011,
                    id: 'node-11',
                    title: 'Child 11',
                    body: '',
                    state: 'CLOSED',
                    labels: { nodes: [{ name: 'type::task' }] },
                    assignees: { nodes: [{ login: 'alice' }] },
                  },
                ],
              },
            },
          },
        }),
        stderr: '',
        code: 0,
      };
    }
    return { stdout: '{}', stderr: '', code: 0 };
  };
  const gh = createGh(exec);
  gh.__exec = exec;

  const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
  const ids = await provider.getNativeSubIssues('epic-node', 1);
  assert.deepEqual(ids, [10, 11]);

  // The listing primes the cache, so reading a child costs no request.
  const child11 = await provider.getTicket(11);
  assert.equal(child11.state, 'closed');
  assert.deepEqual(child11.assignees, ['alice']);
  assert.ok(child11.labelSet instanceof Set);
  assert.ok(child11.labelSet.has('type::task'));

  const restChildCalls = calls.filter(
    (c) => /\/issues\/1[01]$/.test(c.args[3] ?? '') && c.args[3] !== 'graphql',
  );
  assert.equal(
    restChildCalls.length,
    0,
    'Per-child REST fan-out should be eliminated',
  );

  const gqlCalls = calls.filter(
    (c) => (c.args[3] ?? '') === 'graphql' && c.args[2] === 'POST',
  );
  assert.equal(gqlCalls.length, 2);
});

test('GitHubProvider: getTicket returns labelSet in sync with labels', async () => {
  const gh = makeFakeGh({
    'GET /issues/42': {
      status: 200,
      json: {
        number: 42,
        id: 4200,
        node_id: 'n-42',
        title: 'T',
        body: '',
        labels: [{ name: 'type::task' }, { name: 'agent::done' }],
        assignees: [],
        state: 'closed',
      },
    },
  });

  const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
  const t = await provider.getTicket(42);
  assert.ok(t.labelSet instanceof Set);
  assert.equal(t.labelSet.size, t.labels.length);
  for (const l of t.labels) assert.ok(t.labelSet.has(l));
});

test('GitHubProvider: cleanup', () => {
  global.fetch = originalFetch;
});
