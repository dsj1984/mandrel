/**
 * What a worktree would lose if it were removed now — uncommitted files,
 * commits no remote holds, a live process working inside it — and the one
 * verdict on whether a Story's worktree may go. Each check returns the reason
 * that trips, else `null`; a probe that fails trips.
 */

import fs from 'node:fs';
import { spawnCapture } from '../child-exec.js';
import { gh as defaultGh } from '../gh-exec.js';
import { getStoryBranch } from '../git-utils.js';
import { AGENT_LABELS } from '../label-constants.js';
import { resolveStoryHeadPr } from '../orchestration/story-head-pr.js';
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
 * Uncommitted or untracked files in `wtPath`. The explicit untracked mode
 * overrides an operator's `status.showUntrackedFiles=no`, which would hide
 * unsaved files from the check.
 *
 * @param {Function} gitSpawn
 * @returns {{ ok: true, dirty: boolean } | { ok: false, reason: string }}
 */
export function readTreeStatus(wtPath, gitSpawn) {
  const res = gitSpawn(
    wtPath,
    'status',
    '--porcelain',
    '--untracked-files=normal',
  );
  if (res?.status !== 0) {
    const detail = (res?.stderr || res?.stdout || '').trim() || 'unknown';
    return { ok: false, reason: `status-failed: ${detail}` };
  }
  return { ok: true, dirty: (res.stdout ?? '').trim() !== '' };
}

/**
 * @param {{ path: string }} rec a `git worktree list` record
 * @param {{ gitSpawn: Function }} git
 * @returns {'dirty-tree'|null}
 */
export function dirtyReason(rec, git) {
  const status = readTreeStatus(rec.path, git.gitSpawn);
  return status.ok && !status.dirty ? null : 'dirty-tree';
}

/** @returns {'unpushed-commits'|null} `null` when a ref under `namespaces` holds HEAD. */
function unheldHeadReason(rec, git, namespaces) {
  if (!rec.head) return 'unpushed-commits';
  const refs = git.gitSpawn(
    rec.path,
    'for-each-ref',
    '--contains',
    rec.head,
    '--count=1',
    '--format=%(refname)',
    ...namespaces,
  );
  return refs.status === 0 && refs.stdout.trim() !== ''
    ? null
    : 'unpushed-commits';
}

/**
 * @param {{ path: string, head?: string|null }} rec a `git worktree list` record
 * @param {{ gitSpawn: Function }} git
 * @returns {'unpushed-commits'|null}
 */
export function unpushedReason(rec, git) {
  return unheldHeadReason(rec, git, ['refs/remotes/']);
}

/**
 * How far a Story has come, by its ticket: `agent::done` proves its work
 * landed, `closed` alone proves nothing, and an unreadable ticket is `open`.
 *
 * @param {{ state?: string|null, labels?: string[] }|null|undefined} ticket
 * @returns {'done'|'closed'|'open'}
 */
export function storyStanding(ticket) {
  if (ticket?.labels?.includes?.(AGENT_LABELS.DONE)) return 'done';
  return ticket?.state === 'closed' ? 'closed' : 'open';
}

/**
 * Whether a merged PR holds everything on the Story's branch. The PR speaks
 * for the branch, so a tree on any other commit is not covered by it.
 *
 * @returns {Promise<{ landed: boolean, unread?: string }>}
 */
async function landedByPr({ rec, storyId, repoRoot, git, gh = defaultGh }) {
  const storyBranch = getStoryBranch(storyId);
  try {
    const head = await resolveStoryHeadPr({
      gh,
      storyBranch,
      cwd: repoRoot,
      gitSpawnFn: git.gitSpawn,
    });
    if (head.kind === 'unknown') return { landed: false, unread: head.detail };
    const covered =
      rec.branch === storyBranch || rec.head === head.row?.headRefOid;
    return { landed: head.kind === 'landed' && covered };
  } catch (err) {
    return { landed: false, unread: err?.message ?? String(err) };
  }
}

/**
 * What removing the tree could lose. At `agent::done` its files are leftovers
 * and its branch outlives it, so only a detached HEAD no ref holds counts.
 */
function lossReason(standing, args) {
  const { rec, git, processCwds, platform } = args;
  if (standing === 'done') {
    return rec.detached
      ? unheldHeadReason(rec, git, ['refs/heads/', 'refs/remotes/'])
      : null;
  }
  return (
    dirtyReason(rec, git) ??
    unpushedReason(rec, git) ??
    liveProcessReason(rec.path, processCwds(), platform)
  );
}

/**
 * The one verdict on "may this Story's worktree go": yes once the Story
 * landed (`agent::done`, or closed with a merged PR that holds the branch),
 * yes for a Story closed any other way only when nothing would be lost, no
 * while it is open. Ownership and the running process are the caller's checks.
 *
 * @param {{
 *   rec: { path: string, branch?: string|null, head?: string|null, detached?: boolean },
 *   storyId: number,
 *   ticket: object|null|undefined,
 *   repoRoot: string,
 *   git: { gitSpawn: Function },
 *   gh?: object,
 *   processCwds: () => string[]|null,
 *   platform: NodeJS.Platform,
 * }} args
 * @returns {Promise<string|null>} why the tree stays, or `null` when it may go
 */
export async function storyTreeKeepReason(args) {
  const standing = storyStanding(args.ticket);
  if (standing === 'open') return 'story-open';
  // Already gone from disk: only the registration is left to remove.
  if (!fs.existsSync(args.rec.path)) return null;
  const loss = lossReason(standing, args);
  if (!loss) return null;
  const { landed, unread } = await landedByPr(args);
  if (landed) return null;
  return unread ? `${loss}; pr-lookup-failed: ${unread}` : loss;
}
