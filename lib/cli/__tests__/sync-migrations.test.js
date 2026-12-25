/**
 * `mandrel sync` and the migrations it applies, over a real temp project whose
 * `node_modules/mandrel` is a two-file package. The shipped registry and
 * retired-key list run, except where a case needs a step that throws.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { applyPending } from '../../migrations/pending.js';
import { runMigrate } from '../migrate.js';
import { readMigratedVersion, readVersionMarker, runSync } from '../sync.js';
import { readOwnVersion } from '../version-helpers.js';

const NEW_VERSION = '2.200.0';
const RETIRED = { delivery: { routing: { ceremonyProfile: 'strict' } } };
/** What the registered 2.149.0 step for notification events rewrites. */
const OLD_EVENTS = {
  github: { notifications: { commentEvents: ['state-transition', 'x'] } },
};
const NEW_EVENTS = { github: { notifications: { commentEvents: ['x'] } } };
const LINT_OFF = { project: { commands: { lint: null } } };

const roots = [];
afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop(), { recursive: true, force: true });
  }
});

/**
 * @param {{ marker?: string, config?: object }} [opts] `marker` is the version
 *   whose `.agents/` the project holds.
 */
function makeProject({ marker, config } = {}) {
  const root = makeTempDir('mandrel-sync-migrations-');
  roots.push(root);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write(
    'node_modules/mandrel/package.json',
    JSON.stringify({ name: 'mandrel', version: NEW_VERSION }),
  );
  write('node_modules/mandrel/.agents/instructions.md', '# instructions\n');
  if (marker) write('.agents/.mandrel-version', `${marker}\n`);
  if (config) write('.agentrc.json', JSON.stringify(config));

  const out = [];
  const err = [];
  let exitCode = null;
  const sync = ({ argv = [], migrate = applyPending } = {}) =>
    runSync({
      argv,
      migrate,
      ensureMergeDriver: () => null,
      cwd: () => root,
      write: (s) => out.push(s),
      writeErr: (s) => err.push(s),
      exit: (code) => {
        exitCode = code;
      },
    });
  return {
    root,
    sync,
    /** npm's postinstall: the same copy, no migrations. */
    postinstall: () => sync({ migrate: null }),
    migrate: (argv = []) =>
      runMigrate({
        argv,
        cwd: () => root,
        write: (s) => out.push(s),
        writeErr: (s) => err.push(s),
        exit: (code) => {
          exitCode = code;
        },
      }),
    config: () =>
      JSON.parse(fs.readFileSync(path.join(root, '.agentrc.json'), 'utf8')),
    migrated: () => readMigratedVersion(root),
    out: () => out.join(''),
    err: () => err.join(''),
    exitCode: () => exitCode,
  };
}

describe('sync — applies pending migrations', () => {
  it('frees a project stuck on a retired key, with nothing recorded', () => {
    const p = makeProject({ marker: NEW_VERSION, config: RETIRED });
    p.sync();
    assert.deepEqual(p.config(), { delivery: {} });
    assert.match(
      p.out(),
      /removed \.agentrc\.json delivery\.routing\.ceremonyProfile = "strict"/,
    );
    assert.equal(p.migrated(), readOwnVersion());
    assert.equal(p.exitCode(), null);
  });

  it('keeps the recorded version through the prune of the next sync', () => {
    const p = makeProject({ config: RETIRED });
    p.sync();
    assert.equal(p.sync().pruned, 0);
    assert.equal(p.migrated(), readOwnVersion());
  });

  it('lists what is pending on a dry run and writes nothing', () => {
    const p = makeProject({ marker: '2.148.0', config: OLD_EVENTS });
    p.sync({ argv: ['--dry-run'] });
    assert.match(p.out(), /would apply 2\.149\.0: /);
    assert.deepEqual(p.config(), OLD_EVENTS);
    assert.equal(p.migrated(), null);
    assert.equal(readVersionMarker(p.root), '2.148.0');
  });
});

describe('sync — every step is probed, whatever the recorded version', () => {
  for (const [name, before] of [
    ['npm already replaced .agents/', (p) => p.postinstall()],
    [
      'npm ran twice before the sync',
      (p) => [p.postinstall(), p.postinstall()],
    ],
    ['npm skipped its scripts', () => {}],
  ]) {
    it(`migrates a 2.97.0 project when ${name}`, () => {
      const p = makeProject({ marker: '2.97.0', config: OLD_EVENTS });
      before(p);
      assert.deepEqual(p.config(), OLD_EVENTS, 'an install migrates nothing');
      p.sync();
      assert.deepEqual(p.config(), NEW_EVENTS);
    });
  }

  it('migrates when `mandrel migrate` runs before any sync', () => {
    const p = makeProject({ marker: '2.97.0', config: OLD_EVENTS });
    p.migrate();
    assert.deepEqual(p.config(), NEW_EVENTS);
  });

  it('migrates a project already recorded as newer than the step', () => {
    const p = makeProject({ marker: NEW_VERSION, config: OLD_EVENTS });
    p.sync();
    assert.deepEqual(p.config(), NEW_EVENTS);
  });

  it('keeps a disabled lint gate from 2.97.0 on, however often it runs', () => {
    for (const marker of ['2.97.0', '2.148.0', NEW_VERSION, 'garbage']) {
      const p = makeProject({ marker, config: LINT_OFF });
      p.postinstall();
      for (let i = 0; i < 2; i += 1) {
        p.sync();
        p.migrate();
        p.migrate(['--from', '2.97.0', '--to', NEW_VERSION]);
      }
      assert.deepEqual(p.config(), LINT_OFF, marker);
    }
  });
});

describe('sync — a migration that throws', () => {
  const failing = (opts) =>
    applyPending({
      ...opts,
      registry: [
        {
          version: '9.9.9',
          description: 'always fails',
          detect: () => true,
          apply: () => {
            throw new Error('disk full');
          },
        },
      ],
    });

  it('exits non-zero, keeps the recorded version, and is retried', () => {
    const p = makeProject({ marker: '2.148.0', config: OLD_EVENTS });
    p.sync({ migrate: failing });
    assert.equal(p.exitCode(), 1);
    assert.match(p.err(), /a migration failed: disk full/);
    assert.equal(p.migrated(), '2.148.0');

    p.sync();
    assert.deepEqual(p.config(), NEW_EVENTS);
    assert.equal(p.migrated(), readOwnVersion());
  });
});
