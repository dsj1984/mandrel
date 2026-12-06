// the board sources' read side: per-Story
// liveness and stage time on `readState`, and the `readStory` detail.
// Every dependency is injected; the only file I/O is a per-test temp root.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runDispatch } from '../../.agents/scripts/dispatch.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { createSources } from '../../lib/cli/ui/sources.js';
import { readComments } from '../../lib/cli/ui/story-detail.js';
import { makeDispatchBoard } from '../helpers/dispatch-board.js';

const SENTINEL = 'ghp_SENTINEL_never_echo_0123456789';
const STARTED = '2026-11-18T00:00:00.000Z';

let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-ui-sources-');
});
afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const stageComment = (storyId, stage, history = []) => ({
  body: `\`\`\`json\n${JSON.stringify({ kind: 'delivery-stage', storyId, stage, prNumber: null, updatedAt: STARTED, history })}\n\`\`\``,
});

function sourcesOver(
  tickets,
  {
    records = {},
    comments = {},
    alive = [],
    delivery = { environments: { local: { target: 'local' } } },
  },
) {
  const board = makeDispatchBoard(tickets);
  for (const [id, record] of Object.entries(records)) {
    board.records.set(Number(id), record);
  }
  board.deps.provider.getTicketComments = async (id) => comments[id] ?? [];
  const config = {
    ...board.deps.config,
    github: { ...board.deps.config.github, owner: 'o', repo: 'r' },
    project: { paths: { tempRoot } },
    delivery,
  };
  const probes = [];
  const sources = createSources({
    cwd: 'project-root',
    env: { GITHUB_TOKEN: SENTINEL },
    resolveConfigImpl: () => config,
    createProviderImpl: () => board.deps.provider,
    readRecordImpl: (id) => board.records.get(id) ?? null,
    kill: (pid, signal) => {
      probes.push([pid, signal]);
      if (!alive.includes(pid)) {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
    },
    dispatch: (argv, deps) => runDispatch(argv, { ...board.deps, ...deps }),
  });
  return { sources, probes, board };
}

const executing = (id) => ({
  id,
  labels: ['type::story', 'agent::executing', 'env::local'],
});

describe('readState (AC-3)', () => {
  it('reports working, exited and unknown processes and the stage time', async () => {
    const { sources, probes } = sourcesOver(
      [
        executing(1),
        executing(2),
        executing(3),
        { id: 4, labels: ['type::story', 'agent::blocked', 'env::local'] },
        { id: 5, labels: ['type::story', 'agent::ready'] },
      ],
      {
        records: {
          1: { storyId: 1, pid: 101, startedAt: STARTED },
          2: { storyId: 2, pid: 102, startedAt: STARTED },
          3: { storyId: 3, startedAt: STARTED, sessionUrl: 'https://c' },
          5: { storyId: 5, pid: 105, startedAt: STARTED },
        },
        comments: { 1: [stageComment(1, 'check')] },
        alive: [101],
      },
    );
    const state = await sources.readState();
    const byId = Object.fromEntries(state.stories.map((s) => [s.id, s]));
    assert.deepEqual(byId[1].process, { state: 'working', startedAt: STARTED });
    assert.equal(byId[1].stage, 'check');
    assert.equal(byId[1].stageUpdatedAt, STARTED);
    assert.equal(byId[2].process.state, 'exited');
    assert.equal(byId[3].process.state, 'unknown');
    assert.deepEqual(byId[4].process, { state: 'unknown', startedAt: null });
    assert.equal(byId[4].stageUpdatedAt, null);
    assert.equal('process' in byId[5], false, 'Ready is not in flight');
    assert.deepEqual(probes, [
      [101, 0],
      [102, 0],
    ]);
  });
});

const friction = (heading, url) => ({
  body: `<!-- ap:structured-comment type="friction" -->\n\n⚠️ **Friction**\n\n${heading}\n\nDetail.`,
  html_url: url,
});

describe('readState: blocker and dispatch record (AC-5, AC-6)', () => {
  it("names the latest friction comment's heading from one comments read", async () => {
    const reads = [];
    const { sources, board } = sourcesOver(
      [
        { id: 4, labels: ['type::story', 'agent::blocked', 'env::local'] },
        { id: 6, labels: ['type::story', 'agent::blocked'] },
      ],
      {
        records: { 4: { storyId: 4, pid: 104, startedAt: STARTED } },
        comments: {
          4: [
            friction('### old cause', 'https://github.com/o/r/issues/4#1'),
            stageComment(4, 'handoff'),
            { body: 'a plain comment' },
            friction(
              '### story-handoff blocked: lint',
              'https://github.com/o/r/issues/4#2',
            ),
          ],
          6: [{ body: '### not friction' }],
        },
      },
    );
    const read = board.deps.provider.getTicketComments;
    board.deps.provider.getTicketComments = (id) => {
      reads.push(id);
      return read(id);
    };
    const state = await sources.readState();
    const byId = Object.fromEntries(state.stories.map((s) => [s.id, s]));
    assert.deepEqual(byId[4].blocker, {
      text: 'story-handoff blocked: lint',
      url: 'https://github.com/o/r/issues/4#2',
    });
    assert.equal(byId[4].stage, 'handoff');
    assert.equal(byId[4].dispatched, true);
    assert.equal(byId[6].blocker, null);
    assert.equal(byId[6].dispatched, false);
    assert.deepEqual(reads.sort(), [4, 6], 'one comments read per Story');
  });

  it('reads no blocker when the comments cannot be read', async () => {
    const { sources, board } = sourcesOver(
      [{ id: 4, labels: ['type::story', 'agent::blocked'] }],
      {},
    );
    board.deps.provider.getTicketComments = async () => {
      throw new Error('down');
    };
    const [row] = (await sources.readState()).stories;
    assert.equal(row.blocker, null);
    assert.equal(row.stage, null);
  });
});

describe('readComments', () => {
  it('rejects with the provider error when the read fails', async () => {
    const down = new Error('down');
    const provider = {
      getTicketComments: async () => {
        throw down;
      },
    };
    await assert.rejects(readComments(provider, 4), (err) => err === down);
  });

  it('is an empty list only when the provider reports no comments', async () => {
    for (const none of [null, undefined, []]) {
      const provider = { getTicketComments: async () => none };
      assert.deepEqual(await readComments(provider, 4), []);
    }
  });
});

describe('readState: comment reads follow updatedAt', () => {
  const at = (id, updatedAt) => ({ ...executing(id), updatedAt });

  it('AC-7: a refresh over unchanged in-flight Stories issues no comment read', async () => {
    const { sources, board } = sourcesOver([at(1, 'T1'), at(2, 'T1')], {
      comments: { 1: [stageComment(1, 'check')] },
    });
    const reads = [];
    const read = board.deps.provider.getTicketComments;
    board.deps.provider.getTicketComments = (id) => {
      reads.push(id);
      return read(id);
    };
    await sources.readState();
    assert.deepEqual(reads.sort(), [1, 2]);
    reads.length = 0;
    const again = await sources.readState();
    assert.deepEqual(reads, []);
    assert.equal(again.stories.find((s) => s.id === 1).stage, 'check');

    board.store.get(1).updatedAt = 'T2';
    await sources.readState();
    assert.deepEqual(reads, [1]);
  });

  it('retries a failed read on the next refresh of an unchanged Story, then memoises the success', async () => {
    const { sources, board } = sourcesOver([at(1, 'T1'), at(2, 'T1')], {
      comments: {
        1: [friction('### handoff blocked: lint'), stageComment(1, 'handoff')],
        2: [stageComment(2, 'check')],
      },
    });
    const read = board.deps.provider.getTicketComments;
    const reads = [];
    let down = true;
    board.deps.provider.getTicketComments = async (id) => {
      reads.push(id);
      if (down && id === 1) throw new Error('down');
      return read(id);
    };
    const rows = async () =>
      Object.fromEntries(
        (await sources.readState()).stories.map((s) => [s.id, s]),
      );

    const failed = await rows();
    assert.equal(failed[1].stage, null);
    assert.equal(failed[1].blocker, null);
    assert.equal(failed[2].stage, 'check', 'other Stories are unaffected');

    down = false;
    reads.length = 0;
    const recovered = await rows();
    assert.deepEqual(reads, [1], 'only the failed Story is re-read');
    assert.equal(recovered[1].stage, 'handoff');
    assert.equal(recovered[1].blocker.text, 'handoff blocked: lint');

    reads.length = 0;
    await rows();
    assert.deepEqual(reads, [], 'the successful read is memoised');
  });

  it('shows the last read stage and blocker while a changed Story cannot be read', async () => {
    const { sources, board } = sourcesOver([at(1, 'T1')], {
      comments: {
        1: [friction('### handoff blocked: lint'), stageComment(1, 'handoff')],
      },
    });
    await sources.readState();

    const read = board.deps.provider.getTicketComments;
    let reads = 0;
    let down = true;
    board.deps.provider.getTicketComments = async (id) => {
      reads += 1;
      if (down) throw new Error('down');
      return [...(await read(id)), stageComment(1, 'check')];
    };
    board.store.get(1).updatedAt = 'T2';
    for (const _ of [1, 2]) {
      const [row] = (await sources.readState()).stories;
      assert.equal(row.stage, 'handoff');
      assert.equal(row.blocker.text, 'handoff blocked: lint');
    }
    assert.equal(reads, 2, 'each refresh retries the failing read');

    down = false;
    const [row] = (await sources.readState()).stories;
    assert.equal(row.stage, 'check');
  });

  it('re-reads every refresh for a Story with no updatedAt', async () => {
    const { sources, board } = sourcesOver([executing(1)], {});
    let reads = 0;
    board.deps.provider.getTicketComments = async () => {
      reads += 1;
      return [];
    };
    await sources.readState();
    await sources.readState();
    assert.equal(reads, 2);
  });
});

describe('runAction', () => {
  it("runs one Story's actions one at a time, in arrival order", async () => {
    const started = [];
    let running = 0;
    let peak = 0;
    const sources = createSources({
      resolveConfigImpl: () => ({}),
      createProviderImpl: () => ({}),
      dispatch: async (argv, { write }) => {
        running += 1;
        peak = Math.max(peak, running);
        started.push(argv.join(' '));
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        write('{"ok":true}');
        return 0;
      },
    });
    const request = (action) => ({ action, storyId: 7, environment: 'local' });
    const results = await Promise.all([
      sources.runAction(request('dispatch')),
      sources.runAction(request('stop')),
    ]);
    assert.equal(peak, 1);
    assert.deepEqual(started, ['--env local 7', '--stop --env local 7']);
    assert.deepEqual(
      results.map((r) => r.code),
      [0, 0],
    );
  });

  it('a failed action does not hold up the next one', async () => {
    let calls = 0;
    const sources = createSources({
      resolveConfigImpl: () => ({}),
      createProviderImpl: () => ({}),
      dispatch: async (_argv, { write }) => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        write('{"ok":true}');
        return 0;
      },
    });
    const request = { action: 'dispatch', storyId: 7, environment: 'local' };
    const first = sources.runAction(request);
    const second = sources.runAction(request);
    await assert.rejects(first, /boom/);
    assert.equal((await second).code, 0);
  });
});

