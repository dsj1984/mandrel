import assert from 'node:assert';
import { test } from 'node:test';
import { resolveCrapEnvOverrides } from '../.agents/scripts/lib/baselines/env-overrides.js';

const CONFIG = Object.freeze({
  newMethodCeiling: 30,
  tolerance: 0.001,
  refreshTag: 'baseline-refresh:',
});

test('resolveCrapEnvOverrides — no env vars: returns config values, no overrides', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {});
  assert.strictEqual(result.newMethodCeiling, 30);
  assert.strictEqual(result.tolerance, 0.001);
  assert.strictEqual(result.refreshTag, 'baseline-refresh:');
  assert.deepStrictEqual(result.overrides, []);
});

test('resolveCrapEnvOverrides — CRAP_NEW_METHOD_CEILING overrides config', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {
    CRAP_NEW_METHOD_CEILING: '15',
  });
  assert.strictEqual(result.newMethodCeiling, 15);
  assert.strictEqual(result.tolerance, 0.001);
  assert.ok(
    result.overrides.some((o) => o.includes('CRAP_NEW_METHOD_CEILING')),
    'override list should name CRAP_NEW_METHOD_CEILING',
  );
});

test('resolveCrapEnvOverrides — CRAP_TOLERANCE overrides config', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {
    CRAP_TOLERANCE: '0.5',
  });
  assert.strictEqual(result.tolerance, 0.5);
  assert.ok(
    result.overrides.some((o) => o.includes('CRAP_TOLERANCE')),
    'override list should name CRAP_TOLERANCE',
  );
});

test('resolveCrapEnvOverrides — CRAP_REFRESH_TAG overrides config', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {
    CRAP_REFRESH_TAG: 'chore(refresh):',
  });
  assert.strictEqual(result.refreshTag, 'chore(refresh):');
  assert.ok(
    result.overrides.some((o) => o.includes('CRAP_REFRESH_TAG')),
    'override list should name CRAP_REFRESH_TAG',
  );
});

test('resolveCrapEnvOverrides — all three env vars override together', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {
    CRAP_NEW_METHOD_CEILING: '20',
    CRAP_TOLERANCE: '0.01',
    CRAP_REFRESH_TAG: 'refresh:',
  });
  assert.strictEqual(result.newMethodCeiling, 20);
  assert.strictEqual(result.tolerance, 0.01);
  assert.strictEqual(result.refreshTag, 'refresh:');
  assert.strictEqual(result.overrides.length, 3);
});

test('resolveCrapEnvOverrides — empty-string env var is treated as unset', () => {
  const result = resolveCrapEnvOverrides(CONFIG, {
    CRAP_NEW_METHOD_CEILING: '',
    CRAP_TOLERANCE: '',
    CRAP_REFRESH_TAG: '',
  });
  assert.strictEqual(result.newMethodCeiling, 30);
  assert.strictEqual(result.tolerance, 0.001);
  assert.strictEqual(result.refreshTag, 'baseline-refresh:');
  assert.deepStrictEqual(result.overrides, []);
});

test('resolveCrapEnvOverrides — malformed numeric env var warns and keeps config', () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const result = resolveCrapEnvOverrides(CONFIG, {
      CRAP_NEW_METHOD_CEILING: 'banana',
      CRAP_TOLERANCE: 'NaN',
    });
    assert.strictEqual(result.newMethodCeiling, 30);
    assert.strictEqual(result.tolerance, 0.001);
    assert.deepStrictEqual(result.overrides, []);
    assert.ok(
      warnings.some((w) => w.includes('CRAP_NEW_METHOD_CEILING')),
      'should warn about malformed ceiling',
    );
    assert.ok(
      warnings.some((w) => w.includes('CRAP_TOLERANCE')),
      'should warn about malformed tolerance',
    );
  } finally {
    console.warn = origWarn;
  }
});

test('resolveCrapEnvOverrides — negative numeric env var is rejected', () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const result = resolveCrapEnvOverrides(CONFIG, {
      CRAP_NEW_METHOD_CEILING: '-5',
      CRAP_TOLERANCE: '-0.1',
    });
    assert.strictEqual(result.newMethodCeiling, 30);
    assert.strictEqual(result.tolerance, 0.001);
    assert.strictEqual(warnings.length, 2);
  } finally {
    console.warn = origWarn;
  }
});

test('resolveCrapEnvOverrides — missing config fields fall back to documented defaults', () => {
  const result = resolveCrapEnvOverrides({}, {});
  assert.strictEqual(result.newMethodCeiling, 30);
  assert.strictEqual(result.tolerance, 0.05);
  assert.strictEqual(result.refreshTag, 'baseline-refresh:');
});
