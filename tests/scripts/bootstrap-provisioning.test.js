/**
 * Exercises the cold-start provisioning phase (`provisionResources`) and the
 * install-ledger recording phase (`recordLedger`) of the collapsed bootstrap
 * orchestrator through their network-free paths:
 *
 *   - local `git init` + initial commit on a blank folder (real git in a
 *     temp dir — the function's own I/O boundary; no remote ever contacted),
 *   - idempotent re-run on an already-initialized repo,
 *   - loud failure (`exit: 1`) when git initialization is impossible,
 *   - the `--skip-github` guard that suppresses repo/project creation,
 *   - the existing-remote early return (no `gh` spawned),
 *   - applied-group resolution for the install ledger, including the
 *     github-admin demotion on a failed/errored GitHub bootstrap.
 *
 * Every GitHub-touching branch (`gh repo create`, `gh project create`,
 * `gh project link`) is structurally unreachable in these fixtures: either
 * `--skip-github` is set, the origin remote already resolves, or the
 * project answer is blank.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  provisionResources,
  recordLedger,
} from '../../.agents/scripts/bootstrap.js';
import {
  hashFile,
  LEDGER_RELATIVE_PATH,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { PHASE_GROUPS } from '../../.agents/scripts/lib/bootstrap/manifest.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const ANSWERS = Object.freeze({
  owner: 'acme',
  repo: 'widget',
  baseBranch: 'main',
  operatorHandle: 'octo',
  projectNumber: '',
});

const tmpDirs = [];

function makeTmpDir() {
  const dir = makeTempDir('bootstrap-prov-');
  tmpDirs.push(dir);
  return dir;
}

// Env with every `GIT_*` variable dropped. Under a husky pre-push from a
// linked worktree, git exports GIT_DIR pointing at the shared main gitdir —
// git under that env acts on the MAIN checkout instead of the fixture.
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: CLEAN_ENV });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe('provisionResources — local git provisioning (no network)', () => {
  it('initializes git with a first commit on a blank folder and honours --skip-github', async () => {
    const dir = makeTmpDir();
    const state = {
      projectRoot: dir,
      gitInitialized: false,
      flags: { 'skip-github': true },
      creation: { newRepo: true, newProject: true },
      answers: { ...ANSWERS },
    };
    const res = await provisionResources(state);
    assert.equal(res.ok, true);
    assert.equal(state.gitInitialized, true);
    assert.equal(git(['rev-parse', '--is-inside-work-tree'], dir).status, 0);
    assert.equal(git(['rev-parse', '--verify', 'HEAD'], dir).status, 0);
    assert.equal(git(['branch', '--show-current'], dir).stdout.trim(), 'main');
    assert.notEqual(git(['remote', 'get-url', 'origin'], dir).status, 0);
  });

  it('is idempotent on an already-initialized repo with commits', async () => {
    const dir = makeTmpDir();
    await provisionResources({
      projectRoot: dir,
      gitInitialized: false,
      flags: { 'skip-github': true },
      creation: { newRepo: false, newProject: false },
      answers: { ...ANSWERS },
    });
    const headBefore = git(['rev-parse', 'HEAD'], dir).stdout.trim();
    const res = await provisionResources({
      projectRoot: dir,
      gitInitialized: true,
      flags: { 'skip-github': true },
      creation: { newRepo: false, newProject: false },
      answers: { ...ANSWERS },
    });
    assert.equal(res.ok, true);
    assert.equal(git(['rev-parse', 'HEAD'], dir).stdout.trim(), headBefore);
  });

  it('halts with exit 1 when git initialization is impossible', async () => {
    const dir = makeTmpDir();
    const filePath = path.join(dir, 'not-a-directory');
    fs.writeFileSync(filePath, 'plain file', 'utf8');
    const res = await provisionResources({
      projectRoot: filePath,
      gitInitialized: false,
      flags: { 'skip-github': true },
      creation: { newRepo: false, newProject: false },
      answers: { ...ANSWERS },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exit, 1);
  });

  it('does NOT stage a pre-existing .env into the cold-start initial commit (Story #3894)', async () => {
    // Arrange — a cold-start folder that already carries secret-bearing files
    // BEFORE any .gitignore is seeded (gitignore seeding runs two phases later
    // in executeBootstrap, not in provisionResources).
    const dir = makeTmpDir();
    fs.writeFileSync(
      path.join(dir, '.env'),
      'GITHUB_TOKEN=ghp_supersecret\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.mcp.json'), '{"servers":{}}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'README.md'), '# real project\n', 'utf8');

    const res = await provisionResources({
      projectRoot: dir,
      gitInitialized: false,
      flags: { 'skip-github': true },
      creation: { newRepo: true, newProject: true },
      answers: { ...ANSWERS },
    });
    assert.equal(res.ok, true);

    // Assert — the initial commit is EMPTY: no tracked files at all, so the
    // immediately-following `gh repo create --push` cannot leak the secret.
    const tracked = git(['ls-files'], dir).stdout.trim();
    assert.equal(tracked, '', 'initial commit must track zero files');
    const status = git(['status', '--porcelain', '--', '.env'], dir).stdout;
    assert.match(status, /^\?\? \.env$/m);
    assert.equal(git(['rev-parse', '--verify', 'HEAD'], dir).status, 0);
  });

  it('returns ok on an existing repo with a wired origin remote without spawning gh', async () => {
    const dir = makeTmpDir();
    await provisionResources({
      projectRoot: dir,
      gitInitialized: false,
      flags: { 'skip-github': true },
      creation: { newRepo: false, newProject: false },
      answers: { ...ANSWERS },
    });
    git(
      ['remote', 'add', 'origin', 'https://example.invalid/acme/widget.git'],
      dir,
    );
    // skip-github NOT set: the no-creation path must early-return at the
    // existing-remote check and the blank project answer — no gh call.
    const res = await provisionResources({
      projectRoot: dir,
      gitInitialized: true,
      flags: {},
      creation: { newRepo: false, newProject: false },
      answers: { ...ANSWERS },
    });
    assert.equal(res.ok, true);
    assert.equal(
      git(['remote', 'get-url', 'origin'], dir).stdout.trim(),
      'https://example.invalid/acme/widget.git',
    );
  });
});

describe('recordLedger — applied phase groups', () => {
  function ledgerState(dir, { flags = {}, github, agentrc } = {}) {
    const report = {};
    if (github !== undefined) report.github = github;
    if (agentrc !== undefined) report.agentrc = agentrc;
    return {
      projectRoot: dir,
      flags,
      answers: { ...ANSWERS },
      report,
    };
  }

  function readLedger(dir) {
    return JSON.parse(
      fs.readFileSync(path.join(dir, LEDGER_RELATIVE_PATH), 'utf8'),
    );
  }

  function agentrcEntries(dir) {
    return readLedger(dir).entries.filter((e) => e.target === '.agentrc.json');
  }

  it('records every approved group when the GitHub bootstrap succeeded', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, {
      github: {
        branchProtection: { status: 'configured' },
        mergeMethods: { status: 'configured' },
      },
    });
    const res = recordLedger(state);
    assert.equal(res.ok, true);
    assert.equal(state.report.ledger.written, true);
    assert.ok(
      state.report.ledger.approvedGroups.includes(PHASE_GROUPS.GITHUB_ADMIN),
    );
    assert.ok(fs.existsSync(path.join(dir, LEDGER_RELATIVE_PATH)));
    assert.ok(readLedger(dir));
  });

  it('drops the github-admin group when the GitHub bootstrap errored', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, { github: { error: 'gh exploded' } });
    recordLedger(state);
    assert.equal(state.report.ledger.written, true);
    assert.ok(
      !state.report.ledger.approvedGroups.includes(PHASE_GROUPS.GITHUB_ADMIN),
    );
  });

  it('drops the github-admin group when a sub-mutation failed', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, {
      github: {
        branchProtection: { status: 'failed' },
        mergeMethods: { status: 'configured' },
      },
    });
    recordLedger(state);
    assert.ok(
      !state.report.ledger.approvedGroups.includes(PHASE_GROUPS.GITHUB_ADMIN),
    );
  });

  it('omits github-admin entries entirely under --skip-github', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, { flags: { 'skip-github': true } });
    recordLedger(state);
    assert.equal(state.report.ledger.written, true);
    assert.ok(readLedger(dir));
    assert.ok(
      !state.report.ledger.approvedGroups.includes(PHASE_GROUPS.GITHUB_ADMIN),
    );
  });

  // The live agentrc phase outcome is recorded as
  // `executedAction` so uninstall can distinguish a seeded file from a
  // pre-existing one and never delete operator content.
  it('records executedAction=seeded for .agentrc.json when the install authored it', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, {
      github: {
        branchProtection: { status: 'configured' },
        mergeMethods: { status: 'configured' },
      },
      agentrc: { action: 'seeded' },
    });
    recordLedger(state);
    for (const entry of agentrcEntries(dir)) {
      assert.equal(entry.executedAction, 'seeded');
    }
  });

  it('records the hash of the .agentrc.json as it stands at the end', () => {
    const dir = makeTmpDir();
    const file = path.join(dir, '.agentrc.json');
    const recorded = (action) => {
      recordLedger(ledgerState(dir, { agentrc: { action, path: file } }));
      return agentrcEntries(dir).map((entry) => entry.installedHash);
    };
    assert.deepEqual(recorded('seeded'), [undefined]);
    fs.writeFileSync(file, '{ "github": { "projectNumber": 7 } }\n');
    assert.deepEqual(recorded('seeded'), [hashFile(file)]);
    assert.deepEqual(recorded('already-present'), [undefined]);
  });

  it('records executedAction=already-present for a pre-existing .agentrc.json', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, {
      github: {
        branchProtection: { status: 'configured' },
        mergeMethods: { status: 'configured' },
      },
      agentrc: { action: 'already-present' },
    });
    recordLedger(state);
    const entries = agentrcEntries(dir);
    assert.ok(entries.length > 0, 'expected at least one .agentrc.json entry');
    for (const entry of entries) {
      assert.equal(entry.executedAction, 'already-present');
    }
  });

  it('omits executedAction when the report has no agentrc outcome', () => {
    const dir = makeTmpDir();
    const state = ledgerState(dir, {
      github: {
        branchProtection: { status: 'configured' },
        mergeMethods: { status: 'configured' },
      },
    });
    recordLedger(state);
    for (const entry of agentrcEntries(dir)) {
      assert.equal(
        Object.hasOwn(entry, 'executedAction'),
        false,
        'no agentrc outcome → no executedAction key',
      );
    }
  });
});