describe('readStory (AC-5, AC-6, AC-7)', () => {
  function logIn(dir, lines) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'story-1.log');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  }

  it('returns the detail fields, the resume command and the log tail', async () => {
    const logPath = logIn(path.join(tempRoot, 'dispatch'), [
      JSON.stringify({ type: 'result', subtype: 'success' }),
    ]);
    const record = {
      storyId: 1,
      environment: 'local',
      pid: 101,
      startedAt: STARTED,
      logPath,
      argv: ['claude', '-p', '/mandrel-deliver 1'],
      sessionId: 'sess-1',
    };
    const history = [{ stage: 'build', at: STARTED }];
    const { sources } = sourcesOver([executing(1)], {
      records: { 1: record },
      comments: { 1: [stageComment(1, 'build', history)] },
      alive: [101],
    });
    const detail = await sources.readStory(1, await sources.readState());
    assert.deepEqual(detail, {
      id: 1,
      title: 'Story 1',
      column: 'delivering',
      environment: 'local',
      launchOptions: {
        model: { value: null, source: 'claude-default' },
        effort: { value: null, source: 'claude-default' },
      },
      projectStatus: null,
      labels: ['type::story', 'agent::executing', 'env::local'],
      assignees: [],
      epic: null,
      dependsOn: [],
      blocker: null,
      issueUrl: 'https://github.com/o/r/issues/1',
      pr: null,
      stage: 'build',
      history,
      process: { state: 'working', startedAt: STARTED },
      record: {
        pid: 101,
        startedAt: STARTED,
        argv: record.argv,
        sessionId: 'sess-1',
        sessionUrl: null,
      },
      resumeCommand: 'claude --resume sess-1',
      logTail: ['result: success'],
    });
    const text = JSON.stringify(detail);
    assert.equal(text.includes(logPath), false, 'no log path leaves');
    assert.equal(text.includes(SENTINEL), false);
  });

  it('has no resume command, record or tail without a record', async () => {
    const { sources } = sourcesOver([executing(1)], {});
    const detail = await sources.readStory(1, await sources.readState());
    assert.equal(detail.resumeCommand, null);
    assert.equal(detail.record, null);
    assert.deepEqual(detail.logTail, []);
    assert.deepEqual(detail.history, []);
  });

  it('reads no log outside the dispatch directory', async () => {
    const logPath = logIn(path.join(tempRoot, 'elsewhere'), ['secret']);
    const { sources } = sourcesOver([executing(1)], {
      records: { 1: { storyId: 1, pid: 101, startedAt: STARTED, logPath } },
    });
    const detail = await sources.readStory(1, await sources.readState());
    assert.deepEqual(detail.logTail, []);
  });

  it('is null for a Story not on the board', async () => {
    const { sources } = sourcesOver([executing(1)], {});
    assert.equal(await sources.readStory(99, await sources.readState()), null);
  });
});

