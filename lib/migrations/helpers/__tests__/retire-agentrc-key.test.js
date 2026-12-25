/**
 * Unit tests for the `.agentrc` helpers the retired-key list and the
 * registered steps share. All tests drive an in-memory fake fs
 * (testing-standards § Unit) — no real filesystem I/O.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  AGENTRC_FILENAMES,
  hasKey,
  readAgentrcConfig,
  stripKey,
  writeAgentrcConfig,
} from '../retire-agentrc-key.js';

const PROJECT_ROOT = path.join(path.sep, 'consumer');
const BASE = '.agentrc.json';
const BASE_PATH = path.join(PROJECT_ROOT, BASE);
const ctx = { projectRoot: PROJECT_ROOT };

/** @param {Record<string, string>} [initial] file text by absolute path. */
function makeFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    readFileSync(filePath) {
      if (!files.has(filePath)) {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), {
          code: 'ENOENT',
        });
      }
      return files.get(filePath);
    },
    writeFileSync(filePath, contents) {
      files.set(filePath, contents);
    },
  };
}

/** `config` once `key` is stripped from it. */
function stripped(config, key) {
  stripKey(config, key);
  return config;
}

describe('the config files', () => {
  it('covers the committed file and the local overlay, in that order', () => {
    assert.deepEqual(AGENTRC_FILENAMES, [BASE, '.agentrc.local.json']);
  });

  it('looks under the project root, else under the cwd', () => {
    const fs = makeFs({
      [BASE_PATH]: '{"at":"root"}',
      [path.join(process.cwd(), BASE)]: '{"at":"cwd"}',
    });
    assert.deepEqual(readAgentrcConfig(ctx, BASE, fs), { at: 'root' });
    assert.deepEqual(readAgentrcConfig(undefined, BASE, fs), { at: 'cwd' });
  });

  it('reads a parsed config, and null for an absent or unparseable file', () => {
    const read = (files) => readAgentrcConfig(ctx, BASE, makeFs(files));
    assert.deepEqual(read({ [BASE_PATH]: '{"planning":{}}' }), {
      planning: {},
    });
    assert.equal(read({}), null);
    assert.equal(read({ [BASE_PATH]: '{ broken' }), null);
  });

  it('writes trailing-newline-terminated pretty JSON', () => {
    const fs = makeFs();
    writeAgentrcConfig(ctx, BASE, { planning: { kept: 1 } }, fs);
    assert.equal(
      fs.files.get(BASE_PATH),
      '{\n  "planning": {\n    "kept": 1\n  }\n}\n',
    );
  });
});

describe('hasKey', () => {
  const PATH = ['planning', 'complexityGate', 'retired'];

  it('is true when the key is set, whatever its value', () => {
    for (const value of [1, null, false, {}]) {
      const config = { planning: { complexityGate: { retired: value } } };
      assert.equal(hasKey(config, PATH), true);
    }
  });

  it('is false for a clean config, an absent block and no config at all', () => {
    const clean = { planning: { complexityGate: { enabled: true } } };
    assert.equal(hasKey(clean, PATH), false);
    assert.equal(hasKey({ project: { commands: {} } }, PATH), false);
    assert.equal(hasKey(null, PATH), false);
  });

  it('is false when a path segment holds a non-object', () => {
    assert.equal(hasKey({ planning: { complexityGate: 7 } }, PATH), false);
  });

  it('is false for an inherited property', () => {
    assert.equal(hasKey({ planning: {} }, ['planning', 'toString']), false);
  });
});

describe('stripKey', () => {
  it('without a prune depth leaves the emptied container in place', () => {
    assert.deepEqual(
      stripped(
        { project: { commands: { retired: 'x' } } },
        { path: ['project', 'commands', 'retired'] },
      ),
      { project: { commands: {} } },
    );
  });

  it('pruneDepth 1 removes the emptied parent but stops there', () => {
    assert.deepEqual(
      stripped(
        { delivery: { quality: { guardrails: { retired: 1 } } } },
        {
          path: ['delivery', 'quality', 'guardrails', 'retired'],
          pruneDepth: 1,
        },
      ),
      { delivery: { quality: {} } },
    );
  });

  it('pruneDepth 2 removes two emptied ancestors', () => {
    assert.deepEqual(
      stripped(
        { planning: { complexityGate: { retired: 1 } }, project: {} },
        { path: ['planning', 'complexityGate', 'retired'], pruneDepth: 2 },
      ),
      { project: {} },
    );
  });

  it('stops pruning at the first ancestor that still has siblings', () => {
    assert.deepEqual(
      stripped(
        { planning: { complexityGate: { retired: 1 }, kept: ['x'] } },
        { path: ['planning', 'complexityGate', 'retired'], pruneDepth: 2 },
      ),
      { planning: { kept: ['x'] } },
    );
  });

  it('never prunes past the top level of the file', () => {
    assert.deepEqual(
      stripped({ retired: 1 }, { path: ['retired'], pruneDepth: 5 }),
      {},
    );
  });

  it('preserves sibling keys next to the retired one', () => {
    assert.deepEqual(
      stripped(
        { planning: { complexityGate: { retired: 1, enabled: true } } },
        { path: ['planning', 'complexityGate', 'retired'], pruneDepth: 2 },
      ),
      { planning: { complexityGate: { enabled: true } } },
    );
  });

  it('changes nothing when the block is absent', () => {
    const key = { path: ['planning', 'complexityGate', 'retired'] };
    assert.deepEqual(stripped({ project: {} }, key), { project: {} });
    assert.doesNotThrow(() => stripKey(null, key));
  });
});
