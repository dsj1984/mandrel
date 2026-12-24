import assert from 'node:assert/strict';
import test from 'node:test';
import { ITicketingProvider } from '../../.agents/scripts/lib/ITicketingProvider.js';
import {
  isValidStructuredCommentType,
  STRUCTURED_COMMENT_TYPES,
  structuredCommentMarker,
} from '../../.agents/scripts/lib/orchestration/ticketing/reads.js';
import {
  assertValidStructuredCommentType,
  postStructuredComment,
  transitionTicketState,
  upsertStructuredComment,
} from '../../.agents/scripts/lib/orchestration/ticketing.js';

class MockProvider extends ITicketingProvider {
  constructor() {
    super();
    this.updates = [];
    this.comments = [];
    this.tickets = {
      1: {
        id: 1,
        labels: ['agent::ready'],
        body: 'Epic body\n- [ ] #2',
        state: 'open',
      },
      2: {
        id: 2,
        labels: ['agent::executing'],
        body: 'Feature body\n- [ ] #3',
        state: 'open',
      },
      3: { id: 3, labels: ['agent::done'], body: 'Story body', state: 'open' },
    };
  }

  async getTicket(id) {
    return this.tickets[id];
  }

  async updateTicket(id, mutations) {
    this.updates.push({ id, mutations });

    if (mutations.labels) {
      const rm = mutations.labels.remove || [];
      const add = mutations.labels.add || [];
      let current = this.tickets[id].labels.filter((l) => !rm.includes(l));
      current = [...new Set([...current, ...add])];
      this.tickets[id].labels = current;
    }

    if (mutations.body !== undefined) {
      this.tickets[id].body = mutations.body;
    }
  }

  async postComment(id, payload) {
    this.comments.push({ id, payload });
  }
}

