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
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\n`);
  });

  it('treats an unreadable holder pid as live', () => {
    const tempRoot = makeTempDir('dispatch-lock-');
    const config = configIn(tempRoot);
    fs.mkdirSync(path.join(tempRoot, 'dispatch'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'dispatch', 'story-7.lock'), '');
    assert.equal(acquireLaunchLock(7, { config }), null);
  });
});
