/**
 * `github.notifications.blockedCommand`: run once when a Story enters
 * `agent::blocked`, never able to break the transition it observes.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { Logger } from '../../../.agents/scripts/lib/Logger.js';
import { dispatchBlockedCommand } from '../../../.agents/scripts/lib/notifications/blocked-command.js';
import {
  STATE_LABELS,
  transitionTicketState,
} from '../../../.agents/scripts/lib/orchestration/ticketing.js';
import { buildWebhookSafeTestEnv } from '../../../.agents/scripts/lib/test-env.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const ORIG_WEBHOOK_ENV = process.env.NOTIFICATION_WEBHOOK_URL;
before(() => {
  delete process.env.NOTIFICATION_WEBHOOK_URL;
});
after(() => {
  if (ORIG_WEBHOOK_ENV !== undefined) {
    process.env.NOTIFICATION_WEBHOOK_URL = ORIG_WEBHOOK_ENV;
  }
});

const noopColumnSync = () => ({ sync: async () => ({ status: 'synced' }) });

let tempRoot;
let warnings;
let originalWarn;

beforeEach(async () => {
  tempRoot = await makeTempDir('blocked-command-');
  warnings = [];
  originalWarn = Logger.warn;
  Logger.warn = (msg) => warnings.push(String(msg));
});

afterEach(async () => {
  Logger.warn = originalWarn;
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function configWith(blockedCommand) {
  return {
    project: { paths: { tempRoot } },
    github: {
      owner: 'acme',
      repo: 'widgets',
      notifications: {
        commentEvents: [],
        webhookEvents: [],
        ...(blockedCommand ? { blockedCommand } : {}),
      },
    },
  };
}

function fakeProvider(labels, { failUpdate = false } = {}) {
  const updates = [];
  return {
    updates,
    async getTicket(id) {
      return { id, title: 'fixture', labels: [...labels], body: '' };
    },
    async updateTicket(id, mutations) {
      if (failUpdate) throw new Error('label write refused');
      updates.push({ id, mutations });
    },
  };
}

function recordingRunner(result = { status: 0, stderr: '' }) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, run };
}

async function block(labels, { command, runner, newState, failUpdate } = {}) {
  const provider = fakeProvider(labels, { failUpdate });
  const result = await transitionTicketState(
    provider,
    42,
    newState ?? STATE_LABELS.BLOCKED,
    {
      config: configWith(command),
      cascade: false,
      _makeColumnSync: noopColumnSync,
      _runBlockedCommand: runner.run,
    },
  );
  return { provider, result };
}

const COMMAND = { cmd: 'notify-me', args: ['--story', '{story}', 'x{story}y'] };

describe('blockedCommand — when it runs', () => {
  it('runs once with {story} replaced after the label change', async () => {
    const runner = recordingRunner();
    const { provider } = await block(['agent::executing', 'type::story'], {
      command: COMMAND,
      runner,
    });
    assert.equal(provider.updates.length, 1);
    assert.deepEqual(runner.calls, [
      { cmd: 'notify-me', args: ['--story', '42', 'x42y'] },
    ]);
    assert.deepEqual(warnings, []);
  });

  it('does not run when the label change fails', async () => {
    const runner = recordingRunner();
    await assert.rejects(
      block(['agent::executing', 'type::story'], {
        command: COMMAND,
        runner,
        failUpdate: true,
      }),
      /label write refused/,
    );
    assert.equal(runner.calls.length, 0);
  });

  it('does not run when the key is unset', async () => {
    const runner = recordingRunner();
    await block(['agent::executing', 'type::story'], { runner });
    assert.equal(runner.calls.length, 0);
  });

  it('does not run for a ticket that is not a Story', async () => {
    const runner = recordingRunner();
    await block(['agent::executing', 'type::epic'], {
      command: COMMAND,
      runner,
    });
    assert.equal(runner.calls.length, 0);
  });

  it('does not run for any other state', async () => {
    const runner = recordingRunner();
    await block(['agent::ready', 'type::story'], {
      command: COMMAND,
      runner,
      newState: STATE_LABELS.EXECUTING,
    });
    assert.equal(runner.calls.length, 0);
  });

  it('does not run when the Story was already blocked', async () => {
    const runner = recordingRunner();
    await block(['agent::blocked', 'type::story'], {
      command: COMMAND,
      runner,
    });
    assert.equal(runner.calls.length, 0);
  });
});

describe('blockedCommand — failures warn once and leave the result', () => {
  const cases = [
    [
      'a non-zero exit',
      { status: 3, stderr: 'boom\nline two' },
      /status=3\): boom line two/,
    ],
    [
      'a timeout',
      { status: null, stderr: 'Command failed: timed out' },
      /status=null\)/,
    ],
    [
      'a missing binary',
      { status: null, stderr: 'spawn notify-me ENOENT' },
      /ENOENT/,
    ],
    ['a runner that throws', new Error('spawn exploded'), /spawn exploded/],
  ];
  for (const [label, outcome, pattern] of cases) {
    it(`${label} logs one warning`, async () => {
      const runner = recordingRunner(outcome);
      const { result, provider } = await block(
        ['agent::executing', 'type::story'],
        { command: COMMAND, runner },
      );
      assert.deepEqual(result, { boardSync: { status: 'synced' } });
      assert.equal(provider.updates.length, 1);
      const own = warnings.filter((w) => w.includes('blocked command'));
      assert.equal(own.length, 1, JSON.stringify(warnings));
      assert.match(own[0], pattern);
    });
  }
});

describe('dispatchBlockedCommand — the real spawn', () => {
  const realRun = (cmd, args, extra = {}) =>
    dispatchBlockedCommand({
      ticketId: 7,
      opts: { config: configWith({ cmd, args }) },
      spawnOpts: { env: {}, ...extra },
    });

  it('passes shell characters through as written (no shell)', async () => {
    const hostile = '$(echo pwned); `id` | cat > out && $HOME * ?';
    const out = path.join(tempRoot, 'arg.txt');
    await realRun(process.execPath, [
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
      out,
      `${hostile} #{story}`,
    ]);
    assert.equal(await fs.readFile(out, 'utf8'), `${hostile} #7`);
    assert.deepEqual(warnings, []);
  });

  it('warns once on a missing binary', async () => {
    await realRun(path.join(tempRoot, 'no-such-binary'), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /status=null\).*ENOENT/);
  });

  it('warns once on a timeout', async () => {
    await realRun(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      timeoutMs: 300,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /status=null\)/);
  });

  it('spawns nothing under the test runner env scrub', async () => {
    const out = path.join(tempRoot, 'never.txt');
    await realRun(
      process.execPath,
      ['-e', 'require("node:fs").writeFileSync(process.argv[1], "x")', out],
      { env: buildWebhookSafeTestEnv({ PATH: process.env.PATH }) },
    );
    await assert.rejects(fs.access(out));
    assert.deepEqual(warnings, []);
  });
});
