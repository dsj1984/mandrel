import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  calculateReport,
  calculateReportForFile,
} from '../../.agents/scripts/lib/maintainability-engine.js';

test('calculateReport - returns per-method breakdown with worst/mean', () => {
  const code = `
    export function alpha(a) { return a + 1; }
    export function beta(b) { if (b) { return b * 2; } return 0; }
    export function gamma(c) {
      if (c > 0) {
        for (let i = 0; i < c; i++) {
          if (i % 2 === 0) return i;
        }
      }
      return -1;
    }
  `;
  const report = calculateReport(code);
  assert.strictEqual(report.parseError, false);
  assert.ok(report.methods.length >= 3, 'expected at least 3 methods');
  assert.ok(report.worstMethod !== null);
  assert.ok(report.meanMethod !== null);
  assert.ok(report.worstMethod <= report.meanMethod);
  assert.ok(report.moduleScore >= 0);
});

test('calculateReport - parse error returns structured failure', () => {
  const report = calculateReport('function foo() { if ( }');
  assert.strictEqual(report.parseError, true);
  assert.strictEqual(report.moduleScore, 0);
  assert.deepStrictEqual(report.methods, []);
});

test('calculateReportForFile - reads from disk', () => {
  const tempPath = path.join(os.tmpdir(), `report_test_${Date.now()}.js`);
  fs.writeFileSync(tempPath, 'export const foo = () => 1;');
  try {
    const report = calculateReportForFile(tempPath);
    assert.strictEqual(report.parseError, false);
    assert.ok(report.moduleScore > 0 && report.moduleScore <= 171);
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
});

test('calculateReportForFile - throws ENOENT if file missing', () => {
  assert.throws(() => {
    calculateReportForFile('non-existent-file.js');
  }, /File not found/);
});

test('calculateReport - a module without methods has no worst or mean method', () => {
  const report = calculateReport('export const a = 1;\n');
  assert.strictEqual(report.parseError, false);
  assert.deepStrictEqual(report.methods, []);
  assert.strictEqual(report.worstMethod, null);
  assert.strictEqual(report.meanMethod, null);
});

test('calculateReportForFile - a read failure other than a missing file is rethrown', () => {
  assert.throws(() => calculateReportForFile(os.tmpdir()), { code: 'EISDIR' });
});
