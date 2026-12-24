/**
 * Golden-path update-cycle test: the ordered cycle an operator walks, and the
 * staging line it closes with, over a real git repository.
 *
 * Tier: contract (testing-standards § Contract). npm, the registry and the
 * spawned phases are stubs that write what the real ones write; git is real,
 * because the line under test is derived from its index and worktree.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  defaultVersionRunner,
  resolveInstallCmd,
  runUpdate,
} from '../../lib/cli/update.js';
import { isStale } from '../../lib/cli/version-check.js';

const CURRENT_VERSION = '1.43.0';
const TARGET_VERSION = '1.44.0';
const NEUTRAL =
  'Review the working tree and commit the upgrade (git not available to report what changed).';

// A git hook exports GIT_DIR, which would point these scratch repositories at
// the checkout under test.
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

/**
 * A consumer project whose `files` are committed. `root` is where the updater
 * runs, a subfolder of the repository when `dir` is given.
 */
function makeConsumer(t, files = {}, { dir = '' } = {}) {
  const repo = makeTempDir('mandrel-golden-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const root = path.join(repo, dir);
  const git = (...args) => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args],
      { cwd: root, encoding: 'utf8', env: ENV },
    );
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  const write = (rel, body) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  fs.mkdirSync(root, { recursive: true });
  git('init', '-q', repo);
  for (const [rel, body] of Object.entries({
    'package.json': '{"v":0}',
    'package-lock.json': '{"v":0}',
    ...files,
  })) {
    write(rel, body);
  }
  git('add', '-A', '-f');
  git('commit', '-qm', 'init');
  return { root, git, write };
}

/**
 * Run the updater over `consumer`. `install` and `sync` stand in for what
 * those phases write; by default the install moves the manifest pair.
 */
async function drive(
  { root, write },
  { install, sync = () => {}, drift = false, phaseOk = () => true } = {},
) {
  const calls = [];
  const out = [];
  const err = [];
  let exitCode = null;
  const result = await runUpdate({
    argv: [],
    currentVersion: drift ? TARGET_VERSION : CURRENT_VERSION,
    resolveTargetVersion: async () => TARGET_VERSION,
    checkDrift: () => drift,
    cwd: () => root,
    resolveBinScript: () => '/fake/mandrel.js',
    npmUpdate: async (version) => {
      calls.push(`npm-update:${version}`);
      write('package.json', '{"v":1}');
      write('package-lock.json', '{"v":1}');
      install?.();
    },
    spawnPhase: async (phase) => {
      calls.push(phase);
      if (phase === 'sync') sync();
      return { ok: phaseOk(phase), stdout: '', stderr: '' };
    },
    surfaceChangelog: async (version) => {
      calls.push(`changelog:${version}`);
    },
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: (code) => {
      exitCode = code;
    },
  });
  return { result, calls, exitCode, out: out.join(''), err: err.join('') };
}

/** The paths of the printed `git add` line, or `null` without one. */
const addedPaths = (out) => /git add (.*)$/m.exec(out)?.[1].split(' ') ?? null;

