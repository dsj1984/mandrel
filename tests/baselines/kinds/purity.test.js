import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';

import * as bundleSize from '../../../.agents/scripts/lib/baselines/kinds/bundle-size.js';
import * as coverage from '../../../.agents/scripts/lib/baselines/kinds/coverage.js';
import * as crap from '../../../.agents/scripts/lib/baselines/kinds/crap.js';
import * as duplication from '../../../.agents/scripts/lib/baselines/kinds/duplication.js';
import * as maintainability from '../../../.agents/scripts/lib/baselines/kinds/maintainability.js';
import * as mutation from '../../../.agents/scripts/lib/baselines/kinds/mutation.js';

const KINDS = [
  { name: 'bundle-size', mod: bundleSize, sample: bundleSizeSample() },
  { name: 'coverage', mod: coverage, sample: coverageSample() },
  { name: 'crap', mod: crap, sample: crapSample() },
  {
    name: 'maintainability',
    mod: maintainability,
    sample: maintainabilitySample(),
  },
  { name: 'mutation', mod: mutation, sample: mutationSample() },
  { name: 'duplication', mod: duplication, sample: duplicationSample() },
];

function duplicationSample() {
  return {
    head: {
      rows: [
        {
          path: 'src/a.js',
          duplicatedLines: 12,
          totalLines: 100,
          percentage: 12,
        },
      ],
    },
    base: {
      rows: [
        {
          path: 'src/a.js',
          duplicatedLines: 8,
          totalLines: 100,
          percentage: 8,
        },
      ],
    },
  };
}

function bundleSizeSample() {
  return {
    head: { rows: [{ bundle: 'main', rawKb: 200, gzippedKb: 80 }] },
    base: { rows: [{ bundle: 'main', rawKb: 180, gzippedKb: 70 }] },
  };
}
function coverageSample() {
  return {
    head: {
      rows: [{ path: 'src/a.js', lines: 80, branches: 70, functions: 90 }],
    },
    base: {
      rows: [{ path: 'src/a.js', lines: 90, branches: 80, functions: 95 }],
    },
  };
}
function crapSample() {
  return {
    head: {
      rows: [{ path: 'src/a.js', method: 'foo', startLine: 1, crap: 12 }],
    },
    base: {
      rows: [{ path: 'src/a.js', method: 'foo', startLine: 1, crap: 8 }],
    },
  };
}
function maintainabilitySample() {
  return {
    head: { rows: [{ path: 'src/a.js', mi: 60 }] },
    base: { rows: [{ path: 'src/a.js', mi: 80 }] },
  };
}
function mutationSample() {
  return {
    head: { rows: [{ path: 'src/a.js', score: 70, killed: 7, survived: 3 }] },
    base: { rows: [{ path: 'src/a.js', score: 85, killed: 8, survived: 2 }] },
  };
}

function patchNamespace(ns, label) {
  const original = new Map();
  for (const key of Object.keys(ns)) {
    let value;
    try {
      value = ns[key];
    } catch {
      continue;
    }
    if (typeof value !== 'function') continue;
    original.set(key, value);
    try {
      ns[key] = function purityTrap(..._args) {
        throw new Error(
          `[purity] kind module called ${label}.${key}() — compare(head, base) MUST be pure (no I/O, no child processes, no process control)`,
        );
      };
    } catch {
      // Some namespaces have read-only members — skip them. The throw on
      // access still fires for any member we successfully replaced.
    }
  }
  return () => {
    for (const [key, value] of original) {
      try {
        ns[key] = value;
      } catch {
        // best-effort restore
      }
    }
  };
}

describe('per-kind compare(head, base) purity (Task #1967)', () => {
  let restoreFs;
  let restoreFsPromises;
  let restoreChildProcess;
  let originalExit;

  beforeEach(() => {
    restoreFs = patchNamespace(fs, 'fs');
    restoreFsPromises = patchNamespace(fsPromises, 'fs/promises');
    restoreChildProcess = patchNamespace(child_process, 'child_process');
    originalExit = process.exit;
    process.exit = function purityExitTrap(code) {
      throw new Error(
        `[purity] kind module called process.exit(${code}) — compare(head, base) MUST be pure (no process control)`,
      );
    };
  });

  afterEach(() => {
    restoreFs();
    restoreFsPromises();
    restoreChildProcess();
    process.exit = originalExit;
  });

  for (const { name, mod, sample } of KINDS) {
    it(`${name}: compare runs without touching fs, child_process, or process.exit`, () => {
      assert.equal(
        typeof mod.compare,
        'function',
        `kinds/${name} must export a compare(head, base) function`,
      );
      // The call itself is the assertion — any I/O or process.exit attempt
      // will throw inside the patched namespace and fail the test.
      const out = mod.compare(sample.head, sample.base);
      assert.ok(
        out &&
          Array.isArray(out.regressions) &&
          Array.isArray(out.improvements) &&
          Array.isArray(out.unchanged),
        `kinds/${name}.compare must return { regressions, improvements, unchanged }`,
      );
    });
  }

  it('every kind module declines to import the friction emitter', async () => {
    // Source-text scan for the negative AC: no kind module wires the
    // friction emitter into its import graph. Friction emission belongs to
    // the dispatcher, not the per-kind primitives.
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const path = await import('node:path');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const kindsDir = path.resolve(
      here,
      '../../../.agents/scripts/lib/baselines/kinds',
    );
    for (const { name } of KINDS) {
      const filename = `${name}.js`;
      const src = await readFile(path.join(kindsDir, filename), 'utf-8');
      assert.ok(
        !/from\s+['"][^'"]*gates\/friction(?:\.js)?['"]/.test(src),
        `kinds/${filename} must not import the friction emitter`,
      );
    }
  });
});
