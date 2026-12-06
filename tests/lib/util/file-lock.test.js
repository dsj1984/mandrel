import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { withFileLock } from '../../../.agents/scripts/lib/util/file-lock.js';

const LIVE = `4242\nlive-holder\n`;

function lockIn(...segments) {
  return path.join(makeTempDir('file-lock-'), ...segments, 'store.json.lock');
}

/** A clock that only `sleep` advances, so a wait costs no wall time. */
function fakeTime(onSleep = () => {}) {
  let t = Date.now();
  const sleeps = [];
  return {
    sleeps,
    now: () => t,
    sleep: (ms) => {
      sleeps.push(ms);
      t += ms;
      onSleep(sleeps.length);
    },
  };
}

const alive = () => true;
const dead = () => false;

describe('withFileLock — acquire and release', () => {
  it('holds a pid-tagged lock for the critical section and removes it after', () => {
    const lock = lockIn('not', 'yet', 'there');
    const out = withFileLock(
      lock,
      () => {
        assert.match(fs.readFileSync(lock, 'utf8'), /^777\n[0-9a-f-]{36}\n$/);
        return 'value';
      },
      { pid: 777 },
    );
    assert.equal(out, 'value');
    assert.equal(fs.existsSync(lock), false);
  });

  it('removes the lock when the critical section throws', () => {
    const lock = lockIn();
    assert.throws(
      () =>
        withFileLock(lock, () => {
          throw new Error('section boom');
        }),
      /section boom/,
    );
    assert.equal(fs.existsSync(lock), false);
  });

  it('leaves a lock that is no longer its own', () => {
    const lock = lockIn();
    withFileLock(lock, () => fs.writeFileSync(lock, LIVE));
    assert.equal(fs.readFileSync(lock, 'utf8'), LIVE);
  });

  it('uses a fresh token per acquisition', () => {
    const lock = lockIn();
    const seen = [];
    for (let i = 0; i < 2; i++) {
      withFileLock(lock, () => seen.push(fs.readFileSync(lock, 'utf8')));
    }
    assert.notEqual(seen[0], seen[1]);
  });
});

describe('withFileLock — contention', () => {
  it('waits for a live holder to release, then runs', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, LIVE);
    const time = fakeTime((n) => {
      if (n === 2) fs.rmSync(lock);
    });
    let ran = 0;
    withFileLock(lock, () => ran++, { ...time, isAlive: alive, retryMs: 10 });
    assert.equal(ran, 1);
    assert.deepEqual(time.sleeps, [10, 10]);
    assert.equal(fs.existsSync(lock), false);
  });

  it('throws naming the lock after the wait budget, never running unlocked', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, LIVE);
    const time = fakeTime();
    let ran = 0;
    assert.throws(
      () =>
        withFileLock(lock, () => ran++, {
          ...time,
          isAlive: alive,
          waitMs: 100,
          retryMs: 25,
        }),
      (err) => err.message.includes(lock) && /timed out after 100ms/.test(err),
    );
    assert.equal(ran, 0);
    assert.equal(time.sleeps.length, 4);
    assert.equal(fs.readFileSync(lock, 'utf8'), LIVE, 'holder lock untouched');
  });

  for (const code of ['EPERM', 'EBUSY']) {
    it(`treats a create failing ${code} as contention`, () => {
      const lock = lockIn();
      let failures = 1;
      const fsImpl = {
        ...fs,
        writeFileSync: (...args) => {
          if (failures-- > 0) throw Object.assign(new Error(code), { code });
          return fs.writeFileSync(...args);
        },
      };
      const time = fakeTime();
      assert.equal(
        withFileLock(lock, () => 'ran', { ...time, fsImpl }),
        'ran',
      );
      assert.equal(time.sleeps.length, 1);
    });
  }

  it('propagates any other create error', () => {
    const fsImpl = {
      ...fs,
      writeFileSync: () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    };
    assert.throws(() => withFileLock(lockIn(), () => {}, { fsImpl }), /denied/);
  });
});

describe('withFileLock — takeover', () => {
  it('takes over a lock whose holder is not alive', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, LIVE);
    const pids = [];
    const time = fakeTime();
    const out = withFileLock(lock, () => 'ran', {
      ...time,
      isAlive: (pid) => {
        pids.push(pid);
        return false;
      },
    });
    assert.equal(out, 'ran');
    assert.deepEqual(pids, [4242]);
    assert.deepEqual(time.sleeps, []);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), [], 'nothing left');
  });

  it('takes over a live-looking lock older than the staleness window', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, LIVE);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const time = fakeTime();
    assert.equal(
      withFileLock(lock, () => 'ran', { ...time, isAlive: alive }),
      'ran',
    );
    assert.deepEqual(time.sleeps, []);
  });

  it('counts an unreadable holder pid as live until the age rule fires', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, 'garbage');
    const opts = { waitMs: 50, staleMs: 1000, retryMs: 25 };
    let ran = 0;
    assert.throws(
      () => withFileLock(lock, () => ran++, { ...fakeTime(), ...opts }),
      /timed out/,
    );
    assert.equal(ran, 0);
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(lock, old, old);
    withFileLock(lock, () => ran++, { ...fakeTime(), ...opts });
    assert.equal(ran, 1);
  });

  it('puts back a lock another contender created during the takeover', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, `1\ndead-holder\n`);
    const fsImpl = {
      ...fs,
      renameSync: (from, to) => {
        // The dead holder's lock is replaced between observation and rename.
        fs.writeFileSync(from, LIVE);
        return fs.renameSync(from, to);
      },
    };
    let ran = 0;
    assert.throws(
      () =>
        withFileLock(lock, () => ran++, {
          ...fakeTime(),
          fsImpl,
          isAlive: (pid) => pid !== 1,
          waitMs: 40,
        }),
      /timed out/,
    );
    assert.equal(ran, 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), LIVE);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), [path.basename(lock)]);
  });

  it('keeps waiting when the takeover rename loses to another contender', () => {
    const lock = lockIn();
    fs.writeFileSync(lock, LIVE);
    const fsImpl = {
      ...fs,
      renameSync: () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    };
    assert.throws(
      () =>
        withFileLock(lock, () => {}, {
          ...fakeTime(),
          fsImpl,
          isAlive: dead,
          waitMs: 40,
        }),
      /timed out/,
    );
  });
});
