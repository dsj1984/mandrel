/**
 * Unit tests for `.agents/scripts/providers/github/tickets.js`.
 *
 * Covers ticket CRUD (create / get / update) plus what each write and each
 * overlapping read does to the ticket cache. Uses a fake gh-exec facade so no subprocess fires; the test
 * routes on the `[method, endpoint]` shape produced by `gh.api(...)`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');

const ticketsMod = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'providers', 'github', 'tickets.js'),
  ).href
);
const cacheMod = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'providers', 'github', 'cache.js'),
  ).href
);
const ghExecMod = await import(
  pathToFileURL(path.join(ROOT, '.agents', 'scripts', 'lib', 'gh-exec.js')).href
);

const { acquireLease } = await import(
  pathToFileURL(
    path.join(ROOT, '.agents/scripts/lib/orchestration/ticket-lease.js'),
  ).href
);

const { transitionTicketState } = await import(
  pathToFileURL(
    path.join(
      ROOT,
      '.agents/scripts/lib/orchestration/ticketing/transition.js',
    ),
  ).href
);
const { confirmStoryMerged } = await import(
  pathToFileURL(
    path.join(ROOT, '.agents/scripts/lib/single-story/confirm-merge.js'),
  ).href
);

const { TicketGateway } = ticketsMod;
const { createInlineTicketCache } = cacheMod;
const { createGh, GhExecError, GhRateLimitError } = ghExecMod;

/**
 * Build a fake gh-exec facade that routes on the argv shape
 * `['api', '-X', <METHOD>, <ENDPOINT>, ...]` produced by `gh.api(...)`.
 */
function makeFakeGh(routes) {
  const calls = [];
  const exec = async ({ args, input }) => {
    calls.push({ args, input });
    const method = args[2] ?? 'GET';
    const endpoint = args[3] ?? '';
    for (const [key, val] of Object.entries(routes)) {
      const [m, ...rest] = key.split(' ');
      if (m === method && endpoint.includes(rest.join(' '))) {
        if (val.status >= 200 && val.status < 300) {
          return {
            stdout: JSON.stringify(val.json ?? {}),
            stderr: '',
            code: 0,
          };
        }
        const err = new Error(`gh-exec: gh exited with code ${val.status}`);
        err.code = val.status;
        throw err;
      }
    }
    return { stdout: '{}', stderr: '', code: 0 };
  };
  exec.calls = calls;
  const gh = createGh(exec);
  gh.__exec = exec;
  return gh;
}

/**
 * Fake gh facade that rejects the first `failures` calls with `error()` and
 * succeeds afterwards, so the write path's retry can be driven without a
 * subprocess. `gh-exec` classifies a real secondary rate limit into
 * `GhRateLimitError`, so throwing that class exercises the production shape
 * rather than a message that merely looks like one.
 */
function makeFlakyGh({ failures, error }) {
  let remaining = failures;
  const calls = [];
  const exec = async ({ args, input }) => {
    calls.push({ args, input });
    if (remaining > 0) {
      remaining -= 1;
      throw error();
    }
    return { stdout: '{}', stderr: '', code: 0 };
  };
  exec.calls = calls;
  const gh = createGh(exec);
  gh.__exec = exec;
  return gh;
}