describe('update golden path', () => {
  it('drives npm-update → sync → doctor → changelog, and commits nothing', async (t) => {
    const consumer = makeConsumer(t);
    const { result, calls, exitCode, out, err } = await drive(consumer);

    assert.deepEqual(calls, [
      `npm-update:${TARGET_VERSION}`,
      'sync',
      'doctor',
      `changelog:${TARGET_VERSION}`,
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.action, 'updated');
    assert.deepEqual(result.stepsRun, ['npm-update', 'runSync', 'doctor']);
    assert.equal(exitCode, null);
    assert.equal(err, '');
    assert.equal(
      out,
      `Updating v${CURRENT_VERSION} → v${TARGET_VERSION}…\n` +
        `✅  Updated to v${TARGET_VERSION}. The upgrade is NOT staged. ` +
        'Review and stage it: git add package.json package-lock.json\n',
    );
    assert.equal(consumer.git('rev-list', '--count', 'HEAD').trim(), '1');
    assert.equal(consumer.git('diff', '--cached', '--name-only'), '');
  });

  it('prints no staging line when doctor fails', async (t) => {
    const { result, out, err, exitCode } = await drive(makeConsumer(t), {
      phaseOk: (phase) => phase !== 'doctor',
    });
    assert.equal(result.action, 'doctor-failed');
    assert.equal(exitCode, 1);
    assert.equal(addedPaths(out), null);
    assert.match(err, /before you commit/);
  });
});

describe('update staging line — every tracked file the upgrade changed', () => {
  const CONFIG = '.agentrc.json';

  it('names a config a migration rewrote, and leaves out one it did not', async (t) => {
    const files = { [CONFIG]: '{"old":true}' };
    const rewritten = makeConsumer(t, files);
    const { out } = await drive(rewritten, {
      sync: () => rewritten.write(CONFIG, '{}'),
    });
    assert.deepEqual(addedPaths(out), [
      'package.json',
      'package-lock.json',
      CONFIG,
    ]);

    // Edited by the operator beforehand, and untouched by the upgrade.
    const untouched = makeConsumer(t, files);
    untouched.write(CONFIG, '{"mine":true}');
    const second = await drive(untouched);
    assert.deepEqual(addedPaths(second.out), [
      'package.json',
      'package-lock.json',
    ]);
  });

  it('names a tracked generated tree as one folder, new files included', async (t) => {
    const consumer = makeConsumer(t, {
      '.agents/a.md': 'v0',
      '.agents/b.md': 'v0',
      '.claude/commands/x.md': 'v0',
      '.claude/settings.json': '{}',
    });
    const { out } = await drive(consumer, {
      sync: () => {
        consumer.write('.agents/a.md', 'v1');
        consumer.write('.agents/b.md', 'v1');
        consumer.write('.claude/commands/new.md', 'v1');
        // Untracked here, so not this project's to commit.
        consumer.write('.codex/agents/mandrel-auditor.toml', 'v1');
      },
    });
    assert.deepEqual(addedPaths(out), [
      'package.json',
      'package-lock.json',
      '.agents/',
      '.claude/commands/',
    ]);
    consumer.git('add', ...addedPaths(out));
    assert.match(consumer.git('status', '--porcelain'), /^\?\? \.codex\/\n$/m);
  });

  it('names an entry doc folded into a new AGENTS.md, and the line works in git', async (t) => {
    const consumer = makeConsumer(t, { 'CLAUDE.md': '# rules\n' });
    const { out } = await drive(consumer, {
      sync: () => {
        fs.rmSync(path.join(consumer.root, 'CLAUDE.md'));
        consumer.write('AGENTS.md', '# rules\n');
      },
    });
    assert.deepEqual(addedPaths(out), [
      'package.json',
      'package-lock.json',
      'AGENTS.md',
      'CLAUDE.md',
    ]);
    consumer.git('add', ...addedPaths(out));
    assert.equal(consumer.git('diff', '--name-only'), '');
  });

  it('leaves out an untracked file and a deletion git already staged', async (t) => {
    const consumer = makeConsumer(t, { 'gone.json': '{}' });
    const { out } = await drive(consumer, {
      install: () => {
        consumer.write('scratch.txt', 'x');
        consumer.git('rm', '-q', 'gone.json');
      },
    });
    assert.deepEqual(addedPaths(out), ['package.json', 'package-lock.json']);
  });

  it('gives paths from the project folder, quoted for the shell', async (t) => {
    const consumer = makeConsumer(
      t,
      { "it's a file.md": 'v0', '../pnpm-lock.yaml': 'v0' },
      { dir: 'apps/web' },
    );
    const { out } = await drive(consumer, {
      sync: () => {
        consumer.write("it's a file.md", 'v1');
        consumer.write('../pnpm-lock.yaml', 'v1');
      },
    });
    const line = /git add .*$/m.exec(out)[0];
    assert.equal(
      line,
      "git add package.json package-lock.json ../pnpm-lock.yaml 'it'\\''s a file.md'",
    );
  });

  it('says so when the package manager staged all of it', async (t) => {
    const consumer = makeConsumer(t);
    const { out } = await drive(consumer, {
      install: () => consumer.git('add', '-A'),
    });
    assert.match(
      out,
      /The upgrade is staged for review \(package\.json, package-lock\.json\)\.\n$/,
    );
  });

  it('is not staged when only part of it is', async (t) => {
    const consumer = makeConsumer(t);
    const { out } = await drive(consumer, {
      install: () => consumer.git('add', 'package.json'),
    });
    assert.deepEqual(addedPaths(out), ['package.json', 'package-lock.json']);
  });

  it('falls back to a neutral line outside a repository', async (t) => {
    const root = makeTempDir('mandrel-no-repo-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (rel, body) => fs.writeFileSync(path.join(root, rel), body);
    const { result, out, err } = await drive({ root, write });
    assert.equal(result.ok, true);
    assert.equal(err, '');
    assert.ok(out.endsWith(`Updated to v${TARGET_VERSION}. ${NEUTRAL}\n`), out);
  });
});

describe('update — staged changes before the run', () => {
  it('warns without stopping, and reports a pair the install rewrote as not staged', async (t) => {
    const consumer = makeConsumer(t);
    consumer.write('package.json', '{"mine":1}');
    consumer.git('add', 'package.json');
    const { result, out, err } = await drive(consumer);
    assert.match(err, /index already has staged changes/);
    assert.equal(result.action, 'updated');
    assert.deepEqual(addedPaths(out), ['package.json', 'package-lock.json']);
  });

  it('does not warn about unstaged or untracked files', async (t) => {
    const consumer = makeConsumer(t);
    consumer.write('package.json', '{"mine":1}');
    consumer.write('notes.txt', 'x');
    assert.equal((await drive(consumer)).err, '');
  });
});

describe('update with nothing newer to install', () => {
  it('runs the sync alone and names what it changed', async (t) => {
    const consumer = makeConsumer(t, { '.agents/a.md': 'v0' });
    const { result, calls, out } = await drive(consumer, {
      drift: true,
      sync: () => consumer.write('.agents/a.md', 'v1'),
    });
    assert.deepEqual(calls, ['sync']);
    assert.equal(result.action, 'resynced');
    assert.deepEqual(addedPaths(out), ['.agents/']);
  });

  it('says nothing about staging when no tracked file changed', async (t) => {
    const consumer = makeConsumer(t);
    const { out } = await drive(consumer, {
      drift: true,
      sync: () => consumer.write('.agents/a.md', 'v1'),
    });
    assert.ok(
      out.endsWith(`Synced (v${TARGET_VERSION} is already the newest).\n`),
      out,
    );
  });
});

// The version string reaches an install shell command, so only semver may
// travel from the cache or `npm view` into it.
describe('update target — semver only', () => {
  const HOSTILE = '1.0.0; touch x';

  it('AC-3: a cache holding a non-semver latestVersion is re-probed', async () => {
    const dir = makeTempDir('mandrel-update-cache-');
    const cachePath = path.join(dir, 'version-check.json');
    const now = new Date('2026-11-28T00:00:00Z');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({ latestVersion: HOSTILE, checkedAt: now.toISOString() }),
    );
    let probes = 0;
    try {
      const result = await isStale({
        cachePath,
        now,
        runner: () => {
          probes += 1;
          return '2.130.0';
        },
      });
      assert.equal(probes, 1);
      assert.equal(result.latestVersion, '2.130.0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a non-semver `npm view` result', () => {
    const spawnSync = () => ({ status: 0, stdout: `${HOSTILE}\n`, stderr: '' });
    assert.throws(() => defaultVersionRunner({ spawnSync }), /semver/);
  });

  it('AC-4: resolveInstallCmd throws on a non-semver target', () => {
    for (const override of [undefined, 'npm i mandrel@{target}']) {
      assert.throws(() => resolveInstallCmd(HOSTILE, override), /semver/);
    }
    assert.equal(
      resolveInstallCmd('2.130.0-beta.1'),
      'npm install mandrel@2.130.0-beta.1',
    );
  });
});
