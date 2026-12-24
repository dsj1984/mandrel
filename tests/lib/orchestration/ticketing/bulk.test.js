import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseBlocks } from '../../../../.agents/scripts/lib/dependency-parser.js';
import { ITicketingProvider } from '../../../../.agents/scripts/lib/ITicketingProvider.js';
import {
  __resetParentCascadeLocks,
  __setCascadeRetryDelays,
  cascadeParentState,
  deriveParentState,
  logCascadePartialFailures,
} from '../../../../.agents/scripts/lib/orchestration/ticketing/bulk.js';
import { STATE_LABELS } from '../../../../.agents/scripts/lib/orchestration/ticketing/reads.js';
import { GitHubProvider } from '../../../../.agents/scripts/providers/github.js';
import {
  HOUR_MS,
  makeClock,
  makeLimitedSpawn,
  makeProcess,
  NOW_MS,
} from '../../../helpers/limited-gh.js';

class MockProvider extends ITicketingProvider {
  constructor() {
    super();
    this.updates = [];
    this.comments = [];
    this.tickets = {
      1: {
        id: 1,
        labels: ['agent::ready', 'type::story'],
        body: 'Story body\n- [ ] #2',
        state: 'open',
      },
      2: {
        id: 2,
        labels: ['agent::done', 'type::task'],
        body: 'Task body\nparent: #1',
        state: 'closed',
      },
    };
    this.deps = {
      1: { blocks: [], blockedBy: [2] },
      2: { blocks: [1], blockedBy: [] },
    };
    this.subTickets = {
      1: [this.tickets[2]],
      2: [],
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
    if (mutations.state !== undefined) {
      this.tickets[id].state = mutations.state;
    }
  }

  async postComment(id, payload) {
    this.comments.push({ id, payload });
  }

  async getTicketDependencies(id) {
    return this.deps[id];
  }

  async getSubTickets(id) {
    return this.subTickets[id].map((t) => this.tickets[t.id]);
  }
}

describe('ticketing/bulk — cascadeParentState DONE delegation happy path', () => {
  let mock;

  beforeEach(() => {
    mock = new MockProvider();
    __resetParentCascadeLocks();
    __setCascadeRetryDelays({ delays: [] });
  });

  it('does not close the parent when the child is not agent::done', async () => {
    // Drive through the public entry with a non-DONE trigger: the DONE
    // delegation (which owns completion cascade) must not fire, so the
    // parent is never flipped to agent::done.
    mock.tickets[2].labels = ['agent::executing'];
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.failed, []);
    assert.equal(mock.tickets[1].labels.includes(STATE_LABELS.DONE), false);
  });

  it('cascades the parent to agent::done when its only child closes', async () => {
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, [1]);
    assert.deepEqual(result.failed, []);
    assert.equal(
      mock.tickets[1].labels.includes(STATE_LABELS.DONE),
      true,
      'parent should be agent::done',
    );
    const progress = mock.comments.find(
      (c) => c.id === 1 && c.payload.type === 'progress',
    );
    assert.ok(progress, 'progress comment should be posted on parent');
  });

  it('leaves the parent untouched when siblings are still open', async () => {
    mock.tickets[3] = {
      id: 3,
      labels: ['agent::executing'],
      body: 'Sibling open',
      state: 'open',
    };
    mock.subTickets[1] = [mock.tickets[2], mock.tickets[3]];
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, []);
    assert.equal(mock.tickets[1].labels.includes(STATE_LABELS.DONE), false);
  });
});

