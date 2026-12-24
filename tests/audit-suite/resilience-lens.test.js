/**
 * Contract tests for the `audit-resilience` lens: a global lens that builds a
 * dependency inventory and follows each failure through its barrier to a
 * human. Applicability, the body contract (dimensions, mandatory sections, the
 * second-read evidence bar, the assumption-drift pass) and the audit-sre
 * hand-off are locked here.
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

const lens = read('.agents/workflows/audit-resilience.md');
const sre = read('.agents/workflows/audit-sre.md');

test('lens: tells the auditor how to decide the project has no dependency', () => {
  assertDocMentions(
    lens,
    /declares an integration SDK or HTTP-client dependency, makes an outbound call outside its tests, or tracks a platform-binding config/,
  );
  assertDocMentions(
    lens,
    /With none of the three, write the core's \[not-applicable report\]/,
  );
});

test('the report basename labels findings audit::resilience', () => {
  assert.ok(isCanonicalLens('resilience'));
  assert.equal(
    lensFromSourceReport('temp/audits/audit-resilience-results.json'),
    'resilience',
  );
});

test('lens: names its seven dimensions', () => {
  assertDocMentions(
    lens,
    /`Inventory \| Barrier \| Integrity \| Signal Path \| Landing \| Background Lane \| Assumption Drift`/,
  );
  for (const heading of [
    'Barrier',
    'Integrity',
    'Signal Path',
    'Landing',
    'Background Lane',
    'Assumption Drift',
  ]) {
    assert.ok(lens.includes(`\n### ${heading}\n`), `lens omits ### ${heading}`);
  }
});

test('lens: the report carries the four mandatory sections', () => {
  for (const heading of [
    '### Dependency Inventory',
    '### Signal Path',
    '### Corrections',
    '### Verified strengths',
  ]) {
    assert.ok(lens.includes(`\n${heading}\n`), `report omits ${heading}`);
  }
});

test('lens: every Critical and High takes a second control-flow read, recorded under Corrections', () => {
  assertDocMentions(
    lens,
    /Second read for every Critical and High\..*actual control-flow order/,
  );
  assertDocMentions(lens, /recorded under Corrections with the reason/);
});

test('lens: assumption drift carries a runnable cadence detection command', () => {
  assertDocMentions(
    lens,
    /rg -n -i -B2 -A2 "hourly\|every \(minute\|hour\|day\)\|\\bcron\\b\|cadence/,
  );
});

test('audit-sre hands its timeout, empty-catch and retry checks to audit-resilience', () => {
  assert.ok(!sre.includes('AbortController'));
  assert.ok(!/catch\\s\*/.test(sre), 'audit-sre still greps empty catches');
  assert.ok(!/retr\(y\|ies\)/.test(sre), 'audit-sre still greps retries');
  assertDocMentions(sre, /`audit-resilience`/);
});
