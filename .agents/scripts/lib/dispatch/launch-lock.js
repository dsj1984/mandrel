/**
 * The per-Story launch lock: one `mandrel dispatch` action at a time, from
 * the verdict read to the record write. A lockfile beside the dispatch
 * record, created `O_EXCL` and holding the holder's pid.
 *
 * @module lib/dispatch/launch-lock
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { dispatchRecordPath } from '../config/temp-paths.js';
import { isHolderAlive } from '../single-story-sweep/sweep-lock.js';

function createLock(file, token, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(file, 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
  try {
    fsImpl.writeSync(fd, token);
  } finally {
    fsImpl.closeSync(fd);
  }
  return true;
}

function contentsOf(file, fsImpl) {
  try {
    return String(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Move a dead holder's lock aside. The rename is atomic, so of two contenders
 * only one moves the file; a file that no longer holds what was observed is
 * a live lock created in between, and is put back.
 */
function takeOver(file, observed, fsImpl) {
  const aside = `${file}.${randomUUID()}.stale`;
  if (!moved(file, aside, fsImpl)) return;
  if (contentsOf(aside, fsImpl) !== observed) putBack(aside, file, fsImpl);
  fsImpl.rmSync(aside, { force: true });
}

function moved(from, to, fsImpl) {
  try {
    fsImpl.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function putBack(aside, file, fsImpl) {
  try {
    fsImpl.linkSync(aside, file);
  } catch {
    // A lock created since the move wins; the moved one is gone.
  }
}

const lockPathOf = (storyId, config) =>
  dispatchRecordPath(storyId, config).replace(/\.json$/, '.lock');

/** Whether the lock's current holder pid is not known to be dead. */
function heldByLive(observed, isAlive) {
  return isAlive(Number.parseInt(observed ?? '', 10)) !== false;
}

/**
 * Take the Story's launch lock. A lock whose holder pid is dead is taken over
 * once; an unreadable pid counts as live.
 *
 * @param {number} storyId
 * @param {{ config?: object, fsImpl?: typeof fs, pid?: number,
 *   isAlive?: typeof isHolderAlive }} [opts]
 * @returns {(() => void)|null} The release, or `null` while another holds it.
 */
export function acquireLaunchLock(
  storyId,
  { config, fsImpl = fs, pid = process.pid, isAlive = isHolderAlive } = {},
) {
  const file = lockPathOf(storyId, config);
  const token = `${pid}\n${randomUUID()}\n`;
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createLock(file, token, fsImpl))
      return () => release(file, token, fsImpl);
    const observed = contentsOf(file, fsImpl);
    if (heldByLive(observed, isAlive)) return null;
    takeOver(file, observed, fsImpl);
  }
  return null;
}

/** Remove the lock only while it is still this holder's. */
function release(file, token, fsImpl) {
  if (contentsOf(file, fsImpl) === token) fsImpl.rmSync(file, { force: true });
}
