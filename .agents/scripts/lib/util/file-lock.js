/**
 * A synchronous cross-process mutex: a lockfile created exclusively, holding
 * the holder's pid and a per-acquisition token.
 *
 * @module lib/util/file-lock
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isHolderAlive } from '../single-story-sweep/sweep-lock.js';
import { sleepSync } from './sleep.js';

const DEFAULTS = Object.freeze({
  waitMs: 5000,
  staleMs: 10_000,
  retryMs: 20,
});

// On Windows a create racing a release surfaces as EPERM or EBUSY.
const CONTENDED = new Set(['EEXIST', 'EPERM', 'EBUSY']);

/**
 * Run `fn` holding `lockPath`. A contended acquire waits up to `waitMs`, then
 * throws naming the lock; it never runs `fn` unlocked. A lock whose holder
 * pid is dead, or that is older than `staleMs`, is taken over.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {{ fsImpl?: object, pid?: number, isAlive?: (pid: number) => boolean|null,
 *   sleep?: (ms: number) => void, now?: () => number, waitMs?: number,
 *   staleMs?: number, retryMs?: number }} [opts]
 * @returns {T}
 */
export function withFileLock(lockPath, fn, opts = {}) {
  const o = {
    fsImpl: fs,
    pid: process.pid,
    isAlive: isHolderAlive,
    sleep: sleepSync,
    now: Date.now,
    ...DEFAULTS,
    ...opts,
  };
  const token = `${o.pid}\n${randomUUID()}\n`;
  o.fsImpl.mkdirSync(path.dirname(lockPath), { recursive: true });
  acquire(lockPath, token, o);
  try {
    return fn();
  } finally {
    release(lockPath, token, o.fsImpl);
  }
}

function acquire(file, token, o) {
  const deadline = o.now() + o.waitMs;
  for (;;) {
    if (createLock(file, token, o.fsImpl)) return;
    const observed = contentsOf(file, o.fsImpl);
    if (isAbandoned(file, observed, o)) {
      takeOver(file, observed, o.fsImpl);
      if (createLock(file, token, o.fsImpl)) return;
    }
    if (o.now() >= deadline) {
      throw new Error(
        `[file-lock] timed out after ${o.waitMs}ms waiting for lock ${file}`,
      );
    }
    o.sleep(o.retryMs);
  }
}

function createLock(file, token, fsImpl) {
  try {
    fsImpl.writeFileSync(file, token, { flag: 'wx' });
    return true;
  } catch (err) {
    if (CONTENDED.has(err?.code)) return false;
    throw err;
  }
}

function contentsOf(file, fsImpl) {
  try {
    return String(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** An unreadable holder pid counts as live until the age rule fires. */
function isAbandoned(file, observed, o) {
  if (observed === null) return false;
  if (o.isAlive(Number.parseInt(observed, 10)) === false) return true;
  try {
    return o.now() - o.fsImpl.statSync(file).mtimeMs > o.staleMs;
  } catch {
    return false;
  }
}

/**
 * Move the abandoned lock aside. The rename is atomic, so one contender moves
 * it; a moved file that no longer holds what was observed is a live lock
 * created in between, and is put back.
 */
function takeOver(file, observed, fsImpl) {
  const aside = `${file}.${randomUUID()}.stale`;
  try {
    fsImpl.renameSync(file, aside);
  } catch {
    return;
  }
  if (contentsOf(aside, fsImpl) !== observed) {
    try {
      fsImpl.linkSync(aside, file);
    } catch {
      // A lock created since the move wins; the moved one is gone.
    }
  }
  fsImpl.rmSync(aside, { force: true });
}

/** Remove the lock only while it is still this acquisition's. */
function release(file, token, fsImpl) {
  if (contentsOf(file, fsImpl) === token) {
    fsImpl.rmSync(file, { force: true, maxRetries: 3 });
  }
}