describe('providers/github/tickets.js — TicketGateway', () => {
  it('getTicket: round-trips the issue, primes the cache, and returns from cache on the second call', async () => {
    const gh = makeFakeGh({
      'GET /issues/42': {
        status: 200,
        json: {
          number: 42,
          id: 9999,
          node_id: 'node_42',
          title: 'T42',
          body: 'Epic: #1',
          labels: [{ name: 'type::task' }],
          assignees: [],
          state: 'open',
        },
      },
    });
    const gateway = new TicketGateway({ gh, owner: 'o', repo: 'r' });
    const first = await gateway.getTicket(42);
    assert.equal(first.id, 42);
    assert.equal(first.title, 'T42');
    const second = await gateway.getTicket(42);
    assert.equal(second.id, 42);
    assert.equal(gh.__exec.calls.length, 1);
  });

  it('getTicket: opts.fresh bypasses the cache', async () => {
    const gh = makeFakeGh({
      'GET /issues/7': {
        status: 200,
        json: {
          number: 7,
          id: 70,
          node_id: 'node_7',
          title: 'T7',
          body: '',
          labels: [],
          assignees: [],
          state: 'open',
        },
      },
    });
    const gateway = new TicketGateway({ gh, owner: 'o', repo: 'r' });
    await gateway.getTicket(7);
    await gateway.getTicket(7, { fresh: true });
    assert.equal(gh.__exec.calls.length, 2);
  });

  it('getTicketEvents: reads every page of the issue events, afresh each time', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      event: 'labeled',
      label: { name: 'agent::blocked' },
    }));
    const gh = makeFakeGh({
      'GET /issues/7/events?page=1&': { status: 200, json: page },
      'GET /issues/7/events?page=2&': { status: 200, json: [{ id: 101 }] },
    });
    const gw = new TicketGateway({ gh, owner: 'o', repo: 'r' });
    const events = await gw.getTicketEvents(7);
    assert.deepEqual([events.length, events.at(-1).id], [101, 101]);
    await gw.getTicketEvents(7);
    assert.equal(gh.__exec.calls.length, 4);
  });

  it('createIssue: POSTs a bare body (no parent footer), surfaces nodeId, and adds the issue to the board when a project number resolves (Story #3822)', async () => {
    const projectCalls = [];
    const gh = makeFakeGh({
      'POST /repos/o/r/issues': {
        status: 201,
        json: {
          number: 400,
          id: 4000,
          node_id: 'node_400',
          html_url: 'https://example/400',
        },
      },
    });
    const gateway = new TicketGateway({
      gh,
      owner: 'o',
      repo: 'r',
      hooks: {
        addItemToProject: async (nodeId) => {
          projectCalls.push(nodeId);
        },
        getProjectNumber: () => 1,
      },
    });
    const out = await gateway.createIssue({
      title: 'bare issue',
      body: '# Bare issue body',
      labels: ['type::story'],
    });
    assert.equal(out.id, 400);
    assert.equal(out.number, 400);
    assert.equal(out.nodeId, 'node_400');
    assert.equal(out.url, 'https://example/400');
    assert.deepEqual(out.boardAdd, { added: true });
    assert.deepEqual(projectCalls, ['node_400']);
    // The POSTed body must be the caller's body verbatim — no
    // `parent: #N` footer composition on the bare-issue path.
    const post = gh.__exec.calls.find((c) => c.args[2] === 'POST');
    const posted = JSON.parse(post.input);
    assert.equal(posted.body, '# Bare issue body');
    assert.equal(posted.title, 'bare issue');
    assert.deepEqual(posted.labels, ['type::story']);
  });

  it('createIssue: skips the board add cleanly when no project number is configured (Story #3822)', async () => {
    const projectCalls = [];
    const gh = makeFakeGh({
      'POST /repos/o/r/issues': {
        status: 201,
        json: {
          number: 401,
          id: 4010,
          node_id: 'node_401',
          html_url: 'https://example/401',
        },
      },
    });
    const gateway = new TicketGateway({
      gh,
      owner: 'o',
      repo: 'r',
      hooks: {
        addItemToProject: async (nodeId) => {
          projectCalls.push(nodeId);
        },
        getProjectNumber: () => null,
      },
    });
    const out = await gateway.createIssue({
      title: 'no board',
      body: 'b',
      labels: [],
    });
    assert.equal(out.id, 401);
    assert.deepEqual(out.boardAdd, {
      added: false,
      reason: 'no-project-number',
    });
    assert.deepEqual(projectCalls, []);
  });

  it('createIssue: a failing board add is non-fatal and surfaces reason "error" (Story #3822)', async () => {
    const gh = makeFakeGh({
      'POST /repos/o/r/issues': {
        status: 201,
        json: {
          number: 402,
          id: 4020,
          node_id: 'node_402',
          html_url: 'https://example/402',
        },
      },
    });
    const gateway = new TicketGateway({
      gh,
      owner: 'o',
      repo: 'r',
      hooks: {
        addItemToProject: async () => {
          throw new Error('board down');
        },
        getProjectNumber: () => 1,
      },
    });
    const out = await gateway.createIssue({ title: 't', body: 'b' });
    assert.equal(out.id, 402);
    assert.deepEqual(out.boardAdd, { added: false, reason: 'error' });
  });

  it('updateTicket: additive label-only PATCH skips body PATCH and invalidates cache', async () => {
    const cache = createInlineTicketCache();
    cache.set(50, {
      id: 50,
      title: 'T50',
      labels: ['type::task'],
      body: '',
    });
    const gh = makeFakeGh({
      'POST /repos/o/r/issues/50/labels': { status: 200, json: {} },
    });
    const gateway = new TicketGateway({
      gh,
      owner: 'o',
      repo: 'r',
      cache,
    });
    await gateway.updateTicket(50, { labels: { add: ['agent::executing'] } });
    assert.equal(cache.has(50), false);
    assert.equal(gh.__exec.calls.length, 1);
  });

  it('updateTicket: with body merges labels via PATCH', async () => {
    const cache = createInlineTicketCache();
    cache.set(60, {
      id: 60,
      title: 'T60',
      labels: ['existing', 'old'],
      body: '',
    });
    const gh = makeFakeGh({
      'PATCH /repos/o/r/issues/60': { status: 200, json: {} },
    });
    const gateway = new TicketGateway({
      gh,
      owner: 'o',
      repo: 'r',
      cache,
    });
    await gateway.updateTicket(60, {
      body: 'new body',
      labels: { add: ['fresh'], remove: ['old'] },
    });
    const patchCall = gh.__exec.calls[0];
    const body = JSON.parse(patchCall.input);
    assert.equal(body.body, 'new body');
    assert.ok(body.labels.includes('fresh'));
    assert.ok(body.labels.includes('existing'));
    assert.ok(!body.labels.includes('old'));
  });

  it('updateTicket: the additive label POST retries a transient rate limit rather than surfacing it on the first attempt (Story #4961)', async () => {
    const cache = createInlineTicketCache();
    cache.set(70, { id: 70, title: 'T70', labels: [], body: '' });
    const gh = makeFlakyGh({
      failures: 1,
      error: () =>
        new GhRateLimitError('gh-exec: gh hit a secondary rate limit', {
          limit: { kind: 'secondary' },
        }),
    });
    const gateway = new TicketGateway({ gh, owner: 'o', repo: 'r', cache });

    await gateway.updateTicket(70, { labels: { add: ['agent::ready'] } });

    assert.equal(
      gh.__exec.calls.length,
      2,
      'the rate-limited POST is retried, not surfaced to the caller',
    );
    for (const call of gh.__exec.calls) {
      assert.equal(call.args[2], 'POST');
      assert.match(call.args[3], /\/issues\/70\/labels$/);
    }
    assert.equal(cache.has(70), false, 'the retried write still invalidates');
  });

  it('updateTicket: the issue PATCH retries a transient rate limit rather than surfacing it on the first attempt (Story #4961)', async () => {
    const cache = createInlineTicketCache();
    cache.set(80, { id: 80, title: 'T80', labels: [], body: '' });
    const gh = makeFlakyGh({
      failures: 1,
      error: () =>
        new GhRateLimitError('gh-exec: gh hit a secondary rate limit', {
          limit: { kind: 'secondary' },
        }),
    });
    const gateway = new TicketGateway({ gh, owner: 'o', repo: 'r', cache });

    await gateway.updateTicket(80, { body: 'new body' });

    assert.equal(
      gh.__exec.calls.length,
      2,
      'the rate-limited PATCH is retried, not surfaced to the caller',
    );
    for (const call of gh.__exec.calls) {
      assert.equal(call.args[2], 'PATCH');
      assert.equal(JSON.parse(call.input).body, 'new body');
    }
    assert.equal(cache.has(80), false);
  });

  it('updateTicket: a non-transient write failure still throws on the first attempt — the wrapper never converts it into a silent success (Story #4961)', async () => {
    // What `markStoriesReady`'s collect-every-failure contract depends on:
    // a real failure still reaches the caller, so the closing error can name
    // the complete set of ids that need the label by hand.
    const gh = makeFlakyGh({
      failures: Number.POSITIVE_INFINITY,
      error: () =>
        new GhExecError('gh-exec: gh exited with code 422: Validation Failed'),
    });
    const gateway = new TicketGateway({ gh, owner: 'o', repo: 'r' });

    await assert.rejects(
      () => gateway.updateTicket(90, { body: 'x' }),
      /Validation Failed/,
    );
    assert.equal(
      gh.__exec.calls.length,
      1,
      'a permanent error bubbles on the first attempt — no backoff burned',
    );
  });
});