describe('readStory for a cloud record', () => {
  it('has no resume command: a routine-fired session is not resumable locally', async () => {
    const { sources } = sourcesOver([executing(1)], {
      records: {
        1: {
          storyId: 1,
          startedAt: STARTED,
          sessionId: 'sess-cloud',
          sessionUrl: 'https://claude.ai/code/sess-cloud',
        },
      },
    });
    const detail = await sources.readStory(1, await sources.readState());
    assert.equal(detail.resumeCommand, null);
    assert.equal(detail.record.sessionUrl, 'https://claude.ai/code/sess-cloud');
  });
});

describe('readConnections accounts (AC-1, AC-2, AC-3)', () => {
  const STATUS = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'dev@example.test',
    orgId: 'org-uuid-secret',
    orgName: 'Example Org',
    subscriptionType: 'max',
    configDirectory: 'config-dir-value',
  };

  function connectionsSources(clock) {
    const calls = [];
    const runner = async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'gh') return { status: 0, stdout: 'octocat\n', stderr: '' };
      const json = args[0] === 'auth';
      return {
        status: 0,
        stdout: json ? JSON.stringify(STATUS) : '2.1.300',
        stderr: '',
      };
    };
    const config = {
      delivery: {
        environments: {
          local: { target: 'local' },
          cloud: {
            target: 'claude-cloud',
            routine: 'trig_1',
            tokenEnv: 'CLOUD_TOKEN',
          },
        },
      },
    };
    const sources = createSources({
      cwd: 'project-root',
      env: { GITHUB_TOKEN: SENTINEL },
      runner,
      now: () => clock.at,
      readJson: () => null,
      resolveConfigImpl: () => config,
    });
    return { sources, calls };
  }

  it('reports the login, the whitelisted account and each cloud routine', async () => {
    const { sources } = connectionsSources({ at: 0 });
    const report = await sources.readConnections();
    assert.deepEqual(report.github, {
      ok: true,
      source: 'environment',
      login: 'octocat',
    });
    assert.deepEqual(report.claude, {
      ok: true,
      account: {
        email: 'dev@example.test',
        orgName: 'Example Org',
        subscriptionType: 'max',
        authMethod: 'claude.ai',
      },
    });
    assert.deepEqual(
      report.environments.map((e) => [e.name, e.online, e.reason, e.routine]),
      [
        ['local', true, null, null],
        ['cloud', false, 'cloud token not set', 'trig_1'],
      ],
    );
    const text = JSON.stringify(report);
    for (const dropped of ['org-uuid-secret', 'config-dir-value', SENTINEL]) {
      assert.equal(text.includes(dropped), false, dropped);
    }
  });

  it('probes the accounts at most once per 60 s across requests', async () => {
    const clock = { at: 0 };
    const { sources, calls } = connectionsSources(clock);
    const accountProbes = () =>
      calls.filter((c) => c.startsWith('gh api') || c.includes('auth status'))
        .length;
    await sources.readConnections();
    clock.at = 30_000;
    await sources.readConnections();
    assert.equal(accountProbes(), 2);
    clock.at = 60_000;
    await sources.readConnections();
    assert.equal(accountProbes(), 4);
  });
});

