import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import migrate, { runMigrate } from '../migrate.js';

function makeCapture() {
  const out = [];
  const err = [];
  let exitCode = null;
  return {
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: (code) => {
      exitCode = code;
    },
  };
}

/**
 * Build a fixture registry with `detect`/`apply` recorders so the dry-run
 * (detect only, no apply) and live (detect → apply) paths are both
 * observable. `appliedNeeded` lists the versions whose detect returns true
 * (still needs applying); every other step is treated as already-present.
 */
function makeFixtureRegistry({ appliedNeeded = ['3.4.0', '3.5.0'] } = {}) {
  const calls = [];
  const registry = [
    { version: '3.3.0', description: 'pre-range step' },
    { version: '3.4.0', description: 'rename foo to bar' },
    { version: '3.5.0', description: 'move baseline file' },
    { version: '3.6.0', description: 'post-range step' },
  ].map((step) => ({
    ...step,
    detect: (_ctx) => {
      calls.push(`detect:${step.version}`);
      return appliedNeeded.includes(step.version);
    },
    apply: (_ctx) => {
      calls.push(`apply:${step.version}`);
    },
  }));
  return { registry, calls };
}

describe('migrate module exports', () => {
  it('exports runMigrate as a named export', () => {
    assert.equal(typeof runMigrate, 'function');
  });

  it('exports a default function for bin/mandrel.js dispatch', () => {
    assert.equal(typeof migrate, 'function');
  });
});