// Storyless mapper
// guard. In 2-tier mode a Story can legitimately have zero Task children,
// which surfaces at the provider boundary as an empty/missing sub-issue
// node in the GraphQL response. The mapper must return `null` instead of
// throwing on a missing child.
describe('providers/github mappers — Storyless tolerance (Story #3097)', () => {
  it('subIssueNodeToTicket returns null for a missing sub-issue node', async () => {
    const mappersMod = await import(
      pathToFileURL(
        path.join(
          ROOT,
          '.agents',
          'scripts',
          'providers',
          'github',
          'mappers.js',
        ),
      ).href
    );
    const { subIssueNodeToTicket } = mappersMod;
    assert.equal(subIssueNodeToTicket(null), null);
    assert.equal(subIssueNodeToTicket(undefined), null);
  });
});

describe('providers/github.js — surface stays byte-identical', () => {
  it('GitHubProvider delegates ticket CRUD to TicketGateway without changing public shape', async () => {
    const providerMod = await import(
      pathToFileURL(
        path.join(ROOT, '.agents', 'scripts', 'providers', 'github.js'),
      ).href
    );
    const { GitHubProvider } = providerMod;
    const gh = makeFakeGh({
      'GET /issues/77': {
        status: 200,
        json: {
          number: 77,
          id: 770,
          node_id: 'node_77',
          title: 'T77',
          body: '',
          labels: [],
          assignees: [],
          state: 'open',
        },
      },
    });
    process.env.GITHUB_TOKEN = 'mock-token';
    const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
    const ticket = await provider.getTicket(77);
    assert.equal(ticket.id, 77);
    // The tickets gateway owns the cache every sibling gateway shares.
    assert.equal(provider.tickets.cache.peek(77), ticket);
  });
});