test('ticketing.js', async (t) => {
  let mock;

  t.beforeEach(() => {
    mock = new MockProvider();
  });

  await t.test('transitionTicketState logic', async () => {
    await transitionTicketState(mock, 2, 'agent::ready');
    assert.deepEqual(mock.updates[0].mutations.labels.add, ['agent::ready']);
    // Order tracks STATE_LABELS enum order (READY excluded as the target).
    assert.deepEqual(mock.updates[0].mutations.labels.remove, [
      'agent::executing',
      'agent::closing',
      'agent::done',
      'agent::blocked',
    ]);
    assert.strictEqual(mock.updates[0].mutations.state, 'open');
    assert.strictEqual(mock.updates[0].mutations.state_reason, null);
    assert.ok(mock.tickets[2].labels.includes('agent::ready'));
    assert.ok(!mock.tickets[2].labels.includes('agent::executing'));
  });

  await t.test(
    'transitionTicketState closes issue when transitioning to agent::done',
    async () => {
      await transitionTicketState(mock, 2, 'agent::done');
      const mutation = mock.updates[0].mutations;
      assert.deepEqual(mutation.labels.add, ['agent::done']);
      assert.strictEqual(
        mutation.state,
        'closed',
        'Issue should be closed on agent::done',
      );
      assert.strictEqual(
        mutation.state_reason,
        'completed',
        'state_reason should be "completed"',
      );
    },
  );

  await t.test(
    'transitionTicketState notifies of no transition but a block',
    async () => {
      const calls = [];
      const notify = async (...args) => calls.push(args);
      for (const state of ['agent::ready', 'agent::executing', 'agent::done']) {
        mock.tickets[2] = {
          ...mock.tickets[2],
          labels: ['agent::closing', 'type::story'],
        };
        await transitionTicketState(mock, 2, state, { notify });
      }
      assert.deepEqual(calls, []);
    },
  );

  await t.test(
    'transitionTicketState without a notify fn does not throw',
    async () => {
      await transitionTicketState(mock, 2, 'agent::ready');
      assert.ok(mock.tickets[2].labels.includes('agent::ready'));
    },
  );

  await t.test('postStructuredComment logic', async () => {
    await postStructuredComment(mock, 1, 'progress', 'Did something');
    assert.strictEqual(
      mock.comments[0].payload.body,
      `${structuredCommentMarker('progress')}\n\nDid something`,
    );
    assert.strictEqual(mock.comments[0].payload.type, 'progress');
  });

  await t.test(
    'structured-comment type validator accepts the full enum',
    () => {
      for (const type of STRUCTURED_COMMENT_TYPES) {
        assert.ok(
          isValidStructuredCommentType(type),
          `expected ${type} to be valid`,
        );
      }
    },
  );

  await t.test(
    'no post of a type nothing writes any more reaches the provider',
    async () => {
      const guard = {
        postComment: async () => assert.fail('must not post'),
        getTicketComments: async () => [],
      };
      for (const type of [
        'not-a-real-type',
        'follow-ups',
        'cross-repo-deferred',
        'retro',
        'epic-run-state',
        'phase-timings',
        'plan-lease',
        'wave-0-start',
        'claim-42',
        'lifecycle-merge',
      ]) {
        for (const post of [postStructuredComment, upsertStructuredComment]) {
          await assert.rejects(
            () => post(guard, 1, type, 'body'),
            /Invalid structured-comment type/,
            type,
          );
        }
      }
    },
  );

  await t.test(
    'upsertStructuredComment rejects unknown types before touching the provider',
    async () => {
      const calls = [];
      const guard = {
        async postComment(...args) {
          calls.push(args);
        },
        async getTicketComments() {
          return [];
        },
      };
      await assert.rejects(
        () => upsertStructuredComment(guard, 1, 'bogus', 'body'),
        /Invalid structured-comment type/,
      );
      assert.equal(calls.length, 0, 'provider must not be called on bad type');
    },
  );

  await t.test(
    'assertValidStructuredCommentType error message lists accepted types',
    () => {
      try {
        assertValidStructuredCommentType('nope');
        assert.fail('should have thrown');
      } catch (err) {
        for (const expected of STRUCTURED_COMMENT_TYPES) {
          assert.ok(
            err.message.includes(expected),
            `error message should mention ${expected}: ${err.message}`,
          );
        }
      }
    },
  );

  await t.test(
    'structuredCommentMarker accepts an optional attribute bag',
    () => {
      assert.equal(
        structuredCommentMarker('wave-run-progress'),
        '<!-- ap:structured-comment type="wave-run-progress" -->',
      );
      assert.equal(
        structuredCommentMarker('wave-run-progress', { wave: 3 }),
        '<!-- ap:structured-comment type="wave-run-progress" wave="3" -->',
      );
      // null/undefined values are dropped (so callers can pass partial objects)
      assert.equal(
        structuredCommentMarker('wave-run-progress', {
          wave: 0,
          extra: null,
        }),
        '<!-- ap:structured-comment type="wave-run-progress" wave="0" -->',
      );
    },
  );
});

