import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  isObject,
  readJsonOrNull,
} from '../../.agents/scripts/lib/json-utils.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

// ---------------------------------------------------------------------------
// json-utils.test.js — pin the shared JSON-shape helpers extracted in
// Story #2464. Three callers previously shipped byte-equivalent copies:
//
//   - lib/observability/baseline-refresh-rate.js       (isObject)
//   - lib/observability/perf-aggregator.js             (isObject)
//   - lib/signals/schema.js                            (isObject)
// ---------------------------------------------------------------------------

describe('isObject()', () => {
  it('returns true for plain objects', () => {
    assert.equal(isObject({}), true);
    assert.equal(isObject({ a: 1 }), true);
    assert.equal(isObject(Object.create(null)), true);
  });

  it('returns false for arrays', () => {
    assert.equal(isObject([]), false);
    assert.equal(isObject([1, 2]), false);
  });

  it('returns false for null', () => {
    assert.equal(isObject(null), false);
  });

  it('returns false for primitives', () => {
    assert.equal(isObject(undefined), false);
    assert.equal(isObject(0), false);
    assert.equal(isObject('s'), false);
    assert.equal(isObject(true), false);
  });
});

describe('readJsonOrNull()', () => {
  const fsWith = (files) => ({
    readFileSync: (file) => {
      if (!(file in files)) throw new Error(`ENOENT: ${file}`);
      return files[file];
    },
  });

  it('parses a present file', () => {
    assert.deepEqual(
      readJsonOrNull('/a.json', fsWith({ '/a.json': '{"a":1}' })),
      {
        a: 1,
      },
    );
  });

  it('returns null for a missing file', () => {
    assert.equal(readJsonOrNull('/missing.json', fsWith({})), null);
  });

  it('returns null for an unparsable file', () => {
    assert.equal(
      readJsonOrNull('/bad.json', fsWith({ '/bad.json': '{' })),
      null,
    );
  });

  it('reads through node:fs by default', () => {
    const dir = makeTempDir('mandrel-read-json-');
    try {
      const file = path.join(dir, 'present.json');
      fs.writeFileSync(file, '{"a":1}');
      assert.deepEqual(readJsonOrNull(file), { a: 1 });
      assert.equal(readJsonOrNull(path.join(dir, 'missing.json')), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
