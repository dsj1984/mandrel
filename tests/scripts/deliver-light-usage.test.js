// A forgotten --prompt is a usage error, not an escalation: nothing was
// judged, so the gate emits no terminal envelope and records no refusal.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runGateMode } from '../../.agents/scripts/deliver-light.js';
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
