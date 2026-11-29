// The per-Story launch lock on a real filesystem.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { acquireLaunchLock } from '../../../.agents/scripts/lib/dispatch/launch-lock.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const configIn = (tempRoot) => ({ project: { paths: { tempRoot } } });

describe('launch lock', () => {
  it('is exclusive until released', () => {
    const config = configIn(makeTempDir('dispatch-lock-'));
    const release = acquireLaunchLock(7, { config });
    assert.equal(typeof release, 'function');
    assert.equal(acquireLaunchLock(7, { config }), null);
    assert.equal(typeof acquireLaunchLock(8, { config }), 'function');
    release();
    assert.equal(typeof acquireLaunchLock(7, { config }), 'function');
  });

  it('takes over a lock whose holder pid is dead', () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    acquireLaunchLock(7, { config, pid: 999_999 });
    const isAlive = (pid) => pid !== 999_999;
    const release = acquireLaunchLock(7, { config, isAlive });
    assert.equal(typeof release, 'function');
    const lock = path.join(tempRoot, 'dispatch', 'story-7.lock');
    assert.match(
      fs.readFileSync(lock, 'utf8'),
      new RegExp(`^${process.pid}\n`),
    );
  });

  it('puts back a live lock created after the dead holder was read', () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    const lock = path.join(tempRoot, 'dispatch', 'story-7.lock');
    acquireLaunchLock(7, { config, pid: 999_999 });
    const stale = fs.readFileSync(lock, 'utf8');
    fs.rmSync(lock);
    const live = acquireLaunchLock(7, { config });
    const held = fs.readFileSync(lock, 'utf8');
    let reads = 0;
    const fsImpl = {
      ...fs,
      readFileSync: (file, enc) =>
        file === lock && reads++ === 0 ? stale : fs.readFileSync(file, enc),
    };
    const isAlive = (pid) => pid !== 999_999;
    assert.equal(acquireLaunchLock(7, { config, fsImpl, isAlive }), null);
    assert.equal(fs.readFileSync(lock, 'utf8'), held);
    live();
    assert.equal(fs.existsSync(lock), false);
  });

  it('a release leaves a lock that another holder now owns', () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    const lock = path.join(tempRoot, 'dispatch', 'story-7.lock');
    const release = acquireLaunchLock(7, { config });
    fs.writeFileSync(lock, '1\nother\n');
    release();
    assert.equal(fs.readFileSync(lock, 'utf8'), '1\nother\n');
  });

  it('treats an unreadable holder pid as live', () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    fs.mkdirSync(path.join(tempRoot, 'dispatch'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'dispatch', 'story-7.lock'), '');
    assert.equal(acquireLaunchLock(7, { config }), null);
  });

  it("refuses when the dead holder's lock is moved or replaced by another contender first", () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    const isAlive = (pid) => pid !== 999_999;
    acquireLaunchLock(7, { config, pid: 999_999 });
    const lost = {
      ...fs,
      renameSync: () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    };
    assert.equal(acquireLaunchLock(7, { config, fsImpl: lost, isAlive }), null);
    const raced = {
      ...fs,
      readFileSync: (file, enc) =>
        String(file).endsWith('.stale') ? 'other' : fs.readFileSync(file, enc),
      linkSync: () => {
        throw Object.assign(new Error('taken'), { code: 'EEXIST' });
      },
    };
    const release = acquireLaunchLock(7, { config, fsImpl: raced, isAlive });
    assert.equal(typeof release, 'function');
  });

  it('rethrows a create failure other than an existing lock, and refuses an unreadable one', () => {
    const config = configIn(makeTempDir('dispatch-lock-'));
    const denied = {
      ...fs,
      openSync: () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    };
    assert.throws(
      () => acquireLaunchLock(7, { config, fsImpl: denied }),
      /denied/,
    );
    acquireLaunchLock(7, { config });
    const unreadable = {
      ...fs,
      readFileSync: () => {
        throw new Error('EIO');
      },
    };
    assert.equal(acquireLaunchLock(7, { config, fsImpl: unreadable }), null);
  });
});