describe('ticketing/bulk — DONE cascade proves parent membership', () => {
  let mock;

  beforeEach(() => {
    mock = new MockProvider();
    // Derive the parent edge from the body, as the GitHub provider does.
    mock.getTicketDependencies = async (id) => ({
      blocks: parseBlocks(mock.tickets[id].body),
      blockedBy: [],
    });
    mock.tickets[2].body = 'Task body\n\n---\nblocks #1';
    mock.tickets[9] = {
      id: 9,
      labels: ['agent::ready', 'type::story'],
      body: 'Unrelated ticket',
      state: 'open',
    };
    mock.subTickets[9] = [];
    __resetParentCascadeLocks();
    __setCascadeRetryDelays({ delays: [] });
  });

  it('cascades a footer-declared parent whose done child set contains the ticket', async () => {
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, [1]);
    assert.equal(mock.tickets[1].labels.includes(STATE_LABELS.DONE), true);
  });

  it('never transitions a ticket named only in prose', async () => {
    mock.tickets[2].body = 'This unblocks #9, and it blocks #9 too.';
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, []);
    assert.deepEqual(result.failed, []);
    assert.equal(mock.tickets[9].labels.includes(STATE_LABELS.DONE), false);
    assert.equal(
      mock.updates.some((u) => u.id === 9),
      false,
    );
  });

  it('never completes a declared parent that has no sub-tickets', async () => {
    mock.tickets[2].body = 'Task body\n\n---\nblocks #9';
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, []);
    assert.equal(mock.tickets[9].labels.includes(STATE_LABELS.DONE), false);
  });

  it('never completes a parent whose all-done children exclude the ticket', async () => {
    mock.tickets[3] = {
      id: 3,
      labels: ['agent::done'],
      body: 'Done sibling',
      state: 'closed',
    };
    mock.subTickets[1] = [mock.tickets[3]];
    const result = await cascadeParentState(mock, 2);
    assert.deepEqual(result.cascadedTo, []);
    assert.equal(mock.tickets[1].labels.includes(STATE_LABELS.DONE), false);
  });
});

describe('ticketing/bulk — logCascadePartialFailures', () => {
  it('is a no-op when the cascade envelope has no failures', () => {
    assert.doesNotThrow(() => logCascadePartialFailures(42, null));
    assert.doesNotThrow(() => logCascadePartialFailures(42, { failed: [] }));
    assert.doesNotThrow(() => logCascadePartialFailures(42, {}));
  });
});

