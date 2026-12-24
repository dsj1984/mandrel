import assert from 'node:assert/strict';
import test from 'node:test';

import { probeClaudeCli } from '../../../../.agents/scripts/lib/orchestration/review-providers/claude-cli.js';

test('probeClaudeCli: only a zero exit of `claude --version` counts as present', () => {
  const calls = [];
  const probe = (result) =>
    probeClaudeCli({
      spawnFn: (...args) => {
        calls.push(args);
        return result;
      },
    });
  assert.equal(probe({ status: 0 }), true);
  assert.equal(probe({ status: 1 }), false);
  assert.equal(probe({ status: null }), false, 'timed out');
  assert.equal(probe(undefined), false);
  const [file, args, options] = calls[0];
  assert.deepEqual([file, args], ['claude', ['--version']]);
  assert.ok(options.timeout > 0);
});

test('probeClaudeCli: a spawn that throws reads as absent', () => {
  const spawnFn = () => {
    throw new Error('ENOENT');
  };
  assert.equal(probeClaudeCli({ spawnFn }), false);
});
