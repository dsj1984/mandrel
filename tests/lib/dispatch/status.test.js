import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveEnvironments } from '../../../.agents/scripts/lib/dispatch/environments.js';
import {
  buildStatus,
  fetchBoard,
  renderStatus,
} from '../../../.agents/scripts/lib/dispatch/status.js';

const t = (id, labels, extra = {}) => ({
  id,
  title: `Story ${id}`,
  body: '',
  state: 'open',
  labels,
  assignees: [],
  ...extra,
});

/** One ticket through the read model: its row, or undefined when unlisted. */
const rowOf = (ticket, prs = []) =>
  buildStatus({
    environments: resolveEnvironments({}),
    openTickets: ticket.state === 'closed' ? [] : [ticket],
    closedStories: ticket.state === 'closed' ? [ticket] : [],
    prs,
  }).stories[0];

describe('column mapping', () => {
  const cases = [
    [t(1, ['type::story']), 'backlog'],
    [t(2, ['agent::review-spec']), 'planning'],
    [t(3, ['agent::ready']), 'ready'],
    [t(4, ['agent::ready', 'env::local']), 'delivering'],
    [t(5, ['agent::executing']), 'delivering'],
    [t(6, ['agent::closing']), 'delivering'],
    [t(7, ['agent::blocked']), 'blocked'],
    [t(8, ['agent::done'], { state: 'closed' }), 'done'],
    [t(9, ['agent::done']), undefined],
  ];
  for (const [ticket, column] of cases) {
    it(`maps ${ticket.labels.join(',')} (${ticket.state}) to ${column}`, () => {
      assert.equal(rowOf(ticket)?.column, column);
    });
  }
});

describe('statusMatches', () => {
  const withStatus = (ticket, status) =>
    buildStatus({
      environments: resolveEnvironments({}),
      openTickets: ticket.state === 'closed' ? [] : [ticket],
      closedStories: ticket.state === 'closed' ? [ticket] : [],
      prs: [],
      statuses: new Map([[ticket.id, status]].filter(([, v]) => v)),
    }).stories[0].statusMatches;

  it('is true when the Status is the one board-sync writes for the labels', () => {
    assert.equal(withStatus(t(1, ['agent::ready']), 'Todo'), true);
    assert.equal(withStatus(t(2, ['agent::executing']), 'In Progress'), true);
    assert.equal(withStatus(t(3, ['agent::blocked']), 'On Hold'), true);
  });

  it('is false when the Status differs; a closed Story expects Done', () => {
    assert.equal(withStatus(t(1, ['agent::ready']), 'On Hold'), false);
    assert.equal(
      withStatus(t(2, ['agent::ready'], { state: 'closed' }), 'Todo'),
      false,
    );
    assert.equal(withStatus(t(3, [], { state: 'closed' }), 'Done'), true);
  });

  it('is null with no Status read or no label board-sync maps', () => {
    assert.equal(withStatus(t(1, ['agent::ready']), null), null);
    assert.equal(withStatus(t(2, ['type::story']), 'Todo'), null);
  });
});

describe('PR check summary', () => {
  it('counts passed, failed and pending checks', () => {
    const row = rowOf(t(1, ['agent::executing']), [
      {
        number: 3,
        url: 'u',
        headRefName: 'story-1',
        statusCheckRollup: [
          { conclusion: 'SUCCESS' },
          { conclusion: 'SKIPPED' },
          { conclusion: 'FAILURE' },
          { status: 'IN_PROGRESS', conclusion: '' },
          { state: 'PENDING' },
        ],
      },
    ]);
    assert.deepEqual(row.pr.checks, {
      total: 5,
      passed: 2,
      failed: 1,
      pending: 2,
    });
  });
});

