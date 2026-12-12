import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  loadGuidanceFile,
  MAX_GUIDANCE_CHARS,
} from '../../.agents/scripts/lib/guidance-file.js';
import { loadReviewGuidance } from '../../.agents/scripts/lib/orchestration/review-providers/review-guidance.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(files = {}) {
  const dir = makeTempDir('guidance-file-');
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe('loadGuidanceFile', () => {
  it('returns the trimmed text with nothing omitted', () => {
    const root = tempRoot({ 'docs/g.md': '\n  rules  \n' });
    assert.deepEqual(loadGuidanceFile({ root, file: 'docs/g.md' }), {
      text: 'rules',
      file: 'docs/g.md',
      omittedChars: 0,
    });
  });

  it('is null for a missing, unreadable or blank file', () => {
    const root = tempRoot({ 'blank.md': ' \n\t' });
    assert.equal(loadGuidanceFile({ root, file: 'missing.md' }), null);
    assert.equal(loadGuidanceFile({ root, file: 'blank.md' }), null);
    const throwing = () => {
      throw new Error('EACCES');
    };
    assert.equal(
      loadGuidanceFile({ root, file: 'x.md', readFileFn: throwing }),
      null,
    );
  });

  it('cuts at the cap and counts the characters not rendered', () => {
    const root = tempRoot({ 'big.md': 'a'.repeat(MAX_GUIDANCE_CHARS + 42) });
    const out = loadGuidanceFile({ root, file: 'big.md' });
    assert.equal(MAX_GUIDANCE_CHARS, 8000);
    assert.equal(out.text.length, MAX_GUIDANCE_CHARS);
    assert.equal(out.omittedChars, 42);
  });

  it('does not read a path outside the root, and warns', () => {
    const root = tempRoot({ 'inner/ok.md': 'ok', 'outside.md': 'secret' });
    const inner = path.join(root, 'inner');
    for (const file of ['../outside.md', path.join(root, 'outside.md')]) {
      const warnings = [];
      let reads = 0;
      const out = loadGuidanceFile({
        root: inner,
        file,
        readFileFn: () => {
          reads += 1;
          return 'secret';
        },
        warn: (m) => warnings.push(m),
      });
      assert.equal(out, null, file);
      assert.equal(reads, 0, file);
      assert.match(warnings[0], /outside the project root/);
    }
    assert.equal(loadGuidanceFile({ root: inner, file: 'ok.md' }).text, 'ok');
  });

  it('keeps a name that only starts with two dots inside the root', () => {
    const root = tempRoot({ '..notes.md': 'dotted' });
    assert.equal(loadGuidanceFile({ root, file: '..notes.md' }).text, 'dotted');
  });
});

describe('loadReviewGuidance through the shared loader', () => {
  it('does not read a delivery.codeReview.guidanceFile outside the root', () => {
    const root = tempRoot({ 'inner/REVIEW.md': 'inner', 'outer.md': 'outer' });
    const out = loadReviewGuidance({
      codeReviewConfig: { guidanceFile: '../outer.md' },
      root: path.join(root, 'inner'),
    });
    assert.deepEqual(out, { guidance: null, degradation: null });
  });
});
