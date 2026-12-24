/**
 * Unit tests for the sanctioned label-mutation CLI's decision body,
 * `runUpdateTicketState`: argument validation, the remove-label-only path
 * and the state(+remove-label) path, each against an injected provider and
 * transition — no GitHub call is made.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { setLevel } from '../../.agents/scripts/lib/Logger.js';
import { transitionTicketState } from '../../.agents/scripts/lib/orchestration/ticketing.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runUpdateTicketState } from '../../.agents/scripts/update-ticket-state.js';

const SCRIPT = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '.agents',
  'scripts',
  'update-ticket-state.js',
);

function fakeProvider() {
  const updates = [];
  return {
    updates,
    updateTicket: async (id, patch) => {
      updates.push([id, patch]);
    },
  };
}

function fakeTransition() {
  const calls = [];
  const transition = async (provider, id, state, opts) => {
    calls.push([provider, id, state, opts]);
  };
  return { calls, transition };
}

/** Injected so the run never resolves the checkout's own `.agentrc.json`. */
const config = { project: { paths: { tempRoot: '/fixture/temp' } } };

describe('runUpdateTicketState — argument validation', () => {
  beforeEach(() => setLevel('silent'));
  afterEach(() => setLevel(null));

  for (const [label, argv] of [
    ['a missing --ticket', ['--state', 'agent::ready']],
    ['a non-numeric --ticket', ['--ticket', 'abc', '--state', 'agent::ready']],
    ['neither --state nor --remove-label', ['--ticket', '42']],
  ]) {
    it(`rejects ${label} before touching the provider`, async () => {
      const provider = fakeProvider();
      const { calls, transition } = fakeTransition();

      await assert.rejects(
        runUpdateTicketState({ argv, provider, transition, config }),
        /Usage: node update-ticket-state\.js --ticket <id>/,
      );
      assert.deepEqual(provider.updates, []);
      assert.deepEqual(calls, []);
    });
  }
});

