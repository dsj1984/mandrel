import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import * as git from '../../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  listProcessCwds,
  liveProcessReason,
  uniqueWorkReason,
} from '../../../.agents/scripts/lib/worktree/removal-guards.js';
import { makeGitRepo } from '../../fixtures/git-fixture.js';

const tmpDirs = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function run(cwd, ...args) {
  const res = git.gitSpawn(cwd, ...args);
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

describe('uniqueWorkReason', () => {
  function pushedRepo() {
    const repo = fs.realpathSync.native(makeGitRepo({ prefix: 'guards-' }));
    const remote = makeTempDir('guards-remote-');
    tmpDirs.push(repo, remote);
    run(remote, 'init', '-q', '--bare');
    run(repo, 'remote', 'add', 'origin', remote);
    run(repo, 'push', '-q', 'origin', 'main');
    const rec = { path: repo, head: run(repo, 'rev-parse', 'HEAD') };
    return { repo, rec };
  }

  it('passes a clean tree whose commit a remote holds', () => {
    const { rec } = pushedRepo();
    assert.equal(uniqueWorkReason(rec, git), null);
  });

  it('trips on an uncommitted file, tracked or not', () => {
    const { repo, rec } = pushedRepo();
    fs.writeFileSync(path.join(repo, 'wip.txt'), 'x');
    assert.equal(uniqueWorkReason(rec, git), 'dirty-tree');
  });

  it('trips on a commit no remote holds, or a record without a commit', () => {
    const { repo, rec } = pushedRepo();
    run(repo, 'remote', 'remove', 'origin');
    assert.equal(uniqueWorkReason(rec, git), 'unpushed-commits');
    assert.equal(
      uniqueWorkReason({ ...rec, head: null }, git),
      'unpushed-commits',
    );
  });

  it('trips when git cannot answer', () => {
    const failing = (failed) => ({
      gitSpawn: (_cwd, cmd) => ({
        status: cmd === failed ? 128 : 0,
        stdout: '',
      }),
    });
    const rec = { path: '/r/wt', head: 'abc' };
    assert.equal(uniqueWorkReason(rec, failing('status')), 'dirty-tree');
    assert.equal(
      uniqueWorkReason(rec, failing('for-each-ref')),
      'unpushed-commits',
    );
  });
});

describe('liveProcessReason', () => {
  it('trips on the tree itself and anything below it, never on a sibling', () => {
    const dir = makeTempDir('guards-live-');
    tmpDirs.push(dir);
    const wt = path.join(dir, 'story-1');
    const reason = (cwd) => liveProcessReason(wt, [cwd], process.platform);
    assert.equal(reason(wt), 'live-process');
    assert.equal(reason(path.join(wt, 'src')), 'live-process');
    assert.equal(reason(path.join(dir, 'story-10')), null);
    assert.equal(reason(dir), null);
  });

  it('is skipped where the platform lists no working directories', () => {
    assert.equal(listProcessCwds({ platform: 'win32' }), null);
    assert.equal(liveProcessReason('/wt', null, 'win32'), null);
  });

  it('sees a real process working inside the tree', {
    skip: !['linux', 'darwin'].includes(process.platform),
  }, async () => {
    const dir = makeTempDir('guards-proc-');
    tmpDirs.push(dir);
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)"],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      await new Promise((resolve) => child.stdout.once('data', resolve));
      const seen = liveProcessReason(dir, listProcessCwds(), process.platform);
      assert.equal(seen, 'live-process');
    } finally {
      child.kill();
    }
  });
});

describe('listProcessCwds', () => {
  it('listProcessCwds reads /proc on Linux, lsof on macOS, nothing on Windows', () => {
    const fakeFs = {
      readdirSync: () => ['1', '2', 'self'],
      readlinkSync: (p) => {
        if (p === '/proc/2/cwd') throw new Error('EACCES');
        return '/work/a';
      },
    };
    assert.deepEqual(listProcessCwds({ platform: 'linux', fsImpl: fakeFs }), [
      '/work/a',
    ]);
    const spawn = () => ({ status: 0, stdout: 'p1\nfcwd\nn/work/b\np2\nn/c' });
    assert.deepEqual(listProcessCwds({ platform: 'darwin', spawn }), [
      '/work/b',
      '/c',
    ]);
    assert.equal(
      listProcessCwds({ platform: 'darwin', spawn: () => ({ stdout: '' }) }),
      null,
    );
    assert.equal(listProcessCwds({ platform: 'win32' }), null);
  });
});
