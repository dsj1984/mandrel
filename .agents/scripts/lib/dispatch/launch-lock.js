/**
 * The per-Story launch lock: one `mandrel dispatch` action at a time, from
 * the verdict read to the record write. A lockfile beside the dispatch
 * record, created `O_EXCL` and holding the holder's pid.
 *
 * @module lib/dispatch/launch-lock
 */

import fs from 'node:fs';
import path from 'node:path';

import { dispatchRecordPath } from '../config/temp-paths.js';
import { isHolderAlive } from '../single-story-sweep/sweep-lock.js';

function createLock(file, pid, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(file, 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
  try {
    fsImpl.writeSync(fd, `${pid}\n`);
  } finally {
    fsImpl.closeSync(fd);
  }
  return true;
}

function holderOf(file, fsImpl) {
  try {
    return Number.parseInt(fsImpl.readFileSync(file, 'utf8'), 10);
  } catch {
    return null;
  }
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
  const file = dispatchRecordPath(storyId, config).replace(/\.json$/, '.lock');
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (createLock(file, pid, fsImpl)) {
      return () => fsImpl.rmSync(file, { force: true });
    }
    if (isAlive(holderOf(file, fsImpl)) !== false) return null;
    fsImpl.rmSync(file, { force: true });
  }
  return null;
}