/** The whole issue as GitHub's REST API answers with it. */
function wholeIssue(number, extra = {}) {
  return {
    number,
    id: number * 10,
    node_id: `node_${number}`,
    title: `T${number}`,
    body: '',
    labels: [{ name: 'agent::ready' }],
    assignees: [],
    state: 'open',
    ...extra,
  };
}

/** A gateway over `respond(request)`, recording each request it sends. */
function gatewayOver(respond) {
  const sent = [];
  const gh = {
    api: async (request) => {
      sent.push(`${request.method} ${request.endpoint}`);
      return respond(request);
    },
  };
  return { gateway: new TicketGateway({ gh, owner: 'o', repo: 'r' }), sent };
}

const answer = (json) => ({ stdout: JSON.stringify(json) });

describe('TicketGateway — a write keeps the answer GitHub gave (Story #6465)', () => {
  for (const [name, mutations] of [
    [
      'an update',
      {
        labels: { add: ['agent::done'], remove: ['agent::ready'] },
        state: 'closed',
      },
    ],
    ['a claim', { addAssignees: ['dsj1984'] }],
  ]) {
    it(`${name}: the next read sends nothing and returns that answer`, async () => {
      const after = wholeIssue(5, {
        labels: [{ name: 'agent::done' }, { name: 'added-by-a-human' }],
        assignees: [{ login: 'dsj1984' }],
        state: 'closed',
      });
      const { gateway, sent } = gatewayOver(({ method }) =>
        answer(method === 'GET' ? wholeIssue(5) : after),
      );
      await gateway.getTicket(5);
      await gateway.updateTicket(5, mutations);
      const requests = sent.length;

      const ticket = await gateway.getTicket(5);
      assert.equal(sent.length, requests);
      assert.deepEqual(ticket.labels, ['agent::done', 'added-by-a-human']);
      assert.deepEqual(ticket.assignees, ['dsj1984']);
      assert.equal(ticket.state, 'closed');
    });
  }

  it('a labels-only add answers with labels, so the entry is dropped', async () => {
    const { gateway, sent } = gatewayOver(({ method }) =>
      answer(method === 'POST' ? [{ name: 'agent::ready' }] : wholeIssue(5)),
    );
    await gateway.getTicket(5);
    await gateway.updateTicket(5, { labels: { add: ['x'] } });
    await gateway.getTicket(5);
    assert.equal(sent.filter((r) => r.startsWith('GET')).length, 2);
  });

  for (const [name, stdout] of [
    ['empty', ''],
    ['not JSON', '<html>'],
    ['another issue', JSON.stringify(wholeIssue(6))],
    ['partial', JSON.stringify({ number: 5, state: 'open' })],
  ]) {
    it(`an answer that is ${name} drops the entry`, async () => {
      const { gateway, sent } = gatewayOver(({ method }) =>
        method === 'PATCH' ? { stdout } : answer(wholeIssue(5)),
      );
      await gateway.getTicket(5);
      await gateway.updateTicket(5, { body: 'new' });
      await gateway.getTicket(5);
      assert.equal(sent.filter((r) => r.startsWith('GET')).length, 2);
    });
  }

  it('posting a comment leaves the cached ticket in place', async () => {
    const { GitHubProvider } = await import(
      pathToFileURL(path.join(ROOT, '.agents/scripts/providers/github.js')).href
    );
    const sent = [];
    const gh = {
      api: async ({ method }) => {
        sent.push(method);
        return answer(method === 'POST' ? { id: 1 } : wholeIssue(5));
      },
    };
    const provider = new GitHubProvider({ owner: 'o', repo: 'r' }, { gh });
    const before = await provider.getTicket(5);
    await provider.postComment(5, { body: 'hi', type: 'progress' });
    assert.equal(await provider.getTicket(5), before);
    assert.deepEqual(sent, ['GET', 'POST']);
  });
});