describe('runMigrate — live run', () => {
  it('parses --from/--to and forwards them to runMigrations', () => {
    const cap = makeCapture();
    const calls = [];
    const runMigrations = ({ fromVersion, toVersion }) => {
      calls.push(`runMigrations:${fromVersion}->${toVersion}`);
      return { applied: ['3.4.0'], skipped: [] };
    };

    const result = runMigrate({
      argv: ['--from', '3.3.0', '--to', '3.5.0'],
      runMigrations,
      registry: [],
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.deepEqual(calls, ['runMigrations:3.3.0->3.5.0']);
    assert.equal(result.ok, true);
    assert.equal(result.action, 'migrated');
    assert.deepEqual(result.applied, ['3.4.0']);
    assert.equal(cap.exitCode, null);
    assert.match(cap.out.join(''), /Applied 1 migration/);
  });

  it('accepts the --from=value / --to=value spelling', () => {
    const cap = makeCapture();
    const calls = [];
    const runMigrations = ({ fromVersion, toVersion }) => {
      calls.push(`runMigrations:${fromVersion}->${toVersion}`);
      return { applied: [], skipped: [] };
    };

    runMigrate({
      argv: ['--from=3.2.0', '--to=3.9.0'],
      runMigrations,
      registry: [],
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.deepEqual(calls, ['runMigrations:3.2.0->3.9.0']);
  });

  it('reports a no-op when no migrations applied', () => {
    const cap = makeCapture();
    const runMigrations = () => ({ applied: [], skipped: ['3.4.0'] });

    const result = runMigrate({
      argv: ['--from', '3.3.0', '--to', '3.5.0'],
      runMigrations,
      registry: [],
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.applied, []);
    assert.match(cap.out.join(''), /no migrations to apply/);
  });
});

describe('runMigrate — --dry-run', () => {
  it('reports the in-range steps that would apply / be skipped and never applies', () => {
    const cap = makeCapture();
    const { registry, calls } = makeFixtureRegistry({
      // 3.5.0 is in range but already present (detect → false ⇒ would skip).
      appliedNeeded: ['3.4.0'],
    });
    let runnerCalled = false;

    const result = runMigrate({
      argv: ['--from', '3.3.0', '--to', '3.5.0', '--dry-run'],
      runMigrations: () => {
        runnerCalled = true;
        return { applied: [], skipped: [] };
      },
      registry,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    // Range filter is fromVersion < v <= toVersion → only 3.4.0 and 3.5.0.
    assert.deepEqual(result.wouldApply, ['3.4.0']);
    assert.deepEqual(result.wouldSkip, ['3.5.0']);
    assert.equal(result.action, 'dry-run');
    assert.equal(result.ok, true);

    // Dry-run probes detect on in-range steps only — never apply, never the
    // live runner.
    assert.deepEqual(calls, ['detect:3.4.0', 'detect:3.5.0']);
    assert.equal(runnerCalled, false);
    assert.ok(!calls.some((c) => c.startsWith('apply:')));

    const stdout = cap.out.join('');
    assert.match(stdout, /dry run v3\.3\.0 → v3\.5\.0/);
    assert.match(stdout, /would apply {2}3\.4\.0: rename foo to bar/);
    assert.match(stdout, /would skip {3}3\.5\.0: move baseline file/);
    assert.match(stdout, /no migrations applied, nothing written/);
    assert.equal(cap.exitCode, null);
  });

  it('reports an empty plan when no steps fall in range', () => {
    const cap = makeCapture();
    const { registry, calls } = makeFixtureRegistry();

    const result = runMigrate({
      argv: ['--from', '9.9.0', '--to', '9.9.0', '--dry-run'],
      runMigrations: () => ({ applied: [], skipped: [] }),
      registry,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.deepEqual(result.wouldApply, []);
    assert.deepEqual(result.wouldSkip, []);
    assert.deepEqual(calls, []);
    assert.match(cap.out.join(''), /no migration steps in range/);
  });
});

describe('runMigrate — without bounds, over a real project', () => {
  const RETIRED = { delivery: { routing: { ceremonyProfile: 'strict' } } };
  const roots = [];
  afterEach(() => {
    while (roots.length > 0) {
      fs.rmSync(roots.pop(), { recursive: true, force: true });
    }
  });

  function runIn(argv, config) {
    const root = makeTempDir('mandrel-migrate-');
    roots.push(root);
    const file = path.join(root, '.agentrc.json');
    fs.writeFileSync(file, JSON.stringify(config));
    const cap = makeCapture();
    const run = () =>
      runMigrate({
        argv,
        cwd: () => root,
        write: cap.write,
        writeErr: cap.writeErr,
        exit: cap.exit,
      });
    return {
      result: run(),
      rerun: run,
      cap,
      config: () => JSON.parse(fs.readFileSync(file, 'utf8')),
      entries: () => fs.readdirSync(root),
    };
  }

  it('applies what is pending, then has nothing left to do', () => {
    const r = runIn([], RETIRED);
    assert.deepEqual(r.config(), { delivery: {} });
    assert.equal(r.result.ok, true);
    assert.equal(r.result.action, 'migrated');
    assert.match(r.cap.out.join(''), /Applied 1 migration \(pending\)/);

    r.rerun();
    assert.match(r.cap.out.at(-1), /no migrations to apply/);
  });

  it('previews with --dry-run and writes nothing', () => {
    const r = runIn(['--dry-run'], RETIRED);
    assert.deepEqual(r.config(), RETIRED);
    assert.deepEqual(r.entries(), ['.agentrc.json']);
    assert.equal(r.result.action, 'dry-run');
    assert.match(
      r.cap.out.join(''),
      /would remove \.agentrc\.json delivery\.routing\.ceremonyProfile/,
    );
    assert.match(runIn(['--dry-run'], {}).cap.out.join(''), /nothing pending/);
  });

  it('previews a range against the project it was given, not the cwd', () => {
    const r = runIn(['--from', '2.148.0', '--to', '2.149.0', '--dry-run'], {
      github: { notifications: { commentEvents: ['state-transition'] } },
      ...RETIRED,
    });
    assert.deepEqual(r.result.wouldApply, ['2.149.0']);
    assert.deepEqual(r.result.wouldSkip, Array(4).fill('2.149.0'));
    assert.match(r.cap.out.join(''), /would remove \.agentrc\.json/);
  });
});

describe('runMigrate — usage validation', () => {
  it('exits non-zero when --to is missing', () => {
    const cap = makeCapture();
    let runnerCalled = false;

    const result = runMigrate({
      argv: ['--from', '3.3.0'],
      runMigrations: () => {
        runnerCalled = true;
        return { applied: [], skipped: [] };
      },
      registry: [],
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.ok, false);
    assert.equal(result.action, 'usage-error');
    assert.equal(cap.exitCode, 1);
    assert.equal(runnerCalled, false);
    assert.match(cap.err.join(''), /both --from .* and --to .* are required/);
  });

  it('exits non-zero when --from is missing', () => {
    const cap = makeCapture();

    const result = runMigrate({
      argv: ['--to', '3.5.0'],
      runMigrations: () => ({ applied: [], skipped: [] }),
      registry: [],
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.action, 'usage-error');
    assert.equal(cap.exitCode, 1);
  });
});