describe('runUpdateTicketState — mutation paths', () => {
  beforeEach(() => setLevel('silent'));
  afterEach(() => setLevel(null));

  it('removes only the label when --remove-label is given without --state', async () => {
    const provider = fakeProvider();
    const { calls, transition } = fakeTransition();

    const res = await runUpdateTicketState({
      argv: ['--ticket', '42', '--remove-label', 'status::blocked'],
      provider,
      transition,
      config,
    });

    assert.deepEqual(calls, [], 'no state transition on the label-only path');
    assert.deepEqual(provider.updates, [
      [42, { labels: { remove: ['status::blocked'] } }],
    ]);
    assert.deepEqual(res, {
      ticketId: 42,
      state: null,
      removedLabel: 'status::blocked',
    });
  });

  it('transitions the state alone, threading the resolved config, when only --state is given', async () => {
    const provider = fakeProvider();
    const { calls, transition } = fakeTransition();

    const res = await runUpdateTicketState({
      argv: ['--ticket', '7', '--state', 'agent::executing'],
      provider,
      transition,
      config,
    });

    assert.deepEqual(calls, [[provider, 7, 'agent::executing', { config }]]);
    assert.deepEqual(provider.updates, []);
    assert.deepEqual(res, {
      ticketId: 7,
      state: 'agent::executing',
      removedLabel: null,
    });
  });

  it('forwards --reason as block.reason only for agent::blocked', async () => {
    const { calls, transition } = fakeTransition();
    const provider = fakeProvider();
    for (const state of ['agent::blocked', 'agent::ready']) {
      await runUpdateTicketState({
        argv: ['--ticket', '7', '--state', state, '--reason', 'needs a key'],
        provider,
        transition,
        config,
      });
    }
    assert.deepEqual(calls[0][3], { config, block: { reason: 'needs a key' } });
    assert.deepEqual(calls[1][3], { config });
  });

  it('puts --reason in the blocked alert sent through the real mutator', async () => {
    const originalFetch = globalThis.fetch;
    const originalUrl = process.env.NOTIFICATION_WEBHOOK_URL;
    const posts = [];
    process.env.NOTIFICATION_WEBHOOK_URL = 'https://hooks.invalid/x';
    globalThis.fetch = async (_url, init) => {
      posts.push(JSON.parse(init.body));
      return { ok: true };
    };
    const provider = {
      getTicket: async () => ({
        id: 7,
        title: 'A Story',
        labels: ['agent::executing', 'type::story'],
        body: '',
      }),
      updateTicket: async () => {},
      postComment: async () => {
        throw new Error('the alert must not comment');
      },
    };
    try {
      await runUpdateTicketState({
        argv: [
          '--ticket',
          '7',
          '--state',
          'agent::blocked',
          '--reason',
          'needs a key',
        ],
        provider,
        transition: (p, id, state, opts) =>
          transitionTicketState(p, id, state, {
            ...opts,
            cascade: false,
            _makeColumnSync: () => ({
              sync: async () => ({ status: 'synced' }),
            }),
          }),
        config: {
          project: { paths: { tempRoot: makeTempDir('uts-reason-') } },
          github: {
            owner: 'acme',
            repo: 'widgets',
            notifications: { webhookEvents: ['state-transition'] },
          },
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalUrl === undefined)
        delete process.env.NOTIFICATION_WEBHOOK_URL;
      else process.env.NOTIFICATION_WEBHOOK_URL = originalUrl;
    }
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /reason: needs a key/);
  });

  it('transitions the state, then removes the secondary label', async () => {
    const order = [];
    const provider = {
      updateTicket: async (id, patch) => {
        order.push(['update', id, patch]);
      },
    };
    const transition = async (_p, id, state) => {
      order.push(['transition', id, state]);
    };

    await runUpdateTicketState({
      argv: [
        '--ticket',
        '9',
        '--state',
        'agent::ready',
        '--remove-label',
        'status::blocked',
      ],
      provider,
      transition,
      config,
    });

    assert.deepEqual(order, [
      ['transition', 9, 'agent::ready'],
      ['update', 9, { labels: { remove: ['status::blocked'] } }],
    ]);
  });

  it('propagates a transition failure', async () => {
    const provider = fakeProvider();

    await assert.rejects(
      runUpdateTicketState({
        argv: ['--ticket', '9', '--state', 'agent::done'],
        provider,
        config,
        transition: async () => {
          throw new Error('rate limited');
        },
      }),
      /rate limited/,
    );
    assert.deepEqual(provider.updates, []);
  });
});

describe('update-ticket-state CLI entry', () => {
  it('--help prints the usage block without running the work path', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--help'], {
      encoding: 'utf8',
    });

    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.stdout,
      /^Usage: node \.agents\/scripts\/update-ticket-state\.js /m,
    );
  });

  it('exits non-zero with the usage error on invalid argv', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--ticket', 'x'], {
      encoding: 'utf8',
    });

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Usage: node update-ticket-state\.js/);
  });

  it('a used-up GitHub limit prints one line naming the reset, no stack, and exits 79', {
    skip: process.platform === 'win32' && 'a POSIX fake gh',
  }, () => {
    const cwd = makeTempDir('ticket-state-limit-');
    const calls = path.join(cwd, 'calls.log');
    const resetSeconds = Math.floor(Date.now() / 1000) + 1800;
    const limits = JSON.stringify({
      resources: { core: { remaining: 0, reset: resetSeconds } },
    });
    fs.writeFileSync(
      path.join(cwd, '.agentrc.json'),
      JSON.stringify({
        project: {
          baseBranch: 'main',
          paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        },
        github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, 'gh'),
      `#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in
  *rate_limit*) echo '${limits}' ;;
  *) echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );

    const run = spawnSync(
      process.execPath,
      [SCRIPT, '--ticket', '42', '--remove-label', 'x'],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${cwd}${path.delimiter}${process.env.PATH}`,
          AP_AGENTRC_CWD: cwd,
          MANDREL_TEST_TEMP_ROOT: cwd,
          GH_TOKEN: 'fake',
        },
      },
    );

    assert.equal(run.status, 79, run.stderr);
    const lines = run.stderr.trim().split('\n');
    assert.equal(lines.length, 1, run.stderr);
    assert.match(
      lines[0],
      /^\[update-ticket-state\] Fatal error: GitHub API rate limit exceeded \(core\): it resets at \d/,
    );
    const sent = fs.readFileSync(calls, 'utf8').trim().split('\n');
    assert.equal(
      sent.filter((line) => !line.includes('rate_limit')).length,
      1,
      sent.join('\n'),
    );
  });
});