describe('TicketGateway — overlapping reads (Story #6465)', () => {
  /** GETs wait on `reads[i]`; a PATCH answers at once. */
  function heldReads(patched) {
    const reads = [];
    const made = gatewayOver(({ method }) => {
      if (method !== 'GET') return answer(patched);
      const read = Promise.withResolvers();
      reads.push(read);
      return read.promise;
    });
    return { ...made, reads };
  }

  const titled = (title) => answer(wholeIssue(5, { title }));

  it('two reads started together send one request', async () => {
    const { gateway, reads, sent } = heldReads();
    const both = Promise.all([gateway.getTicket(5), gateway.getTicket(5)]);
    await new Promise((r) => setImmediate(r));
    reads[0].resolve(titled('shared'));
    const [a, b] = await both;
    assert.equal(a, b);
    assert.equal(sent.length, 1);
  });

  it('a failed read is tried again by the next caller', async () => {
    let fail = true;
    const { gateway, sent } = gatewayOver(() => {
      if (!fail) return answer(wholeIssue(5));
      fail = false;
      const err = new Error('gh: Not Found (HTTP 404)');
      err.status = 404;
      throw err;
    });
    const together = [gateway.getTicket(5), gateway.getTicket(5)];
    for (const { status } of await Promise.allSettled(together)) {
      assert.equal(status, 'rejected');
    }
    assert.equal((await gateway.getTicket(5)).id, 5);
    assert.equal(sent.length, 2);
  });

  it('a fresh read sends its own request, and the older answer never replaces its', async () => {
    const { gateway, reads, sent } = heldReads();
    const plain = gateway.getTicket(5);
    const fresh = gateway.getTicket(5, { fresh: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    reads[1].resolve(titled('fresh'));
    await fresh;
    reads[0].resolve(titled('older'));
    await plain;
    assert.equal((await gateway.getTicket(5)).title, 'fresh');
    assert.equal(sent.length, 2);
  });

  it('a read that started before a write never replaces the newer answer', async () => {
    const { gateway, reads, sent } = heldReads(
      wholeIssue(5, { title: 'written' }),
    );
    const early = gateway.getTicket(5);
    await gateway.updateTicket(5, { title: 'written' });
    reads[0].resolve(titled('older'));
    await early;
    assert.equal((await gateway.getTicket(5)).title, 'written');
    assert.equal(sent.length, 2);
  });

  it('nor does it after a write whose answer is no issue', async () => {
    const { gateway, reads, sent } = heldReads([{ name: 'x' }]);
    const early = gateway.getTicket(5);
    await gateway.updateTicket(5, { labels: { add: ['x'] } });
    reads[0].resolve(titled('older'));
    await early;
    const next = gateway.getTicket(5);
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 3, 'the next read asks GitHub again');
    reads[1].resolve(titled('newer'));
    assert.equal((await next).title, 'newer');
  });
});

describe('TicketGateway — the lease claim (Story #6465)', () => {
  it('checks the owner with a fresh read, not the claim answer, and backs out', async () => {
    const patches = [];
    const claimed = wholeIssue(5, { assignees: [{ login: 'me' }] });
    let gets = 0;
    const { gateway } = gatewayOver(({ method, body }) => {
      if (method === 'POST') return answer(claimed);
      if (method === 'PATCH') {
        patches.push(body);
        return answer(wholeIssue(5, { assignees: [{ login: 'winner' }] }));
      }
      gets += 1;
      return answer(
        gets === 1
          ? wholeIssue(5)
          : wholeIssue(5, {
              assignees: [{ login: 'me' }, { login: 'winner' }],
            }),
      );
    });
    const lease = await acquireLease({
      provider: gateway,
      ticketId: 5,
      operator: 'me',
    });
    assert.equal(gets, 2);
    assert.equal(lease.acquired, false);
    assert.equal(lease.reason, 'lost-race');
    assert.equal(lease.owner, 'winner');
    assert.deepEqual(patches, [{ assignees: ['winner'] }]);
  });
});

describe('TicketGateway — a label write after a long wait (Story #6465)', () => {
  const flips = {
    'a block': (provider) =>
      transitionTicketState(provider, 5, 'agent::blocked', {
        config: { project: { paths: { tempRoot: makeTempDir('wait-') } } },
      }),
    'the done flip': (provider) =>
      confirmStoryMerged({
        provider,
        storyId: 5,
        prNumber: 9,
        prState: { state: 'MERGED', mergedAt: '2026-12-24T00:00:00Z' },
        injectedNotify: async () => {},
      }),
  };
  for (const [name, flip] of Object.entries(flips)) {
    it(`${name} keeps a label added while the merge was awaited`, async () => {
      let now = 0;
      let labels = [{ name: 'agent::closing' }];
      const written = [];
      const gh = {
        api: async ({ method, body }) => {
          if (method === 'PATCH') written.push(body.labels);
          return answer(wholeIssue(5, { labels }));
        },
      };
      const gateway = new TicketGateway({
        gh,
        owner: 'o',
        repo: 'r',
        cache: createInlineTicketCache({ now: () => now }),
      });
      await gateway.getTicket(5);
      labels = [...labels, { name: 'risk::high' }];
      now += 10 * 60_000;
      await flip(gateway);
      assert.equal(written.length, 1);
      assert.ok(written[0].includes('risk::high'));
    });
  }
});