describe('launch options', () => {
  const delivery = {
    dispatchModels: ['fable'],
    environments: { local: { target: 'local', model: 'sonnet' } },
  };
  const story = (id, labels, extra = {}) => ({
    id,
    labels: ['type::story', ...labels],
    ...extra,
  });

  it('AC-11: the detail resolves model and effort with their source', async () => {
    const { sources } = sourcesOver(
      [
        story(1, ['agent::executing', 'env::local', 'effort::max']),
        story(2, ['agent::ready']),
        story(3, ['agent::ready', 'model::nope']),
      ],
      { delivery },
    );
    const state = await sources.readState();
    assert.deepEqual((await sources.readStory(1, state)).launchOptions, {
      model: { value: 'sonnet', source: 'environment' },
      effort: { value: 'max', source: 'override' },
    });
    assert.deepEqual((await sources.readStory(2, state)).launchOptions, {
      model: { value: null, source: 'environment' },
      effort: { value: null, source: 'environment' },
    });
    assert.match(
      (await sources.readStory(3, state)).launchOptions.invalid,
      /model::nope/,
    );
  });

  it('AC-9: lists the launch choices from the config', () => {
    const { sources } = sourcesOver([], { delivery });
    assert.deepEqual(sources.launchChoices(), {
      models: ['opus', 'sonnet', 'haiku', 'fable'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('AC-9: one label write adds the chosen labels, minting them, and removes every other override', async () => {
    const { sources, board } = sourcesOver(
      [story(1, ['agent::ready', 'model::opus', 'effort::low', 'effort::max'])],
      { delivery },
    );
    const result = await sources.setLaunchOptions({
      storyId: 1,
      model: 'fable',
      effort: 'max',
    });
    assert.deepEqual(result, {
      ok: true,
      storyId: 1,
      model: 'fable',
      effort: 'max',
    });
    assert.deepEqual(board.writes, [
      { ensureLabels: ['model::fable', 'effort::max'] },
      {
        id: 1,
        mutation: {
          labels: {
            add: ['model::fable', 'effort::max'],
            remove: ['model::opus', 'effort::low'],
          },
        },
      },
    ]);
  });

  it('AC-9: null clears an override without minting anything', async () => {
    const { sources, board } = sourcesOver(
      [story(1, ['agent::ready', 'model::opus'])],
      { delivery },
    );
    await sources.setLaunchOptions({ storyId: 1, model: null, effort: null });
    assert.deepEqual(board.writes, [
      { id: 1, mutation: { labels: { add: [], remove: ['model::opus'] } } },
    ]);
    assert.deepEqual(board.store.get(1).labels, [
      'type::story',
      'agent::ready',
    ]);
  });

  it('AC-9: refuses a closed ticket or an Epic and writes nothing', async () => {
    const { sources, board } = sourcesOver(
      [
        story(1, ['agent::done'], { state: 'closed' }),
        { id: 2, labels: ['type::epic'] },
      ],
      { delivery },
    );
    for (const storyId of [1, 2]) {
      assert.deepEqual(
        await sources.setLaunchOptions({
          storyId,
          model: 'opus',
          effort: null,
        }),
        { ok: false, reason: 'not-a-story' },
      );
    }
    assert.deepEqual(board.writes, []);
  });
});
