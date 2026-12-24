/**
 * What a worktree would lose if it were removed now: uncommitted files,
 * commits no remote holds, or a live process working inside it. Each check
 * returns the reason that trips, else `null`; a probe that fails trips.
 */

import fs from 'node:fs';
import { spawnCapture } from '../child-exec.js';
import { canonicalPath } from './canonical-path.js';
import { isInsideWorktree } from './inspector.js';

/**
 * Working directories of every visible process, or `null` where the platform
 * does not expose them (Windows) — callers then skip the live-process check.
 *
 * @param {{ platform?: string, fsImpl?: typeof fs, spawn?: Function }} [deps]
 */
export function listProcessCwds({
  platform = process.platform,
  fsImpl = fs,
  spawn = spawnCapture,
} = {}) {
  if (platform === 'linux') return linuxProcessCwds(fsImpl);
  if (platform === 'darwin') return darwinProcessCwds(spawn);
  return null;
}

function linuxProcessCwds(fsImpl) {
  let pids;
  try {
    pids = fsImpl.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  const cwds = [];
  for (const pid of pids) {
    try {
      cwds.push(fsImpl.readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      // Another user's process, or it exited — not ours to see.
    }
  }
  return cwds;
}

function darwinProcessCwds(spawn) {
  const res = spawn('lsof', ['-w', '-a', '-d', 'cwd', '-Fn']);
  if (!res || typeof res.stdout !== 'string' || res.stdout === '') return null;
  return res.stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1));
}

/**
 * Compared on canonical paths (8.3 short names, symlinks, case).
 *
 * @param {string[]|null} cwds from {@link listProcessCwds}; `null` skips the check
 * @returns {'live-process'|null}
 */
export function liveProcessReason(wtPath, cwds, platform) {
  const target = canonicalPath(wtPath);
  const inUse = (cwds ?? []).some((c) =>
    isInsideWorktree(canonicalPath(c), target, platform),
  );
  return inUse ? 'live-process' : null;
}

/**
 * @param {{ path: string, head?: string|null }} rec a `git worktree list` record
 * @param {{ gitSpawn: Function }} git
 * @returns {'dirty-tree'|'unpushed-commits'|null}
 */
export function uniqueWorkReason(rec, git) {
  const status = git.gitSpawn(rec.path, 'status', '--porcelain');
  if (status.status !== 0 || status.stdout.trim() !== '') return 'dirty-tree';
  if (!rec.head) return 'unpushed-commits';
  const refs = git.gitSpawn(
    rec.path,
    'for-each-ref',
    '--contains',
    rec.head,
    '--count=1',
    '--format=%(refname)',
    'refs/remotes/',
  );
  if (refs.status !== 0 || refs.stdout.trim() === '') {
    return 'unpushed-commits';
  }
  return null;
}
