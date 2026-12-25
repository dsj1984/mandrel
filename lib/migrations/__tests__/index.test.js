/**
 * All tests drive runMigrations through injected seams (a `log` capture and a
 * fixture `registry`) over an in-memory plain-object context, so no real
 * stdout write and no real filesystem I/O occur (testing-standards § Unit).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import runMigrations, { compareVersions, migrations } from '../index.js';

/**
 * @returns {{ version: string, description: string, detect: Function, apply: Function }}
 */
function makeStep(version, flag) {
  return {
    version,
    description: `set ${flag}`,
    detect: (ctx) => ctx[flag] !== true,
    apply: (ctx) => {
      ctx[flag] = true;
    },
  };
}

/** A deliberately out-of-order registry to prove the runner sorts ascending. */
function fixtureRegistry() {
  return [
    makeStep('1.4.0', 'a140'),
    makeStep('1.2.0', 'a120'),
    makeStep('1.3.0', 'a130'),
    makeStep('1.5.0', 'a150'),
  ];
}

describe('migrations module exports', () => {
  it('exports runMigrations as the default function', () => {
    assert.equal(typeof runMigrations, 'function');
  });

  it('exports an ordered `migrations` registry array', () => {
    assert.ok(Array.isArray(migrations));
  });

  // Declaration order fixes the run order within a version — pin it.
  it('ships the real steps in ascending version + declaration order', () => {
    assert.equal(migrations.length, 5);
    assert.deepEqual(
      migrations.map((s) => s.version),
      ['2.149.0', '2.149.0', '2.149.0', '2.149.0', '2.149.0'],
    );
    assert.match(migrations[0].description, /maintainability gate is gone/);
    assert.match(migrations[1].description, /merge base: delete the baseline/);
    assert.match(migrations[2].description, /limit.*quality:watch/);
    assert.match(migrations[3].description, /github\.notifications lists/);
    assert.match(migrations[4].description, /codeReview\.providers/);
  });

  it('holds no step for the support floor or earlier', () => {
    for (const { version } of migrations) {
      assert.ok(compareVersions(version, '2.97.0') > 0, version);
    }
  });
});

describe('compareVersions', () => {
  it('orders by major, then minor, then patch', () => {
    assert.ok(compareVersions('1.2.0', '1.3.0') < 0);
    assert.ok(compareVersions('2.0.0', '1.9.9') > 0);
    assert.equal(compareVersions('1.4.0', '1.4.0'), 0);
    assert.ok(compareVersions('1.4.1', '1.4.0') > 0);
  });
});

describe('runMigrations — version filtering and ordering', () => {
  it('applies only steps with fromVersion < version <= toVersion, ascending', () => {
    const ctx = {};
    const order = [];
    const log = (msg) => order.push(msg);

    const result = runMigrations({
      fromVersion: '1.2.0',
      toVersion: '1.4.0',
      ctx,
      log,
      registry: fixtureRegistry(),
    });

    // 1.2.0 == fromVersion → excluded (already in the tree).
    // 1.5.0 > toVersion → excluded.
    // 1.3.0 and 1.4.0 apply, in ascending order.
    assert.deepEqual(result.applied, ['1.3.0', '1.4.0']);
    assert.deepEqual(order, [
      'migrated 1.3.0: set a130',
      'migrated 1.4.0: set a140',
    ]);
    assert.equal(ctx.a120, undefined);
    assert.equal(ctx.a130, true);
    assert.equal(ctx.a140, true);
    assert.equal(ctx.a150, undefined);
  });

  it('includes the step at exactly toVersion (inclusive upper bound)', () => {
    const ctx = {};
    const result = runMigrations({
      fromVersion: '1.2.0',
      toVersion: '1.5.0',
      ctx,
      log: () => {},
      registry: fixtureRegistry(),
    });
    assert.deepEqual(result.applied, ['1.3.0', '1.4.0', '1.5.0']);
  });

  it('excludes the step at exactly fromVersion (exclusive lower bound)', () => {
    const ctx = {};
    const result = runMigrations({
      fromVersion: '1.3.0',
      toVersion: '1.5.0',
      ctx,
      log: () => {},
      registry: fixtureRegistry(),
    });
    assert.deepEqual(result.applied, ['1.4.0', '1.5.0']);
    assert.equal(ctx.a120, undefined);
    assert.equal(ctx.a130, undefined);
  });

  it('applies every newer step when no upper bound is given', () => {
    const result = runMigrations({
      fromVersion: '1.3.0',
      ctx: {},
      log: () => {},
      registry: fixtureRegistry(),
    });
    assert.deepEqual(result.applied, ['1.4.0', '1.5.0']);
  });

  it('applies every step when no bound is given', () => {
    const result = runMigrations({
      ctx: {},
      log: () => {},
      registry: fixtureRegistry(),
    });
    assert.deepEqual(result.applied, ['1.2.0', '1.3.0', '1.4.0', '1.5.0']);
  });

  it('applies nothing when the range is empty', () => {
    const ctx = {};
    const result = runMigrations({
      fromVersion: '1.5.0',
      toVersion: '1.5.0',
      ctx,
      log: () => {},
      registry: fixtureRegistry(),
    });
    assert.deepEqual(result.applied, []);
  });
});

describe('runMigrations — idempotency', () => {
  it('applies nothing on a second pass over the same context', () => {
    const ctx = {};
    const registry = fixtureRegistry();
    const range = { fromVersion: '1.2.0', toVersion: '1.5.0', ctx, registry };

    const first = runMigrations({ ...range, log: () => {} });
    assert.deepEqual(first.applied, ['1.3.0', '1.4.0', '1.5.0']);

    const secondLog = [];
    const second = runMigrations({
      ...range,
      log: (msg) => secondLog.push(msg),
    });

    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, ['1.3.0', '1.4.0', '1.5.0']);
    assert.equal(secondLog.length, 0);
  });
});

describe('runMigrations — log seam', () => {
  it('prints `migrated <version>: <description>` for each applied step', () => {
    const lines = [];
    runMigrations({
      fromVersion: '1.0.0',
      toVersion: '1.3.0',
      ctx: {},
      log: (msg) => lines.push(msg),
      registry: [makeStep('1.3.0', 'a130')],
    });
    assert.deepEqual(lines, ['migrated 1.3.0: set a130']);
  });

  it('does not log a step that detect skips', () => {
    const lines = [];
    runMigrations({
      fromVersion: '1.0.0',
      toVersion: '1.3.0',
      ctx: { a130: true },
      log: (msg) => lines.push(msg),
      registry: [makeStep('1.3.0', 'a130')],
    });
    assert.deepEqual(lines, []);
  });
});
