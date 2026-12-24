/**
 * Contract tests for the `audit-state-machines` lens: its label, the two-part qualifying bar, the five dimensions, the mandatory
 * State Inventory and Refactor Sketch sections, and the sibling boundaries.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isCanonicalLens,
  lensFromSourceReport,
} from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import { assertDocMentions } from '../helpers/doc-assert.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const LENS = 'audit-state-machines';
const lens = read(`.agents/workflows/${LENS}.md`);

const DIMENSIONS = [
  'Boolean Soup',
  'Status Sidecar',
  'Scattered Transitions',
  'Unhandled State',
  'Distributed State',
];

test('the report basename labels findings audit::state-machines', () => {
  assert.ok(isCanonicalLens('state-machines'));
  assert.equal(
    lensFromSourceReport('temp/audits/audit-state-machines-results.json'),
    'state-machines',
  );
});

test('lens: states the two-part qualifying bar and inventories an unreachable candidate without a finding', () => {
  assertDocMentions(lens, /Two or more variables change together/);
  assertDocMentions(lens, /traced path/);
  assertDocMentions(lens, /`reachable: no` and produces \*\*no finding\*\*/);
});

test('lens: names its five dimensions as Dimension values and ### sections', () => {
  assert.ok(lens.includes(`\`${DIMENSIONS.join(' | ')}\``));
  for (const heading of DIMENSIONS) {
    assert.ok(lens.includes(`\n### ${heading}\n`), `lens omits ### ${heading}`);
  }
});

test('lens: the State Inventory is filled before any finding, and the report adds its sections and fields', () => {
  assertDocMentions(
    lens,
    /Fill the State Inventory before you write any finding/,
  );
  for (const heading of ['State Inventory', 'Refactor Sketch']) {
    assert.ok(lens.includes(`\n### ${heading}\n`), `no ${heading}`);
  }
  for (const field of ['Variables', 'Reachable Path', 'Explicit Form']) {
    assert.ok(lens.includes(`- **${field}:**`), `report omits ${field}`);
  }
});

test('lens: the Refactor Sketch names explicit forms and edits no code', () => {
  assertDocMentions(lens, /discriminated union/);
  assertDocMentions(lens, /JSDoc `@typedef` union plus one guard function/);
  assertDocMentions(lens, /transition table/);
  assertDocMentions(lens, /this lens edits no code/);
});

test('lens: every Reachable Path takes a second read of the write order', () => {
  assertDocMentions(lens, /Second read of the write order/);
});

test('lens: defers to its four sibling lenses in code spans', () => {
  const boundaries = lens.slice(
    lens.indexOf('## Boundaries'),
    lens.indexOf('## Scope'),
  );
  for (const sibling of [
    'audit-resilience',
    'audit-data-model',
    'audit-performance',
    'audit-clean-code',
  ]) {
    assert.ok(
      boundaries.includes(`- \`${sibling}\``),
      `no boundary for ${sibling}`,
    );
  }
});