describe('buildStatus', () => {
  const environments = resolveEnvironments({});
  const board = {
    environments,
    openTickets: [
      t(10, ['type::story', 'agent::ready'], {
        body: 'x\n\n---\nblocked by #11\n',
      }),
      t(11, ['type::story', 'agent::executing', 'env::local']),
      t(12, ['type::epic']),
      t(13, ['type::story', 'agent::blocked', 'env::local']),
    ],
    closedStories: Array.from({ length: 60 }, (_, i) =>
      t(100 + i, ['type::story', 'agent::done'], {
        state: 'closed',
        closedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
      }),
    ),
    prs: [
      {
        number: 5,
        url: 'u',
        headRefName: 'story-11',
        statusCheckRollup: [{ conclusion: 'SUCCESS' }],
      },
    ],
    operator: 'me',
  };
  const status = buildStatus(board);

  it('returns the documented environment shape with load', () => {
    assert.deepEqual(status.environments, [
      {
        name: 'local',
        target: 'local',
        capacity: 1,
        load: 2,
        online: true,
        model: null,
        effort: null,
      },
    ]);
  });

  it('AC-8: carries the launch choices, widened by the config', () => {
    assert.deepEqual(status.launchChoices, {
      models: ['opus', 'sonnet', 'haiku'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    const config = {
      delivery: {
        dispatchModels: ['fable', 'opus'],
        environments: { local: { target: 'local', model: 'claude-x' } },
      },
    };
    assert.deepEqual(buildStatus({ ...board, config }).launchChoices.models, [
      'opus',
      'sonnet',
      'haiku',
      'fable',
      'claude-x',
    ]);
  });

  it('lists no Epic and caps done at the 20 most recently closed', () => {
    const ids = status.stories.map((s) => s.id);
    assert.equal(ids.includes(12), false);
    const done = status.stories.filter((s) => s.column === 'done');
    assert.equal(done.length, 20);
    assert.equal(done[0].id, 159);
    assert.equal(status.doneShown, 20);
    assert.equal(status.doneTotal, null);
  });

  it('AC-1: shows up to doneLimit Done Stories and carries the closed total', () => {
    const wide = buildStatus({ ...board, doneLimit: 50, closedTotal: 345 });
    const done = wide.stories.filter((s) => s.column === 'done');
    assert.deepEqual(
      done.slice(0, 2).map((s) => s.id),
      [159, 158],
    );
    assert.equal(done.length, 50);
    assert.equal(wide.doneShown, 50);
    assert.equal(wide.doneTotal, 345);
    const all = buildStatus({ ...board, doneLimit: 100 });
    assert.equal(all.doneShown, 60);
  });

  it('carries the documented Story fields', () => {
    const row = status.stories.find((s) => s.id === 11);
    assert.deepEqual(Object.keys(row).sort(), [
      'assignees',
      'column',
      'dependsOn',
      'drops',
      'environment',
      'epic',
      'id',
      'labels',
      'overrides',
      'pr',
      'projectStatus',
      'state',
      'statusMatches',
      'title',
      'updatedAt',
    ]);
    assert.equal(row.environment, 'local');
    assert.deepEqual(row.overrides, { model: null, effort: null });
    assert.deepEqual(row.pr, {
      number: 5,
      url: 'u',
      checks: { total: 1, passed: 1, failed: 0, pending: 0 },
    });
  });

  it('maps every column and environment to a verdict', () => {
    const { drops, dependsOn } = status.stories.find((s) => s.id === 10);
    assert.deepEqual(dependsOn, [11]);
    assert.deepEqual(Object.keys(drops).sort(), [
      'backlog',
      'blocked',
      'delivering',
      'done',
      'local',
      'planning',
      'ready',
    ]);
    assert.equal(drops.local.reason, 'unmet-dependency');
    assert.equal(drops.ready.reason, 'wrong-environment');
    const blocked = status.stories.find((s) => s.id === 13);
    assert.deepEqual(blocked.drops.local, {
      ok: true,
      action: 'resume',
      environment: 'local',
      applyLabel: false,
    });
  });

  it('renders a human table', () => {
    const text = renderStatus(status);
    assert.match(text, /local\s+local\s+2\/1/);
    assert.match(text, /#11 \[local\] PR #5 Story 11/);
  });
});

/** A gh fake answering the closed page, the search count and the PR list. */
function fakeGh(calls, { searchFails = false } = {}) {
  return {
    api: async ({ endpoint }) => {
      calls.push(['api', endpoint]);
      if (endpoint.startsWith('/search/')) {
        if (searchFails) throw new Error('rate limited');
        return { stdout: '{"total_count":345,"items":[]}' };
      }
      return { stdout: '[]' };
    },
    pr: { list: async () => [] },
  };
}

describe('fetchBoard', () => {
  it('AC-1: sizes the closed page to the limit and counts every closed Story', async () => {
    const provider = { listTicketsByLabel: async () => [] };
    const config = { github: { owner: 'o', repo: 'r' } };
    for (const [doneLimit, perPage] of [
      [undefined, 50],
      [10, 50],
      [50, 100],
      [100, 100],
    ]) {
      const calls = [];
      const board = await fetchBoard({
        provider,
        config,
        gh: fakeGh(calls),
        doneLimit,
      });
      const closed = calls.find(([, e]) => e.startsWith('/repos/'))[1];
      assert.match(closed, new RegExp(`&per_page=${perPage}$`));
      assert.equal(board.closedTotal, 345);
    }
    const calls = [];
    await fetchBoard({ provider, config, gh: fakeGh(calls) });
    const search = calls.find(([, e]) => e.startsWith('/search/'))[1];
    assert.equal(
      decodeURIComponent(search),
      '/search/issues?q=repo:o/r is:issue is:closed label:"type::story"&per_page=1',
    );
  });

  it('AC-1: a failed count is a null total, not a failed read', async () => {
    const board = await fetchBoard({
      provider: { listTicketsByLabel: async () => [] },
      config: { github: { owner: 'o', repo: 'r' } },
      gh: fakeGh([], { searchFails: true }),
    });
    assert.equal(board.closedTotal, null);
  });

  it('reads open issues, one page of closed Stories and open PRs', async () => {
    const calls = [];
    const board = await fetchBoard({
      config: { github: { owner: 'o', repo: 'r' } },
      provider: {
        listTicketsByLabel: async (opts) => {
          calls.push(['list', opts]);
          return [t(1, ['agent::ready'])];
        },
      },
      gh: {
        api: async ({ endpoint }) => {
          calls.push(['api', endpoint]);
          if (endpoint.startsWith('/search/')) return { stdout: 'not json' };
          return {
            stdout: JSON.stringify([
              {
                number: 2,
                title: 'Closed',
                labels: [{ name: 'type::story' }],
                assignees: [{ login: 'a' }],
                closed_at: 'z',
              },
              { number: 3, pull_request: {} },
            ]),
          };
        },
        pr: {
          list: async (flags, fields) => {
            calls.push(['pr', flags, fields]);
            return [{ number: 9 }];
          },
        },
      },
    });
    assert.deepEqual(calls[0], ['list', { state: 'open' }]);
    assert.match(
      calls[1][1],
      /^\/repos\/o\/r\/issues\?state=closed&labels=type%3A%3Astory/,
    );
    assert.deepEqual(board.closedStories, [
      {
        id: 2,
        title: 'Closed',
        body: '',
        labels: ['type::story'],
        assignees: ['a'],
        state: 'closed',
        closedAt: 'z',
      },
    ]);
    assert.deepEqual(board.prs, [{ number: 9 }]);
    assert.equal(board.closedTotal, null);
  });
});

describe('assignees and Epic', () => {
  it('carries each Story’s assignees and the open Epic that lists it', () => {
    const { stories } = buildStatus({
      environments: resolveEnvironments({}),
      openTickets: [
        t(1, ['type::story'], { assignees: ['ana', 'bo'] }),
        t(2, ['type::story']),
        t(3, ['type::epic'], { title: 'Board' }),
      ],
      closedStories: [t(4, ['agent::done'], { state: 'closed' })],
      prs: [],
      epics: [
        { id: 3, title: 'Board', children: [1, 4] },
        { id: 5, title: 'Later', children: [1] },
      ],
    });
    const byId = Object.fromEntries(stories.map((s) => [s.id, s]));
    assert.deepEqual(byId[1].assignees, ['ana', 'bo']);
    assert.deepEqual(byId[1].epic, { id: 3, title: 'Board' });
    assert.equal(byId[2].epic, null);
    assert.deepEqual(byId[2].assignees, []);
    assert.deepEqual(byId[4].epic, { id: 3, title: 'Board' });
    assert.equal(byId[3], undefined);
  });

  it('reads each open Epic’s checklist and native sub-issues, tolerating a failed lookup', async () => {
    const tickets = [
      t(10, ['type::epic'], {
        title: 'A',
        body: '- [ ] #11\n- [x] #12',
        nodeId: 'N10',
      }),
      t(20, ['type::epic'], { title: 'B', body: '', nodeId: 'N20' }),
      t(11, ['type::story']),
    ];
    const asked = [];
    const provider = {
      listTicketsByLabel: async () => tickets,
      getNativeSubIssues: async (nodeId, id) => {
        asked.push([nodeId, id]);
        if (id === 20) throw new Error('graphql down');
        return [12, 13];
      },
    };
    const board = await fetchBoard({
      provider,
      config: { github: { owner: 'o', repo: 'r' } },
      gh: fakeGh([]),
    });
    assert.deepEqual(asked, [
      ['N10', 10],
      ['N20', 20],
    ]);
    assert.deepEqual(board.epics, [
      { id: 10, title: 'A', children: [11, 12, 13] },
      { id: 20, title: 'B', children: [] },
    ]);
    assert.equal(board.openTickets.length, 3);
  });

  it('reads the project Status of every Story on the board, not of Epics', async () => {
    const asked = [];
    const provider = {
      listTicketsByLabel: async () => [
        t(10, ['type::epic'], { body: '' }),
        t(11, ['type::story']),
      ],
      graphql: async (query) => {
        asked.push(...[...query.matchAll(/i(\d+): issue/g)].map((m) => +m[1]));
        return {
          repository: {
            i11: {
              projectItems: {
                nodes: [
                  { project: { number: 2 }, status: { name: 'On Hold' } },
                ],
              },
            },
          },
        };
      },
    };
    const board = await fetchBoard({
      provider,
      config: { github: { owner: 'o', repo: 'r', projectNumber: 2 } },
      gh: fakeGh([]),
    });
    assert.deepEqual(asked, [11]);
    const status = buildStatus({
      environments: resolveEnvironments({}),
      ...board,
    });
    assert.equal(status.stories[0].projectStatus, 'On Hold');
  });
});
