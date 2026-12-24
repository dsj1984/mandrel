/**
 * Who owns a linked worktree. Mandrel records `mandrel-worktree.json` in the
 * worktree's private git dir when it creates or adopts one: outside the
 * working tree, so status stays clean, and gone with the registration
 * whoever removes the worktree.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  LEGACY_WORKTREE_DIR,
  legacyStoryPath,
  managedStoryPath,
} from '../config/worktree-root.js';
import { isStoryBranch, parseStoryBranch } from '../git-utils.js';
import { canonicalPath } from './canonical-path.js';
import { isInsideWorktree, samePath } from './inspector.js';

const OWNERSHIP_FILE = 'mandrel-worktree.json';

/**
 * The private git dir a linked worktree's `.git` file names (what
 * `git rev-parse --git-dir` reports there); `null` for a main checkout or a
 * missing tree.
 *
 * @param {typeof fs} [fsImpl]
 */
function privateGitDir(wtPath, fsImpl = fs) {
  let text;
  try {
    text = fsImpl.readFileSync(path.join(wtPath, '.git'), 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? path.resolve(wtPath, match[1]) : null;
}

/** @returns {{ owner: 'mandrel'|'host', storyId: number, createdAt: string }|null} */
export function readOwnership(wtPath, fsImpl = fs) {
  const dir = privateGitDir(wtPath, fsImpl);
  if (!dir) return null;
  try {
    const rec = JSON.parse(
      fsImpl.readFileSync(path.join(dir, OWNERSHIP_FILE), 'utf8'),
    );
    return rec?.owner === 'mandrel' || rec?.owner === 'host' ? rec : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ owner: 'mandrel'|'host', storyId: number, now?: () => Date }} rec
 * @returns {string} the marker file written
 */
export function writeOwnership(
  wtPath,
  { owner, storyId, now = () => new Date() },
  fsImpl = fs,
) {
  const dir = privateGitDir(wtPath, fsImpl);
  if (!dir) {
    throw new Error(`worktree.ownership: ${wtPath} is not a linked worktree`);
  }
  const file = path.join(dir, OWNERSHIP_FILE);
  const record = { owner, storyId, createdAt: now().toISOString() };
  fsImpl.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/**
 * The Story a worktree serves: its `story-<id>` branch, else its marker.
 *
 * @param {{ path: string, branch?: string|null }} record
 * @returns {number|null}
 */
export function worktreeStoryId(record) {
  return (
    parseStoryBranch(record.branch) ??
    readOwnership(record.path)?.storyId ??
    null
  );
}

function atManagedLocation(wtPath, storyId, { mainRoot, managed, platform }) {
  const actual = canonicalPath(wtPath);
  return [
    managedStoryPath({ mainRoot, managed, storyId }),
    legacyStoryPath(mainRoot, storyId),
  ].some((p) => samePath(canonicalPath(p), actual, platform));
}

/**
 * The marker's owner; else `mandrel` only for an unmarked tree on
 * `story-<id>` at exactly its managed or legacy path; else `host`.
 *
 * @param {{ path: string, branch?: string|null }} record
 * @param {{ mainRoot: string, managed: { root: string, external: boolean }, platform?: NodeJS.Platform, fsImpl?: typeof fs }} opts
 * @returns {'mandrel'|'host'}
 */
export function worktreeOwner(record, opts) {
  const marker = readOwnership(record.path, opts.fsImpl);
  if (marker) return marker.owner;
  if (!isStoryBranch(record.branch)) return 'host';
  const storyId = record.branch.slice('story-'.length);
  const platform = opts.platform ?? process.platform;
  return atManagedLocation(record.path, storyId, { ...opts, platform })
    ? 'mandrel'
    : 'host';
}

/**
 * The removal invariant past registration: `host-owned` unless Mandrel owns
 * `record` AND it sits under the managed or the legacy root, else `null`.
 *
 * @param {{ path: string, branch?: string|null }} record
 * @param {Parameters<typeof worktreeOwner>[1]} opts
 * @returns {'host-owned'|null}
 */
export function removalRefusal(record, opts) {
  if (worktreeOwner(record, opts) !== 'mandrel') return 'host-owned';
  const platform = opts.platform ?? process.platform;
  const actual = canonicalPath(record.path);
  const inside = [
    opts.managed.root,
    path.join(opts.mainRoot, LEGACY_WORKTREE_DIR),
  ].some((root) => isInsideWorktree(actual, canonicalPath(root), platform));
  return inside ? null : 'host-owned';
}