test('blocked-Story alert through the default notifier', async (t) => {
  const SENTINEL = 'https://hooks.invalid/services/T0/SECRET';
  const config = {
    github: {
      owner: 'acme',
      repo: 'widgets',
      notifications: {
        commentEvents: ['state-transition'],
        webhookEvents: ['state-transition'],
      },
    },
  };
  const makeProvider = (labels) => {
    const provider = new MockProvider();
    provider.tickets[2] = {
      ...provider.tickets[2],
      labels,
      title: 'Wire the notifier',
      body: 'Story body\n\nEpic: #1',
    };
    return provider;
  };
  let posts;
  let originalFetch;
  let originalUrl;
  t.beforeEach(() => {
    posts = [];
    originalFetch = globalThis.fetch;
    originalUrl = process.env.NOTIFICATION_WEBHOOK_URL;
    process.env.NOTIFICATION_WEBHOOK_URL = SENTINEL;
    globalThis.fetch = async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return { ok: true };
    };
  });
  t.afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.NOTIFICATION_WEBHOOK_URL;
    else process.env.NOTIFICATION_WEBHOOK_URL = originalUrl;
  });

  await t.test(
    'a Story entering agent::blocked sends one high alert, webhook only',
    async () => {
      const provider = makeProvider(['agent::executing', 'type::story']);
      await transitionTicketState(provider, 2, 'agent::blocked', {
        config,
        block: {
          reason:
            'line one\nline two\u0007 token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
          phase: 'review',
          resume: 'node .agents/scripts/single-story-close.js --story 2',
          prUrl: 'https://github.com/acme/widgets/pull/9',
        },
      });
      assert.equal(posts.length, 1);
      const { body } = posts[0];
      assert.equal(body.event, 'state-transition');
      assert.equal(body.severity, 'high');
      assert.equal(body.ticketId, 2);
      assert.equal(body.phase, 'review');
      assert.ok(body.text.startsWith('[Action Required]'), body.text);
      assert.match(
        body.text,
        /Story blocked — Wire the notifier · reason: line one line two token .* · phase: review · resume: node \.agents\/scripts\/single-story-close\.js --story 2 · https:\/\/github\.com\/acme\/widgets\/issues\/2 · PR: https:\/\/github\.com\/acme\/widgets\/pull\/9$/,
      );
      assert.ok(!body.text.includes('ghp_abcdefghij'), 'token redacted');
      assert.ok(!body.text.includes('\n'));
      assert.equal(provider.comments.length, 0, 'no notifier comment');
    },
  );

  await t.test('absent block parts are omitted', async () => {
    const provider = makeProvider(['agent::executing', 'type::story']);
    await transitionTicketState(provider, 2, 'agent::blocked', {
      config: { github: { ...config.github, owner: undefined } },
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0].body.text, /: Story blocked — Wire the notifier$/);
  });

  await t.test('the reason is capped at 200 characters', async () => {
    const provider = makeProvider(['agent::executing', 'type::story']);
    await transitionTicketState(provider, 2, 'agent::blocked', {
      config,
      block: { reason: 'r'.repeat(500) },
    });
    assert.ok(posts[0].body.text.includes(`reason: ${'r'.repeat(200)} ·`));
    assert.ok(!posts[0].body.text.includes('r'.repeat(201)));
  });

  await t.test(
    'a failing or hanging dispatch never fails the transition',
    async () => {
      globalThis.fetch = async () => {
        throw new Error('boom');
      };
      const provider = makeProvider(['agent::executing', 'type::story']);
      const result = await transitionTicketState(
        provider,
        2,
        'agent::blocked',
        { config },
      );
      assert.ok(result.boardSync);
      assert.ok(provider.tickets[2].labels.includes('agent::blocked'));

      const throwing = async () => {
        throw new Error('notifier exploded');
      };
      const again = await transitionTicketState(
        makeProvider(['agent::executing', 'type::story']),
        2,
        'agent::blocked',
        { config, notify: throwing },
      );
      assert.ok(again.boardSync);
    },
  );

  await t.test('an explicit notify replaces the default notifier', async () => {
    const calls = [];
    await transitionTicketState(
      makeProvider(['agent::executing', 'type::story']),
      2,
      'agent::blocked',
      {
        config,
        notify: async (id, payload, opts) => calls.push({ id, payload, opts }),
      },
    );
    assert.equal(posts.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 2, "the Story's id, not the Epic's");
    assert.equal(calls[0].payload.severity, 'high');
    assert.equal(calls[0].opts.skipComment, true);
  });

  await t.test(
    'a non-Story ticket entering agent::blocked sends no alert',
    async () => {
      for (const type of ['type::epic', 'type::task']) {
        await transitionTicketState(
          makeProvider(['agent::executing', type]),
          2,
          'agent::blocked',
          { config },
        );
      }
      assert.equal(posts.length, 0);
    },
  );
});
