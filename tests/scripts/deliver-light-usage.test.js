// A forgotten --prompt is a usage error, not an escalation: nothing was
// judged, so the gate emits no terminal envelope and records no refusal.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createLightReceipt,
  runGateMode,
} from '../../.agents/scripts/deliver-light.js';
import { TEST_TEMP_ROOT_ENV } from '../../.agents/scripts/lib/config/temp-paths.js';
import { TERMINAL_BEGIN_MARKER } from '../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DELIVER_LIGHT = path.resolve(
  __dirname,
  '..',
  '..',
  '.agents',
  'scripts',
  'deliver-light.js',
);

describe('deliver-light.js with no --prompt', () => {
  test('exits 1 with a usage message and emits no envelope or refusal signal', () => {
    const cwd = makeTempDir('light-usage-');
    const scratchRoot = makeTempDir('light-usage-signals-');
    const result = spawnSync(
      process.execPath,
      [DELIVER_LIGHT, '--refactors', 'src/billing/x.js', '--amends', '#999998'],
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, [TEST_TEMP_ROOT_ENV]: scratchRoot },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Usage:/);
    assert.match(result.stderr, /--prompt <text> is required/);
    assert.equal(result.stdout.includes(TERMINAL_BEGIN_MARKER), false);
    assert.equal(result.stdout.trim(), '');
    assert.equal(
      existsSync(path.join(scratchRoot, 'temp', 'standalone')),
      false,
      'no refusal signal may be recorded',
    );
  });

  test('a blank prompt never reaches the gate, the terminal or the recorder', async () => {
    const reached = [];
    const spy = (name) => () => reached.push(name);
    for (const prompt of [undefined, '', '   ']) {
      await assert.rejects(
        runGateMode(
          { prompt, refactors: 'src/billing/x.js' },
          {
            emitFn: spy('emit'),
            emitTerminalFn: spy('terminal'),
            recordRefusalFn: async () => reached.push('refusal'),
            createReceiptFn: async () => reached.push('receipt'),
          },
        ),
        /--prompt <text> is required/,
      );
    }
    assert.deepEqual(reached, []);
  });
});

describe('deliver-light.js without a usable --title', () => {
  test('exits 1 saying what to pass, before the risk gate or any creation', async () => {
    for (const [title, message] of [
      [undefined, /--title <text> is required/],
      [' ', /--title <text> is required/],
      ['x'.repeat(73), /73 characters and the limit is 72/],
    ]) {
      const reached = [];
      const spy = (name) => () => reached.push(name);
      await assert.rejects(
        runGateMode(
          { title, prompt: 'fix a typo', refactors: 'src/billing/x.js' },
          {
            createProviderFn: spy('provider'),
            emitFn: spy('emit'),
            emitTerminalFn: spy('terminal'),
            recordRefusalFn: spy('refusal'),
            createReceiptFn: spy('receipt'),
          },
        ),
        message,
      );
      assert.deepEqual(reached, []);
    }
    const result = spawnSync(
      process.execPath,
      [DELIVER_LIGHT, '--prompt', 'fix a typo'],
      { cwd: makeTempDir('light-title-'), encoding: 'utf8' },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--title <text> is required/);
    assert.equal(result.stdout, '');
  });
});

describe('deliver-light.js with a retired flag', () => {
  for (const flag of ['--backstop', '--story', '--reason']) {
    test(`${flag} is an unknown option: nothing is judged or opened`, () => {
      const result = spawnSync(
        process.execPath,
        [DELIVER_LIGHT, '--prompt', 'fix a typo', flag, '1'],
        { cwd: makeTempDir('light-retired-'), encoding: 'utf8' },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`));
      assert.equal(result.stdout, '');
    });
  }
});

describe('the envelope a proceeding gate prints', () => {
  /** What `runGateMode` writes to stdout, through its own emitter. */
  async function printed(t, values) {
    const chunks = [];
    t.mock.method(process.stdout, 'write', (chunk) => chunks.push(chunk));
    try {
      await runGateMode(
        {
          title: 'fix: a typo',
          prompt: 'fix a typo',
          refactors: 'src/x.js',
          ...values,
        },
        {
          createProviderFn: () => ({}),
          resolveConfigFn: () => ({}),
          createReceiptFn: async () => ({ storyId: 7, url: 'u' }),
        },
      );
    } finally {
      t.mock.restoreAll();
    }
    return chunks.find((chunk) => String(chunk).startsWith('{'));
  }

  test('is one JSON line, or indented under --pretty, with the same content', async (t) => {
    const line = await printed(t, {});
    const pretty = await printed(t, { pretty: true });
    assert.equal(line.trimEnd().includes('\n'), false);
    assert.ok(pretty.trimEnd().includes('\n'));
    assert.deepEqual(JSON.parse(pretty), JSON.parse(line));
    const envelope = JSON.parse(line);
    assert.equal(envelope.action, 'proceed-light');
    assert.equal(envelope.storyId, 7);
    assert.match(envelope.nextCommands.init, /--story 7$/);
  });

  test('a creation that returns no id is an error, not a receipt', async () => {
    for (const created of [[], [{ id: undefined }]]) {
      await assert.rejects(
        createLightReceipt({
          provider: {},
          title: 'fix: a typo',
          prompt: 'fix a typo',
          createFn: async () => ({ created }),
        }),
        /did not return a numeric id/,
      );
    }
  });
});
