import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readJsonBaseline } from '../.agents/scripts/lib/gates/baseline-store.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

let tmpRoot;

beforeEach(() => {
  tmpRoot = makeTempDir('baseline-store-');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("readJsonBaseline — the ratchet gates' lenient loader (Story #5686)", () => {
  const write = (name, body) => {
    const file = path.join(tmpRoot, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('returns the parsed object for a well-formed file', () => {
    const file = write('ok.json', JSON.stringify({ rows: [{ file: 'a' }] }));
    assert.deepEqual(readJsonBaseline(file), { rows: [{ file: 'a' }] });
  });

  it('returns null for a missing, unparseable or non-object file', () => {
    assert.equal(readJsonBaseline(path.join(tmpRoot, 'nope.json')), null);
    assert.equal(readJsonBaseline(write('bad.json', '{ not json')), null);
    assert.equal(readJsonBaseline(write('num.json', '42')), null);
    assert.equal(readJsonBaseline(write('null.json', 'null')), null);
  });
});
