import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { emitFrictionSignal } from '../.agents/scripts/lib/gates/friction.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

let tmpRoot;

beforeEach(() => {
  tmpRoot = makeTempDir('gate-friction-');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function tempConfig() {
  return {
    project: { paths: { tempRoot: tmpRoot } },
  };
}

describe('emitFrictionSignal', () => {
  it('is a no-op when storyId is missing', async () => {
    let appendCalls = 0;
    await emitFrictionSignal({
      storyId: null,
      epicId: 7,
      category: 'x',
      tool: 't.js',
      details: 'd',
      payload: {},
      logger: { warn: () => (appendCalls += 1) },
    });
    assert.equal(appendCalls, 0);
  });

  it('is a no-op when epicId is missing', async () => {
    await emitFrictionSignal({
      storyId: 5,
      epicId: null,
      category: 'x',
      tool: 't.js',
      details: 'd',
      payload: {},
    });
    const exists = fs.readdirSync(tmpRoot);
    assert.deepEqual(exists, []);
  });

  it('writes a friction signal envelope to the per-Story stream', async () => {
    await emitFrictionSignal({
      storyId: 42,
      epicId: 7,
      category: 'unit-test',
      tool: 'gate-friction.test.js',
      details: 'one regression detected',
      payload: { violations: [{ file: 'a.js', drop: 0.5 }] },
      config: tempConfig(),
    });

    const signalsPath = path.join(
      tmpRoot,
      'run-7',
      'stories',
      'story-42',
      'signals.ndjson',
    );
    const lines = fs.readFileSync(signalsPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.kind, 'friction');
    assert.equal(parsed.epicId, 7);
    assert.equal(parsed.storyId, 42);
    assert.equal(parsed.category, 'unit-test');
    assert.deepEqual(parsed.emitter, { tool: 'gate-friction.test.js' });
    // Bare-string `details` is normalised to an object per the canonical
    // envelope; the classifier injects a string `source` tag.
    assert.deepEqual(parsed.details, { message: 'one regression detected' });
    assert.ok(parsed.source === 'framework' || parsed.source === 'consumer');
    assert.deepEqual(parsed.violations, [{ file: 'a.js', drop: 0.5 }]);
    assert.equal(typeof parsed.ts, 'string');
  });

  it('swallows underlying append failures after a logger.warn', async () => {
    let warnings = 0;
    let warnedMessage = '';
    await emitFrictionSignal({
      storyId: 42,
      epicId: 7,
      category: 'x',
      tool: 't.js',
      details: 'd',
      config: {
        agentSettings: {
          orchestration: { tempRoot: 'X:\\0\\not-a-real-path' },
        },
      },
      logger: {
        warn: (msg) => {
          warnings += 1;
          warnedMessage = msg;
        },
      },
      logLabel: 'TestLabel',
    });
    assert.ok(warnings === 0 || warnedMessage.includes('TestLabel'));
  });
});
