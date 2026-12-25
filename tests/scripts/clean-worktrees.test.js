import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLASSES,
  dirSizeBytes,
  renderTable,
  runCleanWorktrees,
  runCleanWorktreesCli,
} from '../../.agents/scripts/clean-worktrees.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { canonicalPath } from '../../.agents/scripts/lib/worktree/canonical-path.js';
import { writeOwnership } from '../../.agents/scripts/lib/worktree/ownership.js';
import { copyGitRepo, makeGitTemplate } from '../fixtures/git-fixture.js';

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.agents/scripts/clean-worktrees.js',
);

const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    try {
      fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

function git(cwd, ...args) {
  const res = gitSpawn(cwd, ...args);
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

let template;
let mainHead;
let shared;

before(() => {
  template = makeGitTemplate({
    prefix: 'clean-wt-',
    files: { 'baseline.json': '{}\n' },
  });
  const remote = path.join(makeTempDir('clean-wt-remote-'), 'remote.git');
  git(template, 'init', '-q', '--bare', remote);
  git(template, 'remote', 'add', 'origin', remote);
  git(template, 'push', '-q', 'origin', 'main');
  mainHead = git(template, 'rev-parse', 'HEAD');
});

after(() => {
  for (const dir of shared ? [shared.repo, shared.outside] : []) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** One project for the tests that only classify — none of them removes a tree. */
function sharedProject() {
  shared ??= buildProject({ track: false });
  return shared;
}

/**
 * A project with one worktree per class and per kept-reason, plus an
 * `origin` remote so "reachable from a remote-tracking ref" is real.
 */
function buildProject({ track = true } = {}) {
  // Native realpath: the long-name spelling `git worktree list` reports.
  const repo = fs.realpathSync.native(copyGitRepo(template));
  const outside = fs.realpathSync.native(makeTempDir('clean-wt-outside-'));
  if (track) tmpDirs.push(repo, outside);

  const p = (...parts) => path.join(repo, ...parts);
  const add = (rel, ...extra) => git(repo, 'worktree', 'add', ...extra, rel);
  const paths = {
    closed: p('.worktrees', 'story-21'),
    open: p('.worktrees', 'story-22'),
    dirty: p('.worktrees', 'story-23'),
    unpushed: p('.worktrees', 'story-24'),
    merged: p('.worktrees', 'feat-merged'),
    unmerged: p('.worktrees', 'feat-open'),
    detached: p('.worktrees', 'wt-1'),
    host: p('.claude', 'worktrees', 'wt-2'),
    orphan: p('.worktrees', 'orphan-9'),
    external: path.join(outside, 'ext'),
  };
  add(paths.closed, '-b', 'story-21');
  add(paths.open, '-b', 'story-22');
  add(paths.dirty, '-b', 'story-23');
  add(paths.unpushed, '-b', 'story-24');
  add(paths.merged, '-b', 'feat-merged');
  add(paths.unmerged, '-b', 'feat-open');
  add(paths.detached, '--detach');
  add(paths.host, '--detach');
  add(paths.external, '-b', 'ext');
  // Off a story-<id> branch only the marker makes a tree Mandrel's; one that
  // names no Story leaves its branch or HEAD to decide.
  for (const own of [paths.merged, paths.unmerged, paths.detached]) {
    writeOwnership(own, { owner: 'mandrel' });
  }
  fs.writeFileSync(path.join(paths.dirty, 'wip.txt'), 'unsaved');
  fs.writeFileSync(path.join(paths.unpushed, 'new.txt'), 'local only');
  git(paths.unpushed, 'add', 'new.txt');
  git(
    paths.unpushed,
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=t',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'local',
  );
  fs.mkdirSync(paths.orphan, { recursive: true });
  fs.writeFileSync(path.join(paths.orphan, 'stale.txt'), 'x');

  const tickets = {
    21: { id: 21, state: 'closed', labels: ['agent::done'] },
    22: { id: 22, state: 'open', labels: ['agent::executing'] },
    23: { id: 23, state: 'closed', labels: [] },
    24: { id: 24, state: 'closed', labels: [] },
  };
  const deps = {
    cwd: repo,
    getTicket: async (id) => tickets[id],
    gh: { pr: { list: async () => [] } },
    prLookup: (branch) =>
      branch === 'feat-merged' ? [{ number: 1, headRefOid: mainHead }] : [],
    processCwds: [],
    sizeOf: () => 100,
    logger: { info() {}, warn() {}, error() {} },
  };
  return { repo, outside, paths, deps };
}

function byPath(result) {
  return Object.fromEntries(result.entries.map((e) => [e.path, e]));
}

describe('clean-worktrees — dry run (AC-2)', () => {
  it('puts every worktree in exactly one class or kept-reason and removes nothing', async () => {
    const { repo, paths, deps } = sharedProject();
    const result = await runCleanWorktrees(deps);

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.bytesReclaimed, 0);
    assert.equal(result.projectRoot, repo);
    for (const e of result.entries) {
      assert.equal(
        (e.class === null) !== (e.reason === null),
        true,
        `exactly one of class/reason for ${e.path}`,
      );
    }
    const got = byPath(result);
    const verdict = (p) => got[p].class ?? got[p].reason;
    assert.equal(verdict(repo), 'main-checkout');
    assert.equal(verdict(paths.closed), CLASSES.CLOSED_STORY);
    assert.equal(verdict(paths.open), 'story-open');
    assert.equal(verdict(paths.dirty), 'dirty-tree');
    assert.equal(verdict(paths.unpushed), 'unpushed-commits');
    assert.equal(verdict(paths.merged), CLASSES.MERGED_BRANCH);
    assert.equal(verdict(paths.unmerged), 'unmerged-branch');
    assert.equal(verdict(paths.detached), CLASSES.DETACHED);
    assert.equal(verdict(paths.orphan), CLASSES.ORPHAN_DIR);
    assert.equal(verdict(paths.host), 'host-owned');
    assert.equal(verdict(paths.external), 'host-owned');
    assert.equal(result.entries.length, 11, 'registered + orphan, no more');
    for (const p of Object.values(paths)) {
      assert.equal(fs.existsSync(p), true, `dry run kept ${p}`);
    }
    assert.match(renderTable(result), /Dry run — nothing removed/);
  });

  it('still offers a closed Story tree under reapOnSuccess: false', async () => {
    const { paths, deps } = sharedProject();
    const result = await runCleanWorktrees({
      ...deps,
      config: { delivery: { worktreeIsolation: { reapOnSuccess: false } } },
    });
    assert.equal(byPath(result)[paths.closed].class, CLASSES.CLOSED_STORY);
  });
});

describe('clean-worktrees — --execute --yes (AC-3, AC-4)', () => {
  it('removes closed-story, merged-branch and orphan-dir; the rest survive', async () => {
    const { paths, deps } = buildProject();
    const result = await runCleanWorktrees({
      ...deps,
      execute: true,
      yes: true,
    });
    const got = byPath(result);

    for (const gone of [paths.closed, paths.merged, paths.orphan]) {
      assert.equal(got[gone].action, 'removed', gone);
      assert.equal(fs.existsSync(gone), false, `${gone} removed`);
    }
    for (const kept of [
      paths.detached,
      paths.dirty,
      paths.unpushed,
      paths.open,
      paths.unmerged,
      paths.host,
      paths.external,
    ]) {
      assert.equal(fs.existsSync(kept), true, `${kept} survives`);
    }
    assert.equal(got[paths.detached].action, 'skipped');
    assert.equal(got[paths.detached].reason, 'detached-never-under-yes');
    for (const host of [paths.host, paths.external]) {
      assert.equal(got[host].action, 'kept');
      assert.equal(got[host].reason, 'host-owned');
    }
    assert.equal(result.bytesReclaimed, 300);
    assert.match(renderTable(result), /Reclaimed 300B/);
  });
});

describe('clean-worktrees — a landed Story', () => {
  it('removes its clean tree when its remote branch is gone, keeping the local branch', async () => {
    const { repo, paths, deps } = buildProject();
    const head = git(paths.unpushed, 'rev-parse', 'HEAD');
    const result = await runCleanWorktrees({
      ...deps,
      getTicket: async (id) => ({
        id,
        state: 'closed',
        labels: ['agent::done'],
      }),
      execute: true,
      yes: true,
    });
    const got = byPath(result);
    assert.equal(got[paths.unpushed].class, CLASSES.CLOSED_STORY);
    assert.equal(got[paths.unpushed].action, 'removed');
    assert.equal(fs.existsSync(paths.unpushed), false);
    assert.equal(git(repo, 'rev-parse', 'story-24'), head);
    assert.equal(got[paths.dirty].reason, 'dirty-tree');
    assert.equal(fs.existsSync(path.join(paths.dirty, 'wip.txt')), true);
  });

  it('offers a detached tree of a landed Story only for a per-entry yes', async () => {
    const { paths, deps } = buildProject();
    git(paths.closed, 'checkout', '-q', '--detach');
    writeOwnership(paths.closed, { owner: 'mandrel', storyId: 21 });
    const result = await runCleanWorktrees({
      ...deps,
      execute: true,
      yes: true,
    });
    const entry = byPath(result)[paths.closed];
    assert.equal(entry.class, CLASSES.DETACHED);
    assert.equal(entry.reason, 'detached-never-under-yes');
    assert.equal(fs.existsSync(paths.closed), true);
  });
});

describe('clean-worktrees — confirmation and live trees', () => {
  it('removes a detached tree only on a per-entry interactive yes', async () => {
    const { paths, deps } = buildProject();
    const asked = [];
    const result = await runCleanWorktrees({
      ...deps,
      execute: true,
      confirm: async (entry) => {
        asked.push(entry.class);
        return entry.class === CLASSES.DETACHED;
      },
    });
    const got = byPath(result);
    assert.equal(got[paths.detached].action, 'removed');
    assert.equal(fs.existsSync(paths.detached), false);
    assert.equal(got[paths.closed].reason, 'declined');
    assert.equal(fs.existsSync(paths.closed), true);
    assert.equal(asked.length, 4, 'asked once per candidate');
  });

  it('removes nothing under --execute with no --yes and no terminal', async () => {
    const { paths, deps } = sharedProject();
    const result = await runCleanWorktrees({ ...deps, execute: true });
    for (const e of result.entries.filter((x) => x.class)) {
      assert.equal(e.action, 'skipped');
      assert.equal(e.reason, 'needs-confirmation');
    }
    assert.equal(fs.existsSync(paths.orphan), true);
    assert.equal(result.bytesReclaimed, 0);
  });

  it('keeps trees the running process or a live process uses', async () => {
    const { paths, deps } = sharedProject();
    const result = await runCleanWorktrees({
      ...deps,
      runningPaths: [path.join(paths.closed, 'index.js')],
      processCwds: [path.join(paths.merged, 'sub'), paths.orphan],
    });
    const got = byPath(result);
    assert.equal(got[paths.closed].reason, 'running-from-tree');
    assert.equal(got[paths.merged].reason, 'live-process');
    assert.equal(got[paths.orphan].reason, 'live-process');
  });

  it('reports a failed removal instead of counting it', async () => {
    const { deps } = sharedProject();
    const result = await runCleanWorktrees({
      ...deps,
      execute: true,
      yes: true,
      removeFn: async () => ({ removed: false, reason: 'EBUSY' }),
    });
    const failed = result.entries.filter((e) => e.action === 'failed');
    assert.equal(failed.length, 3);
    assert.equal(failed[0].reason, 'remove-failed: EBUSY');
    assert.equal(result.bytesReclaimed, 0);
  });

  it('keeps a Story tree whose ticket read or PR lookup fails', async () => {
    const { paths, deps } = sharedProject();
    const result = await runCleanWorktrees({
      ...deps,
      getTicket: async () => {
        throw new Error('rate limited');
      },
      prLookup: () => {
        throw new Error('gh missing');
      },
    });
    const got = byPath(result);
    assert.equal(got[paths.closed].reason, 'provider-error: rate limited');
    assert.equal(got[paths.merged].reason, 'pr-lookup-failed: gh missing');
  });
});

describe('clean-worktrees — a tree that serves no Story', () => {
  it('keeps an unpushed commit there, and sizes trees and lists processes itself', async () => {
    const { paths, deps } = buildProject();
    fs.writeFileSync(path.join(paths.unmerged, 'new.txt'), 'local only');
    git(paths.unmerged, 'add', 'new.txt');
    git(
      paths.unmerged,
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '-m',
      'local',
    );
    const { sizeOf, processCwds, ...bare } = deps;
    const got = byPath(await runCleanWorktrees(bare));
    assert.equal(got[paths.unmerged].reason, 'unpushed-commits');
    assert.equal(got[paths.merged].class, CLASSES.MERGED_BRANCH);
    assert.ok(got[paths.closed].sizeBytes > 0);
  });
});

describe('clean-worktrees — CLI shell (AC-6)', () => {
  it('--help prints usage to stdout and exits 0 without enumerating', () => {
    const res = spawnSync(process.execPath, [SCRIPT, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_LOG_LEVEL: 'silent' },
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Usage: node \.agents\/scripts\/clean-worktrees/);
  });

  it('--help names what keeps a tree, without enumerating', async () => {
    const out = [];
    const res = await runCleanWorktreesCli(['--help'], {
      runImpl: () => assert.fail('must not enumerate'),
      write: (t) => out.push(t),
    });
    assert.equal(res, undefined);
    assert.match(out[0], /Always kept: /);
  });

  it('renders the table by default and JSON under --json', async () => {
    const out = [];
    const envelope = {
      kind: 'clean-worktrees',
      mode: 'dry-run',
      projectRoot: '/p',
      entries: [
        {
          path: '/p/.worktrees/story-1',
          branch: null,
          head: 'abcdef0123',
          class: CLASSES.DETACHED,
          reason: null,
          sizeBytes: 2048,
          action: 'candidate',
        },
      ],
      bytesReclaimed: 0,
    };
    const calls = [];
    const deps = {
      runImpl: async (args) => {
        calls.push(args);
        return envelope;
      },
      write: (t) => out.push(t),
      isTTY: true,
    };
    await runCleanWorktreesCli([], deps);
    assert.match(
      out[0],
      /detached\s+\.worktrees[\\/]story-1\s+2\.0KB\s+\(detached abcdef0\)/,
    );
    assert.equal(typeof calls[0].confirm, 'function', 'TTY → prompts');

    await runCleanWorktreesCli(['--json', '--execute', '--yes'], deps);
    assert.deepEqual(JSON.parse(out[1]), envelope);
    assert.equal(calls[1].confirm, null, 'JSON never prompts');
    assert.equal(calls[1].execute, true);
    assert.equal(calls[1].yes, true);
  });
});

describe('clean-worktrees — helpers', () => {
  it('canonicalPath maps every spelling of a tree to one identity', () => {
    const long = path.resolve('/long/runneradmin');
    const realpath = (p) => {
      if (p === path.resolve('/short/RUNNER~1')) return long;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    assert.equal(canonicalPath('/short/RUNNER~1', { realpath }), long);
    assert.equal(
      canonicalPath('/short/RUNNER~1/gone/file.js', { realpath }),
      path.join(long, 'gone', 'file.js'),
      'a missing tail canonicalises its nearest existing ancestor',
    );
    assert.equal(
      canonicalPath('/nowhere', { realpath }),
      path.resolve('/nowhere'),
    );
  });

  it('recognises a tree reached through a link as the same tree', async () => {
    const { paths, deps } = sharedProject();
    const aliasRoot = makeTempDir('clean-wt-alias-');
    tmpDirs.push(aliasRoot);
    const alias = path.join(aliasRoot, 'closed-alias');
    fs.symlinkSync(paths.closed, alias, 'junction');
    const result = await runCleanWorktrees({
      ...deps,
      runningPaths: [path.join(alias, 'index.js')],
    });
    assert.equal(byPath(result)[paths.closed].reason, 'running-from-tree');
    const live = await runCleanWorktrees({ ...deps, processCwds: [alias] });
    assert.equal(byPath(live)[paths.merged].class, CLASSES.MERGED_BRANCH);
    assert.equal(byPath(live)[paths.closed].reason, 'live-process');
  });

  it('dirSizeBytes uses du, else walks without following links', () => {
    assert.equal(
      dirSizeBytes('/x', {
        platform: 'darwin',
        spawn: () => ({ status: 0, stdout: '4\t/x' }),
      }),
      4096,
    );
    const dir = makeTempDir('clean-wt-size-');
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), '12345');
    fs.writeFileSync(path.join(dir, 'b.txt'), '123');
    assert.equal(dirSizeBytes(dir, { platform: 'win32' }), 8);
    assert.equal(
      dirSizeBytes(path.join(dir, 'missing'), { platform: 'win32' }),
      null,
    );
  });
});

describe('clean-worktrees — git worktree lock', () => {
  const run = (deps) =>
    runCleanWorktrees({ ...deps, execute: true, yes: true });

  it('keeps a locked tree with its untracked files, until it is unlocked', async () => {
    const { repo, paths, deps } = buildProject();
    const loose = path.join(paths.closed, 'notes.txt');
    fs.writeFileSync(loose, 'only here');
    git(repo, 'worktree', 'lock', '--reason', 'on loan', paths.closed);
    git(repo, 'worktree', 'lock', paths.merged);

    const got = byPath(await run(deps));
    for (const p of [paths.closed, paths.merged]) {
      assert.equal(got[p].action, 'kept');
      assert.match(got[p].reason, /^locked with git worktree lock/);
      assert.match(got[p].reason, /git worktree unlock "/);
      assert.equal(fs.existsSync(p), true);
    }
    assert.match(got[paths.closed].reason, /\(reason: on loan\)/);
    assert.equal(fs.readFileSync(loose, 'utf8'), 'only here');
    assert.equal(
      fs.existsSync(path.join(repo, '.worktrees', '.pending-cleanup.json')),
      false,
    );

    fs.rmSync(loose);
    for (const p of [paths.closed, paths.merged]) {
      git(repo, 'worktree', 'unlock', p);
    }
    const after = byPath(await run(deps));
    for (const p of [paths.closed, paths.merged]) {
      assert.equal(after[p].action, 'removed');
      assert.equal(fs.existsSync(p), false);
    }
  });

  it('keeps an unregistered folder that holds a locked worktree', async () => {
    const { repo, paths, deps } = buildProject();
    const inner = path.join(paths.orphan, 'inner');
    git(repo, 'worktree', 'add', '--detach', inner);
    git(repo, 'worktree', 'lock', inner);
    const entry = byPath(await run(deps))[paths.orphan];
    assert.equal(entry.action, 'kept');
    assert.match(entry.reason, /^holds a worktree locked .*inner"$/);
    assert.equal(fs.existsSync(inner), true);
  });

  it('keeps a tree locked after it was listed', async () => {
    const { repo, paths, deps } = buildProject();
    const result = await runCleanWorktrees({
      ...deps,
      execute: true,
      confirm: async (entry) => {
        if (entry.path !== paths.closed) return false;
        git(repo, 'worktree', 'lock', paths.closed);
        return true;
      },
    });
    const entry = byPath(result)[paths.closed];
    assert.equal(entry.action, 'kept');
    assert.match(entry.reason, /^locked with git worktree lock/);
    assert.equal(fs.existsSync(paths.closed), true);
    assert.equal(result.bytesReclaimed, 0);
  });

  it('still calls a locked host-owned tree host-owned', async () => {
    const { repo, paths, deps } = buildProject();
    git(repo, 'worktree', 'lock', paths.host);
    const entry = byPath(await runCleanWorktrees(deps))[paths.host];
    assert.equal(entry.reason, 'host-owned');
  });
});