describe('ticketing/bulk — deriveParentState (Story #2676)', () => {
  it('returns null for an empty child set', () => {
    assert.equal(deriveParentState([]), null);
    assert.equal(deriveParentState(undefined), null);
  });

  it('returns blocked when any child is blocked, regardless of siblings', () => {
    const siblings = [
      { labels: ['agent::executing'], state: 'open' },
      { labels: ['agent::blocked'], state: 'open' },
      { labels: ['agent::done'], state: 'closed' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.BLOCKED);
  });

  it('returns done when every child is done or closed', () => {
    const siblings = [
      { labels: ['agent::done'], state: 'closed' },
      { labels: [], state: 'closed' },
      { labels: ['agent::done'], state: 'closed' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.DONE);
  });

  it('returns executing when any child is executing and none is blocked', () => {
    const siblings = [
      { labels: ['agent::executing'], state: 'open' },
      { labels: ['agent::ready'], state: 'open' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.EXECUTING);
  });

  it('treats closing as executing-equivalent for derivation', () => {
    const siblings = [
      { labels: ['agent::closing'], state: 'open' },
      { labels: ['agent::ready'], state: 'open' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.EXECUTING);
  });

  it('returns null when no child is blocked/executing/closing and not all are done', () => {
    const siblings = [
      { labels: ['agent::ready'], state: 'open' },
      { labels: ['agent::done'], state: 'closed' },
    ];
    assert.equal(deriveParentState(siblings), null);
  });

  // a closed child's `agent::*` label records the state it
  // stopped in, not outstanding work, and nothing clears it on the way out.
  it("ignores a closed child's stale agent::blocked (Story #5255)", () => {
    const siblings = [
      { labels: ['type::story', 'agent::blocked'], state: 'closed' },
      { labels: ['agent::done'], state: 'closed' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.DONE);
  });

  it('still returns blocked for an OPEN blocked child beside a closed one', () => {
    const siblings = [
      { labels: ['agent::blocked'], state: 'closed' },
      { labels: ['agent::blocked'], state: 'open' },
    ];
    assert.equal(deriveParentState(siblings), STATE_LABELS.BLOCKED);
  });

  it('ignores a closed child carrying agent::executing or agent::closing', () => {
    assert.equal(
      deriveParentState([
        { labels: ['agent::executing'], state: 'closed' },
        { labels: ['agent::ready'], state: 'open' },
      ]),
      null,
    );
    assert.equal(
      deriveParentState([
        { labels: ['agent::closing'], state: 'closed' },
        { labels: ['agent::ready'], state: 'open' },
      ]),
      null,
    );
  });

  it('keeps counting a closed child as done, whatever label it wears', () => {
    // The all-done branch already read `state === 'closed'`; the carve-out
    // must not cost a closed child that vote.
    assert.equal(
      deriveParentState([
        { labels: ['agent::blocked'], state: 'closed' },
        { labels: [], state: 'closed' },
      ]),
      STATE_LABELS.DONE,
    );
  });
});

class ThreeLevelMock extends ITicketingProvider {
  constructor() {
    super();
    this.updates = [];
    this.comments = [];
    // Hierarchy: Run parent 100 ← Story 10 ← Tasks 1, 2
    this.tickets = {
      1: {
        id: 1,
        labels: ['agent::ready', 'type::task'],
        body: 'Task 1\nparent: #10',
        state: 'open',
      },
      2: {
        id: 2,
        labels: ['agent::ready', 'type::task'],
        body: 'Task 2\nparent: #10',
        state: 'open',
      },
      10: {
        id: 10,
        labels: ['agent::ready', 'type::story'],
        body: 'Story\n- [ ] #1\n- [ ] #2\nparent: #100',
        state: 'open',
      },
      100: {
        id: 100,
        labels: ['agent::ready', 'type::story'],
        body: 'Run parent\n- [ ] #10',
        state: 'open',
      },
    };
    this.deps = {
      1: { blocks: [10], blockedBy: [] },
      2: { blocks: [10], blockedBy: [] },
      10: { blocks: [100], blockedBy: [1, 2] },
      100: { blocks: [], blockedBy: [10] },
    };
    this.subTickets = {
      1: [],
      2: [],
      10: [this.tickets[1], this.tickets[2]],
      100: [this.tickets[10]],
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
    if (mutations.body !== undefined) this.tickets[id].body = mutations.body;
    if (mutations.state !== undefined) this.tickets[id].state = mutations.state;
  }
  async postComment(id, payload) {
    this.comments.push({ id, payload });
  }
  async getTicketDependencies(id) {
    return this.deps[id];
  }
  async getSubTickets(id) {
    return this.subTickets[id].map((t) => this.tickets[t.id]);
  }
}

describe('ticketing/bulk — cascadeParentState (Story #2676)', () => {
  let mock;
  beforeEach(() => {
    mock = new ThreeLevelMock();
    __resetParentCascadeLocks();
    __setCascadeRetryDelays({ delays: [] });
  });

  it('bubbles executing up through Story and run parent when a Task starts work', async () => {
    mock.tickets[1].labels = ['agent::executing', 'type::task'];
    const result = await cascadeParentState(mock, 1);
    assert.equal(
      mock.tickets[10].labels.includes(STATE_LABELS.EXECUTING),
      true,
      'Story should flip to agent::executing',
    );
    assert.equal(
      mock.tickets[100].labels.includes(STATE_LABELS.EXECUTING),
      true,
      'Run parent should flip to agent::executing',
    );
    assert.ok(result.cascadedTo.includes(10));
    assert.ok(result.cascadedTo.includes(100));
    assert.deepEqual(result.failed, []);
  });

  it('lets blocked sibling override an executing sibling', async () => {
    mock.tickets[1].labels = ['agent::executing', 'type::task'];
    mock.tickets[2].labels = ['agent::blocked', 'type::task'];
    const result = await cascadeParentState(mock, 2);
    assert.equal(
      mock.tickets[10].labels.includes(STATE_LABELS.BLOCKED),
      true,
      'Story should flip to agent::blocked even though a sibling is executing',
    );
    assert.equal(
      mock.tickets[10].labels.includes(STATE_LABELS.EXECUTING),
      false,
      'Story should not also carry agent::executing',
    );
    assert.ok(result.cascadedTo.includes(10));
  });

  it('does not regress the parent when only some children are done', async () => {
    mock.tickets[10].labels = ['agent::executing', 'type::story'];
    mock.tickets[1].labels = ['agent::done', 'type::task'];
    mock.tickets[1].state = 'closed';
    // Task #2 is still agent::ready/open.
    const result = await cascadeParentState(mock, 1);
    assert.equal(
      mock.tickets[10].labels.includes(STATE_LABELS.EXECUTING),
      true,
      'Story should remain agent::executing while Task #2 is still open',
    );
    assert.equal(mock.tickets[10].labels.includes(STATE_LABELS.DONE), false);
    assert.deepEqual(result.cascadedTo, []);
  });

  it('is a no-op when the parent is already in the derived state', async () => {
    mock.tickets[10].labels = ['agent::executing', 'type::story'];
    mock.tickets[100].labels = ['agent::executing', 'type::story'];
    mock.tickets[1].labels = ['agent::executing', 'type::task'];
    const prevUpdates = mock.updates.length;
    const result = await cascadeParentState(mock, 1);
    const labelUpdates = mock.updates
      .slice(prevUpdates)
      .filter(
        (u) =>
          (u.id === 10 || u.id === 100) && u.mutations.labels !== undefined,
      );
    assert.deepEqual(
      labelUpdates,
      [],
      'no label writes when derived state already matches current',
    );
    assert.deepEqual(result.cascadedTo, []);
  });

  it('returns empty cascade when the child has no recognised agent::* state', async () => {
    mock.tickets[1].labels = ['type::task'];
    const result = await cascadeParentState(mock, 1);
    assert.deepEqual(result.cascadedTo, []);
    assert.deepEqual(result.failed, []);
  });
});

/**
 * Storyless
 * cascade fixtures. In 2-tier mode (run parent → Story, no Task
 * children) a Story that flips to `agent::done` must still cascade
 * upward without throwing when `getSubTickets(storyId)` returns the
 * empty array. `deriveParentState([])` returns `null` (no-op), which is
 * the documented "leave parent unchanged" signal — but the cascade walk
 * up the parent chain (Feature → run parent) must still complete. The fixture
 * pins three load-bearing invariants:
 *   1. Reading a Story snapshot with zero child Tasks succeeds (no
 *      thrown error from `getSubTickets`).
 *   2. The cascade no-ops cleanly on the empty-children edge.
 *   3. `cascadeParentState` walking up from a Storyless Story reaches
 *      the parent Feature without faulting on the missing Task tier.
 */
class StorylessHierarchyMock extends ITicketingProvider {
  constructor() {
    super();
    this.updates = [];
    this.comments = [];
    // 2-tier hierarchy: Run parent 300 ← Feature 30 ← Story 3 (NO Tasks).
    this.tickets = {
      3: {
        id: 3,
        labels: ['agent::done', 'type::story'],
        body: 'Story body — Storyless (2-tier)\nparent: #30',
        state: 'closed',
      },
      30: {
        id: 30,
        labels: ['agent::executing', 'type::story'],
        body: 'Feature body\n- [ ] #3\nparent: #300',
        state: 'open',
      },
      300: {
        id: 300,
        labels: ['agent::executing', 'type::story'],
        body: 'Run parent body\n- [ ] #30',
        state: 'open',
      },
    };
    this.deps = {
      3: { blocks: [30], blockedBy: [] },
      30: { blocks: [300], blockedBy: [3] },
      300: { blocks: [], blockedBy: [30] },
    };
    this.subTickets = {
      3: [],
      30: [this.tickets[3]],
      300: [this.tickets[30]],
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
    if (mutations.body !== undefined) this.tickets[id].body = mutations.body;
    if (mutations.state !== undefined) this.tickets[id].state = mutations.state;
  }
  async postComment(id, payload) {
    this.comments.push({ id, payload });
  }
  async getTicketDependencies(id) {
    return this.deps[id];
  }
  async getSubTickets(id) {
    return this.subTickets[id].map((t) => this.tickets[t.id]);
  }
}

describe('ticketing/bulk — Storyless cascades (Story #3097)', () => {
  beforeEach(() => {
    __resetParentCascadeLocks();
    __setCascadeRetryDelays({ delays: [] });
  });

  it('reading sub-tickets for a Storyless Story returns [] without throwing', async () => {
    const mock = new StorylessHierarchyMock();
    const subs = await mock.getSubTickets(3);
    assert.deepEqual(subs, []);
  });

  it('cascadeParentState on a Storyless Story propagates done up to the Feature', async () => {
    const mock = new StorylessHierarchyMock();
    const result = await cascadeParentState(mock, 3);
    assert.equal(
      mock.tickets[30].labels.includes(STATE_LABELS.DONE),
      true,
      'Feature #30 should flip to agent::done when its only child Story closes',
    );
    assert.ok(result.cascadedTo.includes(30));
    assert.deepEqual(result.failed, []);
  });

  it('deriveParentState on an empty children array is a no-op (Storyless leaf)', async () => {
    assert.equal(deriveParentState([]), null);
  });
});

describe('ticketing/bulk — the cascade under a GitHub limit', () => {
  const silent = { warn() {}, debug() {} };

  afterEach(() => {
    __setCascadeRetryDelays();
    __resetParentCascadeLocks();
  });

  /** Two finished parents of one done child, over the real provider. */
  class TwoParents extends GitHubProvider {
    async getTicketDependencies(id) {
      return { blocks: id === 2 ? [10, 11] : [], blockedBy: [] };
    }

    async getSubTickets() {
      return [{ id: 2, labels: ['agent::done'], state: 'closed' }];
    }
  }

  const issue = (args) => {
    const id = Number(/issues\/(\d+)/.exec(args[3])?.[1]);
    const labels = [{ name: id === 2 ? 'agent::done' : 'agent::executing' }];
    return JSON.stringify({ number: id, id, title: 't', body: '', labels });
  };

  it('stops at a used-up limit: no retry, and no request for the next parent', async () => {
    const clock = makeClock();
    __setCascadeRetryDelays({ sleep: clock.sleep });
    const usedUp = {};
    const github = makeLimitedSpawn({
      now: clock.now,
      usedUp,
      answer: (args) => {
        // Used up by the read before the first parent's label write.
        if (/issues\/10$/.test(args[3])) usedUp.core = NOW_MS + HOUR_MS;
        return issue(args);
      },
    });
    const { gh } = makeProcess({ github, clock });
    const provider = new TwoParents({ owner: 'o', repo: 'r' }, { gh });

    const result = await cascadeParentState(provider, 2, { _logger: silent });

    const refusedAt = github.charged.findIndex((args) =>
      /issues\/10$/.test(args[3]),
    );
    assert.equal(
      github.charged.length,
      refusedAt + 2,
      'one refused request after the limit is used up, then none',
    );
    assert.deepEqual(clock.sleeps, []);
    assert.deepEqual(
      result.failed.map((f) => f.parentId),
      [10, 11],
    );
    for (const { error } of result.failed) assert.match(error, /it resets at/);
  });

  it('retries a secondary limit after at least its Retry-After', async () => {
    const clock = makeClock();
    __setCascadeRetryDelays({ sleep: clock.sleep });
    const mock = new MockProvider();
    const update = mock.updateTicket.bind(mock);
    let refusals = 1;
    mock.updateTicket = async (id, mutations) => {
      if (mutations.labels && refusals > 0) {
        refusals -= 1;
        throw Object.assign(new Error('gh-exec: gh exited with code 1'), {
          stderr:
            'HTTP 403: You have exceeded a secondary rate limit\nRetry-After: 45',
        });
      }
      return update(id, mutations);
    };

    const result = await cascadeParentState(mock, 2, { _logger: silent });

    assert.deepEqual(result.cascadedTo, [1]);
    assert.deepEqual(clock.sleeps, [45_000]);
  });
});
