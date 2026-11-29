import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  parseTapOutput,
  selectSlowestEntries,
} from '../../../scripts/lib/test-profile/parse-tap.js';

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/test-profile/sample.tap',
);

test('parseTapOutput reads footer aggregates and timed rows', () => {
  const tap = fs.readFileSync(fixturePath, 'utf8');
  const profile = parseTapOutput(tap);

  assert.equal(profile.testCount, 2);
  assert.equal(profile.suiteCount, 2);
  assert.equal(profile.totalDurationMs, 1500.75);
  assert.ok(profile.entries.length >= 3);

  const suite = profile.entries.find(
    (e) => e.kind === 'suite' && e.name === 'slowSuite',
  );
  assert.ok(suite);
  assert.equal(suite.durationMs, 1200.25);

  const leaf = profile.entries.find(
    (e) => e.kind === 'test' && e.name === 'nestedCase',
  );
  assert.ok(leaf);
  assert.equal(leaf.durationMs, 50.5);
  assert.match(leaf.path, /slowSuite/);
});

test('selectSlowestEntries returns top N sorted by duration', () => {
  const tap = fs.readFileSync(fixturePath, 'utf8');
  const profile = parseTapOutput(tap);
  const top = selectSlowestEntries(profile.entries, 2);
  assert.equal(top.length, 2);
  assert.equal(top[0].name, 'slowSuite');
  assert.ok(top[0].durationMs >= top[1].durationMs);
});

test('parseTapOutput normalizes CRLF', () => {
  const tap = fs.readFileSync(fixturePath, 'utf8').replace(/\n/g, '\r\n');
  const profile = parseTapOutput(tap);
  assert.equal(profile.testCount, 2);
});

test('parseTapOutput drops a result whose block never completes', () => {
  const tap = [
    'ok 1 - noType',
    '  ---',
    '  duration_ms: 3',
    '  ...',
    'ok 2 - typed',
    '  ---',
    '  duration_ms: 4',
    "  type: 'test'",
    '  ...',
  ].join('\n');
  const { entries } = parseTapOutput(tap);
  assert.deepEqual(entries, [
    { kind: 'test', name: 'typed', path: 'typed', durationMs: 4 },
  ]);
});

test('parseTapOutput flushes a complete block left open at end of input', () => {
  const tap = [
    'ok 1 - tail',
    '  ---',
    "  type: 'suite'",
    '  duration_ms: 9',
  ].join('\n');
  const profile = parseTapOutput(tap);
  assert.deepEqual(profile, {
    totalDurationMs: null,
    testCount: null,
    suiteCount: null,
    entries: [{ kind: 'suite', name: 'tail', path: 'tail', durationMs: 9 }],
  });
});

test('parseTapOutput resets the suite path when nesting unwinds', () => {
  const tap = [
    '# Subtest: outer',
    '    # Subtest: inner',
    '    ok 1 - inner',
    '      ---',
    '      duration_ms: 1',
    "      type: 'test'",
    '      ...',
    '# Subtest: other',
    '    # Subtest: leaf',
    '    ok 1 - leaf',
    '      ---',
    '      duration_ms: 2',
    "      type: 'test'",
    '      ...',
  ].join('\n');
  const paths = parseTapOutput(tap).entries.map((e) => e.path);
  assert.deepEqual(paths, ['outer › inner', 'other › leaf']);
});
