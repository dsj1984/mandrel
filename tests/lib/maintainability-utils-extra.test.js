import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { scanDirectory } from '../../.agents/scripts/lib/maintainability-utils.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  resolveTsTranspilerVersion,
  transpileIfNeeded,
} from '../../.agents/scripts/lib/transpile.js';

let tmp;
beforeEach(() => {
  tmp = makeTempDir('mi_extra_');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('transpileIfNeeded', () => {
  it('returns source unchanged for plain JavaScript paths', () => {
    const src = 'export const x = 1;';
    assert.equal(transpileIfNeeded('a.js', src), src);
    assert.equal(transpileIfNeeded('a.mjs', src), src);
    assert.equal(transpileIfNeeded('a.cjs', src), src);
  });

  it('transpiles TypeScript to JavaScript that escomplex can parse', () => {
    const src = 'export function f(x: number): number { return x + 1; }';
    const out = transpileIfNeeded('a.ts', src);
    assert.notEqual(out, null);
    assert.equal(out.includes(': number'), false);
    assert.match(out, /function f/);
  });

  it('returns null on malformed TypeScript input', () => {
    // ts.transpileModule is permissive and rarely fails outright; instead,
    // pass a token that ts can parse but the inner try shape still emits.
    // To force a real null we use the alternate path: call with a value the
    // TS API rejects (non-string `source`). The function awaits a string,
    // so passing an object triggers the inner catch.
    const out = transpileIfNeeded('a.ts', /** @type {any} */ (12345));
    assert.equal(out, null);
  });
});

describe('resolveTsTranspilerVersion', () => {
  it('returns a non-empty semver string when typescript is resolvable', () => {
    const v = resolveTsTranspilerVersion();
    assert.equal(typeof v, 'string');
    assert.notEqual(v, '');
    // Either a real version like "5.9.3" or the sentinel "0.0.0".
    assert.match(v, /^\d+\.\d+\.\d+/);
  });
});

describe('scanDirectory — defensive', () => {
  it('returns an empty list when the target directory does not exist', () => {
    const out = scanDirectory(path.join(tmp, 'missing'));
    assert.deepEqual(out, []);
  });

  it('rethrows non-ENOENT readdir failures', () => {
    // Pass a known-file-not-directory path to provoke ENOTDIR (or EISFILE
    // depending on platform) — readdir on a regular file throws code that
    // is NOT ENOENT, exercising the rethrow branch.
    const filePath = path.join(tmp, 'file-not-dir.js');
    fs.writeFileSync(filePath, '');
    assert.throws(() => scanDirectory(filePath));
  });

  it('skips a subdirectory that vanishes mid-walk', (t) => {
    const gone = path.join(tmp, 'gone');
    fs.mkdirSync(gone);
    fs.writeFileSync(path.join(gone, 'lost.js'), '');
    fs.writeFileSync(path.join(tmp, 'kept.js'), '');
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      const entries = readdirSync(dir, options);
      if (dir === tmp) fs.rmSync(gone, { recursive: true });
      return entries;
    });
    assert.deepEqual(scanDirectory(tmp), [path.join(tmp, 'kept.js')]);
  });

  it('appends a walk too large to spread into push, in place', (t) => {
    const isFile = () => true;
    const isDirectory = () => false;
    const entries = Array.from({ length: 200_000 }, (_, i) => ({
      name: `f${i}.js`,
      isFile,
      isDirectory,
    }));
    t.mock.method(fs, 'readdirSync', () => entries);
    const acc = ['seed.js'];
    assert.equal(scanDirectory(tmp, acc), acc);
    assert.equal(acc.length, 200_001);
  });
});
