/**
 * The support floor: a project last migrated below 2.97.0 is refused before
 * any file changes, by `mandrel sync`, npm's postinstall and `mandrel migrate`,
 * and told which release to install first. Each case runs the real commands
 * over a temp project that has a newer `node_modules/mandrel` installed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { runPostinstall } from '../../../bin/postinstall.js';
import { runMigrate } from '../migrate.js';
import sync, { runSync, SYNC_REFUSED_EXIT_CODE } from '../sync.js';
import update from '../update.js';

const RETIRED_CONFIG = '{"delivery":{"routing":{"ceremonyProfile":"strict"}}}';

const MANDREL_BIN = fileURLToPath(
  new URL('../../../bin/mandrel.js', import.meta.url),
);

const PROJECT_MANIFEST = '{"devDependencies":{"mandrel":"^2.90.0"}}';

const roots = [];
afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop(), { recursive: true, force: true });
  }
});

/** @param {Record<string, string>} [files] added to an installed project. */
function makeProject(files = {}) {
  const root = makeTempDir('mandrel-sync-floor-');
  roots.push(root);
  const all = {
    'node_modules/mandrel/package.json':
      '{"name":"mandrel","version":"2.200.0"}',
    'node_modules/mandrel/.agents/instructions.md': '# new\n',
    '.agents/instructions.md': '# old\n',
    '.agentrc.json': RETIRED_CONFIG,
    'CLAUDE.md': '# rules\n',
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

/** Every file of the project with its text, to prove that nothing changed. */
const snapshot = (root) =>
  fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((ent) => ent.isFile())
    .map((ent) => path.join(ent.parentPath, ent.name))
    .sort()
    .map((file) => [path.relative(root, file), fs.readFileSync(file, 'utf8')]);

function makeIo(root) {
  const io = { out: '', err: '', code: null };
  io.seams = {
    cwd: () => root,
    write: (s) => {
      io.out += s;
    },
    writeErr: (s) => {
      io.err += s;
    },
    exit: (code) => {
      io.code = code;
    },
  };
  return io;
}

const DEPS = {
  ensureMergeDriver: () => null,
  load: async () => ({ generateProjections: () => {} }),
};

/** The commands that must refuse, each with the exit code it refuses with. */
const COMMANDS = {
  'mandrel sync': {
    code: SYNC_REFUSED_EXIT_CODE,
    run: (io) => sync([], { ...DEPS, ...io.seams }),
  },
  'mandrel sync --dry-run': {
    code: SYNC_REFUSED_EXIT_CODE,
    run: (io) => sync(['--dry-run'], { ...DEPS, ...io.seams }),
  },
  'mandrel migrate': {
    code: 1,
    run: (io) => runMigrate({ argv: [], ...io.seams }),
  },
  'mandrel migrate --dry-run': {
    code: 1,
    run: (io) => runMigrate({ argv: ['--dry-run'], ...io.seams }),
  },
};

function assertNamesTheWayOut(message, version) {
  assert.ok(message.includes(`this project is on Mandrel ${version}`), message);
  assert.match(message, /2\.97\.0 or later/);
  assert.match(message, /step back/);
  const steps = [
    'npm install mandrel@2.149.0\n',
    'npx mandrel sync\n',
    'npx mandrel update\n',
  ].map((step) => message.indexOf(step));
  assert.ok(!steps.includes(-1), message);
  assert.deepEqual(
    steps,
    steps.toSorted((a, b) => a - b),
    'in the order to run them',
  );
  assert.match(
    message,
    /`mandrel update` printed this, these steps replace any other advice it prints after them\.\n$/,
  );
}

/**
 * Runs `mandrel update` over the project, its sync phase being this checkout's
 * real `mandrel sync` in a child process.
 *
 * @param {object} io from {@link makeIo}
 * @param {string} currentVersion The version the update starts from.
 */
async function runUpdater(io, currentVersion) {
  const installs = [];
  const cacheDir = makeTempDir('mandrel-update-cache-');
  roots.push(cacheDir);
  await update([], {
    ...io.seams,
    currentVersion,
    cachePath: path.join(cacheDir, 'version-check.json'),
    versionRunner: () => '2.200.0',
    runInstall: (cmd) => {
      installs.push(cmd);
      return { status: 0, stderr: '' };
    },
    resolveBinScript: () => MANDREL_BIN,
  });
  return installs;
}

describe('a project below the support floor', () => {
  for (const [name, { code, run }] of Object.entries(COMMANDS)) {
    it(`is refused by \`${name}\` before any file changes`, async () => {
      const root = makeProject({ '.agents/.mandrel-version': '2.90.0\n' });
      const before = snapshot(root);
      const io = makeIo(root);
      await run(io);
      assert.equal(io.code, code);
      assertNamesTheWayOut(io.err, '2.90.0');
      assert.equal(io.out, '');
      assert.deepEqual(snapshot(root), before);
    });
  }

  for (const extra of [[], ['--dry-run']]) {
    it(`is refused by \`${['mandrel migrate --from', ...extra].join(' ')}\` for a version below it`, () => {
      const root = makeProject();
      const before = snapshot(root);
      const io = makeIo(root);
      const result = runMigrate({
        argv: ['--from', '2.96.3', '--to', '2.200.0', ...extra],
        ...io.seams,
      });
      assert.equal(io.code, 1);
      assert.equal(result.ok, false);
      assert.equal(result.action, 'refused');
      assertNamesTheWayOut(io.err, '2.96.3');
      assert.deepEqual(snapshot(root), before);
    });
  }

  it('is refused by `mandrel migrate --from` naming a supported version it is not on', () => {
    const root = makeProject({ '.agents/.mandrel-version': '2.90.0\n' });
    const before = snapshot(root);
    const io = makeIo(root);
    const result = runMigrate({
      argv: ['--from', '2.97.0', '--to', '2.200.0'],
      ...io.seams,
    });
    assert.equal(result.action, 'refused');
    assertNamesTheWayOut(io.err, '2.90.0');
    assert.deepEqual(snapshot(root), before);
  });

  it("is refused by npm's postinstall, which still exits 0 and gives no second advice", (t) => {
    const root = makeProject({ '.agents/.mandrel-version': '2.90.0\n' });
    const before = snapshot(root);
    let printed = '';
    t.mock.method(process.stderr, 'write', (s) => {
      printed += s;
      return true;
    });
    const io = makeIo(root);
    const result = runPostinstall({
      isSourceCheckout: () => false,
      initCwd: root,
      writeErr: io.seams.writeErr,
      exit: io.seams.exit,
    });
    assert.equal(io.code, 0);
    assert.equal(result.hinted, false);
    assertNamesTheWayOut(printed, '2.90.0');
    assert.equal(io.err, '');
    assert.deepEqual(snapshot(root), before);
  });

  it('is judged by the recorded migrated version, not by newer .agents/', () => {
    const root = makeProject({
      '.agents/.mandrel-version': '2.149.0\n',
      '.agents/.mandrel-migrated-version': '2.60.0\n',
    });
    const io = makeIo(root);
    assert.equal(runSync({ ...DEPS, ...io.seams }).refused, true);
    assertNamesTheWayOut(io.err, '2.60.0');
  });

  for (const [manager, files, command] of [
    ['pnpm', { 'pnpm-lock.yaml': '' }, 'pnpm add -D mandrel@2.149.0\n'],
    [
      'a pnpm workspace',
      { 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '' },
      'pnpm add -D mandrel@2.149.0 -w\n',
    ],
    ['yarn', { 'yarn.lock': '' }, 'yarn add -D mandrel@2.149.0\n'],
    ['bun', { 'bun.lock': '' }, 'bun add -d mandrel@2.149.0\n'],
  ]) {
    it(`is told the install command of ${manager}`, () => {
      const root = makeProject({
        '.agents/.mandrel-version': '2.90.0\n',
        ...files,
      });
      const io = makeIo(root);
      runSync({ ...DEPS, ...io.seams });
      assert.ok(io.err.includes(command), io.err);
    });
  }
});

describe('`mandrel update` when its sync fails', () => {
  for (const [name, currentVersion, installs] of [
    ['right after installing the release', '2.90.0', 1],
    ['on a release npm installed before it', '2.200.0', 0],
  ]) {
    it(`prints a refusal and nothing after it, ${name}`, async () => {
      const root = makeProject({
        'package.json': PROJECT_MANIFEST,
        '.agents/.mandrel-version': '2.90.0\n',
      });
      const before = snapshot(root);
      const io = makeIo(root);
      const ran = await runUpdater(io, currentVersion);
      assert.equal(ran.length, installs);
      assert.equal(io.code, 1);
      assert.match(io.err, /^mandrel: this project is on Mandrel 2\.90\.0/);
      assertNamesTheWayOut(io.err, '2.90.0');
      assert.doesNotMatch(io.err + io.out, /partly upgraded|mandrel doctor/);
      assert.doesNotMatch(io.out, /mandrel sync|✅/);
      assert.deepEqual(snapshot(root), before);
    });
  }

  it('keeps the generic message for any other failure', async () => {
    const root = makeProject({
      'package.json': PROJECT_MANIFEST,
      '.agents/.mandrel-version': '2.148.0\n',
    });
    fs.rmSync(path.join(root, 'node_modules', 'mandrel', '.agents'), {
      recursive: true,
    });
    const io = makeIo(root);
    await assert.rejects(runUpdater(io, '2.148.0'), {
      message:
        'mandrel update: `mandrel sync` from new binary exited non-zero — ' +
        'the project is only partly upgraded, so do not commit it. Fix the cause ' +
        'named above, then run `npx mandrel sync` and `npx mandrel doctor`.',
    });
    assert.match(io.err, /ships no \.agents\/ payload/);
  });
});

describe('a supported project given a `--from` below the floor', () => {
  it('is refused, and told what it records instead of being called old', () => {
    const root = makeProject({ '.agents/.mandrel-version': '2.148.0\n' });
    const before = snapshot(root);
    const io = makeIo(root);
    const result = runMigrate({
      argv: ['--from', '2.50.0', '--to', '2.200.0'],
      ...io.seams,
    });
    assert.equal(result.action, 'refused');
    assert.equal(io.code, 1);
    assert.doesNotMatch(io.err, /this project is on/);
    assert.match(io.err, /--from 2\.50\.0 is too old/);
    assert.match(io.err, /records 2\.148\.0.*`npx mandrel migrate` without/);
    assert.match(io.err, /npm install mandrel@2\.149\.0\n/);
    assert.deepEqual(snapshot(root), before);
  });
});

describe('a project the floor lets through', () => {
  for (const [name, files] of [
    ['is on 2.97.0', { '.agents/.mandrel-version': '2.97.0\n' }],
    ['is on a later version', { '.agents/.mandrel-version': '2.148.0\n' }],
    ['records no version', {}],
    ['records no readable version', { '.agents/.mandrel-version': 'junk\n' }],
    [
      'was migrated past the floor, whatever .agents/ says',
      {
        '.agents/.mandrel-version': '2.90.0\n',
        '.agents/.mandrel-migrated-version': '2.97.0\n',
      },
    ],
  ]) {
    it(`syncs and migrates when it ${name}`, async () => {
      const root = makeProject(files);
      const io = makeIo(root);
      await sync([], { ...DEPS, ...io.seams });
      runMigrate({ argv: [], ...io.seams });
      assert.equal(io.code, null, io.err);
      assert.equal(io.err, '');
      const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(read('.agents/instructions.md'), '# new\n');
      assert.deepEqual(JSON.parse(read('.agentrc.json')), { delivery: {} });
    });
  }

  it('installs into a project with no .agents/ yet', () => {
    const root = makeProject();
    fs.rmSync(path.join(root, '.agents'), { recursive: true });
    const io = makeIo(root);
    assert.equal(runSync({ ...DEPS, ...io.seams }).ok, true);
    assert.equal(io.code, null);
  });

  it('still takes the range an updater released before the floor passes', () => {
    const root = makeProject();
    const io = makeIo(root);
    const result = runMigrate({
      argv: ['--from', '2.97.0', '--to', '2.200.0'],
      ...io.seams,
    });
    assert.equal(result.action, 'migrated');
    assert.equal(io.code, null);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, '.agentrc.json'), 'utf8')),
      { delivery: {} },
    );
  });
});
