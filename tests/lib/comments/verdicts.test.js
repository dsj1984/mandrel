import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  buildSkepticBatches,
  effectiveVerdicts,
  isWordSubset,
  loadPass,
} from '../../../.agents/scripts/lib/comments/verdicts.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const verdict = (id, category, action, extra = {}) => ({
  id,
  category,
  action,
  reason: 'because',
  ...extra,
});
const file = (verdicts, pass = 'classify', batch = 'batch-0001') => ({
  batch,
  pass,
  verdicts,
});
const EXCUSE = { rootCause: 'swallowed error', location: 'a.js:3' };

function runDir(layout) {
  const root = makeTempDir('comment-verdicts-');
  dirs.push(root);
  for (const [rel, value] of Object.entries(layout)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(
      path.join(root, rel),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }
  return root;
}

const comment = (id, text = '// c') => ({
  id,
  file: 'a.js',
  line: 1,
  kind: 'line',
  position: 'own-line',
  text,
  context: { before: '', after: '' },
});

/** The errors `loadPass` reports for one verdict file over a batch of `ids`. */
function validateVerdictFile(doc, ids) {
  const root = runDir({
    'batches/batch-0001.json': {
      batch: 'batch-0001',
      comments: [...ids].map((id) => comment(id)),
    },
    'verdicts/batch-0001.json': doc,
  });
  return loadPass(root, 'classify').invalid[0]?.errors ?? [];
}

describe('verdict validation', () => {
  const ids = new Set(['a', 'b']);

  it('accepts one valid verdict per batch id', () => {
    const doc = file([
      verdict('a', 'valuable', 'trim', { text: '// kept part' }),
      verdict('b', 'excuse', 'delete', { excuse: EXCUSE }),
    ]);
    assert.deepEqual(validateVerdictFile(doc, ids), []);
  });

  it('rejects a missing, duplicate or foreign id', () => {
    const doc = file([
      verdict('a', 'tautology', 'delete'),
      verdict('a', 'tautology', 'delete'),
      verdict('z', 'tautology', 'delete'),
    ]);
    assert.deepEqual(validateVerdictFile(doc, ids), [
      'a: duplicate verdict',
      'z: not in the batch',
      'b: no verdict',
    ]);
  });

  it('rejects a category/action pair outside the table', () => {
    const pairs = [
      ['tautology', 'keep'],
      ['frivolous', 'trim'],
      ['valuable', 'delete'],
      ['stale', 'keep'],
    ];
    for (const [category, action] of pairs) {
      const extra = action === 'trim' ? { text: '// x' } : {};
      const errors = validateVerdictFile(
        file([verdict('a', category, action, extra)]),
        new Set(['a']),
      );
      assert.deepEqual(errors, [`a: ${category} cannot take ${action}`]);
    }
  });

  it('requires text with trim and forbids it otherwise', () => {
    const one = new Set(['a']);
    assert.match(
      validateVerdictFile(file([verdict('a', 'stale', 'trim')]), one)[0],
      /text is required with trim/,
    );
    assert.match(
      validateVerdictFile(
        file([verdict('a', 'stale', 'delete', { text: '// x' })]),
        one,
      )[0],
      /text is required with trim/,
    );
  });

  it('requires the excuse and decision payloads, and ties action to significance', () => {
    const one = new Set(['a']);
    const check = (v) => validateVerdictFile(file([v]), one);
    assert.match(
      check(verdict('a', 'excuse', 'delete'))[0],
      /excuse is required/,
    );
    assert.match(
      check(verdict('a', 'decision-record', 'keep'))[0],
      /decision is required/,
    );
    assert.match(
      check(
        verdict('a', 'decision-record', 'keep', {
          decision: { title: 't', significant: true },
        }),
      )[0],
      /significant=true takes delete/,
    );
    assert.deepEqual(
      check(
        verdict('a', 'decision-record', 'keep', {
          decision: { title: 't', significant: false },
        }),
      ),
      [],
    );
  });

  it('rejects a file that breaks the schema shape', () => {
    assert.ok(
      validateVerdictFile({ batch: 'x', verdicts: [] }, ids).length > 0,
    );
    assert.ok(
      validateVerdictFile(
        file([{ id: 'a', category: 'nonsense', action: 'keep', reason: 'r' }]),
        ids,
      ).length > 0,
    );
    assert.ok(
      validateVerdictFile(
        file([{ id: 'a', category: 'valuable', action: 'keep' }]),
        ids,
      ).length > 0,
      'a verdict with no reason',
    );
  });
});

describe('isWordSubset', () => {
  it('accepts a trim that only removes words', () => {
    assert.equal(
      isWordSubset(
        '// Story 1234 added this. Retries because the API is flaky.',
        '// Retries because the API is flaky.',
      ),
      true,
    );
    assert.equal(
      isWordSubset(
        '/**\n * Old note. the live reason\n */',
        '/** The live reason */',
      ),
      true,
      'case and delimiters are ignored',
    );
  });

  it('rejects a trim that adds or repeats a word', () => {
    assert.equal(
      isWordSubset('// retries the call', '// retries the request'),
      false,
    );
    assert.equal(isWordSubset('// retry once', '// retry retry once'), false);
  });
});

describe('loading a pass', () => {
  it('reports missing and invalid batches and keeps only valid verdicts', () => {
    const root = runDir({
      'batches/batch-0001.json': {
        batch: 'batch-0001',
        comments: [comment('a')],
      },
      'batches/batch-0002.json': {
        batch: 'batch-0002',
        comments: [comment('b')],
      },
      'batches/batch-0003.json': {
        batch: 'batch-0003',
        comments: [comment('c')],
      },
      'batches/batch-0004.json': {
        batch: 'batch-0004',
        comments: [comment('d')],
      },
      'verdicts/batch-0001.json': file([verdict('a', 'tautology', 'delete')]),
      'verdicts/batch-0002.json': file([verdict('b', 'tautology', 'keep')]),
      'verdicts/batch-0003.json': '{ not json',
    });
    const pass = loadPass(root, 'classify');
    assert.deepEqual([...pass.verdicts.keys()], ['a']);
    assert.deepEqual(pass.missing, ['batch-0004']);
    assert.deepEqual(
      pass.invalid.map((i) => i.batch),
      ['batch-0002', 'batch-0003'],
    );
    assert.deepEqual(pass.invalid[1].errors, ['not valid JSON']);
  });

  it('lets the skeptic verdict replace the classifier verdict', () => {
    const root = runDir({
      'batches/batch-0001.json': {
        batch: 'batch-0001',
        comments: [comment('a'), comment('b')],
      },
      'verdicts/batch-0001.json': file([
        verdict('a', 'stale', 'delete'),
        verdict('b', 'tautology', 'delete'),
      ]),
      'skeptic/batch-0001.json': {
        batch: 'batch-0001',
        comments: [comment('a')],
      },
      'skeptic-verdicts/batch-0001.json': file(
        [verdict('a', 'valuable', 'keep')],
        'skeptic',
      ),
    });
    const { verdicts, unreviewed } = effectiveVerdicts(root);
    assert.equal(verdicts.get('a').category, 'valuable');
    assert.equal(verdicts.get('b').category, 'tautology');
    assert.deepEqual(unreviewed, []);
  });

  it('drops a consequential verdict the skeptic has not confirmed', () => {
    const root = runDir({
      'batches/batch-0001.json': {
        batch: 'batch-0001',
        comments: [comment('a'), comment('b')],
      },
      'verdicts/batch-0001.json': file([
        verdict('a', 'stale', 'delete'),
        verdict('b', 'tautology', 'delete'),
      ]),
      'skeptic/batch-0001.json': {
        batch: 'batch-0001',
        comments: [comment('a')],
      },
      'skeptic-verdicts/batch-0001.json': '{ not json',
    });
    const { verdicts, unreviewed } = effectiveVerdicts(root);
    assert.deepEqual(unreviewed, ['a']);
    assert.deepEqual([...verdicts.keys()], ['b']);
  });
});

describe('buildSkepticBatches', () => {
  it('holds only Excuse, Decision Record and Stale, without the reason', () => {
    const root = runDir({
      'batches/batch-0001.json': {
        batch: 'batch-0001',
        comments: ['a', 'b', 'c', 'd', 'e'].map((id) => comment(id)),
      },
    });
    const verdicts = new Map(
      [
        verdict('a', 'valuable', 'keep'),
        verdict('b', 'stale', 'delete'),
        verdict('c', 'excuse', 'delete', { excuse: EXCUSE }),
        verdict('d', 'decision-record', 'delete', {
          decision: { title: 't', significant: true },
        }),
        verdict('e', 'frivolous', 'delete'),
      ].map((v) => [v.id, v]),
    );
    const [batch, ...rest] = buildSkepticBatches(root, verdicts);
    assert.equal(rest.length, 0);
    assert.deepEqual(
      batch.comments.map((c) => [c.id, c.claimed]),
      [
        ['b', 'stale'],
        ['c', 'excuse'],
        ['d', 'decision-record'],
      ],
    );
    assert.ok(batch.comments.every((c) => c.context && c.text));
    assert.ok(!JSON.stringify(batch).includes('because'));
  });
});
