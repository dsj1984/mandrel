// A broken `.agentrc.json` stops a baseline refresh on every path that reads
// config; an absent one, or a refresh that needs none, still completes.

import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  refreshBaseline,
  resolveDefaultScorer,
} from '../../.agents/scripts/lib/baselines/refresh-service.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const BROKEN = [
  {
    name: 'malformed JSON',
    body: '{ nope',
    error: /^\[config\] Failed to parse \.agentrc\.json/,
  },
  {
    name: 'a schema-invalid file',
    body: JSON.stringify({ project: { baseBranch: 'main' } }),
    error: /^\[config\] Invalid \.agentrc\.json/,
  },
];

const COVERAGE_ROWS = [
  { path: 'src/a.js', lines: 80, branches: 80, functions: 80 },
];
const CRAP_ROWS = [{ path: 'src/a.js', method: 'fn', startLine: 1, crap: 5 }];

/** The refresh options that reach each config read. */
const CONFIG_READS = [
  {
    name: 'resolving the default scorer',
    opts: { kind: 'duplication', scopeFiles: ['src/a.js'] },
  },
  {
    name: 'deriving scope from a diff',
    opts: {
      kind: 'coverage',
      scorer: () => COVERAGE_ROWS,
      gitDiff: async () => ['src/a.js'],
    },
  },
  {
    name: 'defaulting the CRAP stamp extras',
    opts: { kind: 'crap', scorer: () => CRAP_ROWS, scopeFiles: ['src/a.js'] },
  },
];

// The resolver caches per root: every case gets its own directory.
let cwd;
let writePath;
beforeEach(() => {
  cwd = makeTempDir('mandrel-refresh-config-');
  writePath = path.join(cwd, 'baseline.json');
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

for (const { name, body, error } of BROKEN) {
  describe(`refreshBaseline over ${name}`, () => {
    beforeEach(() => {
      writeFileSync(path.join(cwd, '.agentrc.json'), body);
    });

    for (const read of CONFIG_READS) {
      it(`rejects with the config error and writes nothing when ${read.name}`, async () => {
        await assert.rejects(
          refreshBaseline({ ...read.opts, writePath, cwd }),
          (err) => error.test(err.message),
        );
        assert.equal(existsSync(writePath), false);
      });
    }

    it('throws from the exported default-scorer resolver', () => {
      assert.throws(
        () => resolveDefaultScorer('duplication', { cwd }),
        (err) => error.test(err.message),
      );
    });

    it('builds the default scorer from a pre-resolved quality block without reading config', () => {
      const scorer = resolveDefaultScorer('duplication', {
        cwd,
        quality: {},
      });
      assert.equal(typeof scorer, 'function');
    });

    for (const scope of [{ fullScope: true }, { scopeFiles: ['src/a.js'] }]) {
      it(`completes with an injected scorer and extras over ${JSON.stringify(scope)}: it reads no config`, async () => {
        const result = await refreshBaseline({
          kind: 'crap',
          scorer: () => CRAP_ROWS,
          extrasContext: { cwd },
          writePath,
          cwd,
          ...scope,
        });
        assert.equal(result.wrote, true);
        assert.equal(existsSync(writePath), true);
      });
    }
  });
}

describe('refreshBaseline with no .agentrc.json', () => {
  for (const read of CONFIG_READS) {
    it(`completes on built-in defaults when ${read.name}`, async () => {
      const result = await refreshBaseline({ ...read.opts, writePath, cwd });
      assert.equal(result.wrote, true);
      assert.equal(existsSync(writePath), true);
    });
  }

  it('resolves a default scorer', () => {
    assert.equal(
      typeof resolveDefaultScorer('duplication', { cwd }),
      'function',
    );
  });
});
