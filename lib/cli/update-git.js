/**
 * What an update changed, read from git before and after it and never written
 * to git. Paths are POSIX and relative to the project root.
 */

import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';

import { CLAUDE_AGENTS_DIR } from '../../.agents/scripts/lib/claude/agents-projection.js';
import { CLAUDE_COMMANDS_DIR } from '../../.agents/scripts/lib/claude/commands-projection.js';
import { CODEX_AGENTS_DIR } from '../../.agents/scripts/lib/codex/agents-projection.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';

/** Named as one folder, and only when the project tracks files in it. */
const SYNCED_DIRS = [
  '.agents',
  CLAUDE_COMMANDS_DIR,
  CLAUDE_AGENTS_DIR,
  CODEX_AGENTS_DIR,
];

/** An update can create these, so they count before git tracks them. */
const CREATED_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'AGENTS.md',
];

const syncedDirOf = (file) =>
  SYNCED_DIRS.find((dir) => file === dir || file.startsWith(`${dir}/`));

function fingerprint(file, fs) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (err) {
    return err.code;
  }
}

/**
 * @typedef {{ index: string, worktree: string, content: string }} TreeEntry
 *   The two porcelain v2 status columns (`.` for unchanged, `?` for untracked)
 *   and a fingerprint of the bytes on disk.
 * @typedef {{ entries: Map<string, TreeEntry>, trackedDirs: string[] }} TreeState
 */

/** Fields before the path in a porcelain v2 record, by record type. */
const FIELDS_BEFORE_PATH = { '?': 1, 1: 8, u: 10 };

/** @param {string} record - One NUL-terminated porcelain v2 record. */
function parseRecord(record) {
  const fields = record.split(' ');
  const [type, columns] = fields;
  return {
    file: fields.slice(FIELDS_BEFORE_PATH[type]).join(' '),
    index: type === '?' ? '?' : columns[0],
    worktree: type === '?' ? '?' : columns[1],
  };
}

/**
 * Every path that differs from HEAD, wherever it sits in the repository.
 *
 * @param {string} cwd
 * @param {{ git?: typeof gitSpawn, fs?: typeof nodeFs }} [deps]
 * @returns {TreeState | null} `null` when git cannot say.
 */
export function readTreeState(cwd, { git = gitSpawn, fs = nodeFs } = {}) {
  const results = [
    git(cwd, 'rev-parse', '--show-prefix'),
    git(cwd, 'status', '--porcelain=v2', '-z', '--no-renames'),
    git(cwd, 'ls-files', '-z', '--', ...SYNCED_DIRS),
  ];
  if (results.some(({ status }) => status !== 0)) return null;
  const [prefix, status, tracked] = results.map(({ stdout }) => stdout);

  const entries = new Map();
  for (const record of status.split('\0').filter(Boolean)) {
    const { file: fromTop, index, worktree } = parseRecord(record);
    const file = path.posix.relative(prefix, fromTop);
    const content = fingerprint(path.join(cwd, file), fs);
    entries.set(file, { index, worktree, content });
  }
  const trackedDirs = new Set(
    tracked.split('\0').filter(Boolean).map(syncedDirOf),
  );
  return { entries, trackedDirs: [...trackedDirs] };
}

/**
 * @param {TreeState | null} state
 * @returns {boolean}
 */
export function hasStagedChanges(state) {
  return [...(state?.entries.values() ?? [])].some(
    ({ index }) => index !== '.' && index !== '?',
  );
}

/** The name to stage a changed path by, or `null` for one to leave out. */
function stagingName(file, { index, worktree }, trackedDirs) {
  // `git add` refuses a path whose deletion is already staged.
  if (index === 'D' && worktree === '.') return null;
  const dir = syncedDirOf(file);
  if (dir) return trackedDirs.includes(dir) ? `${dir}/` : null;
  return index !== '?' || CREATED_FILES.includes(file) ? file : null;
}

/** The manifest and lockfile first, then by name. */
function byStagingOrder(a, b) {
  const rank = (name) =>
    CREATED_FILES.includes(name)
      ? CREATED_FILES.indexOf(name)
      : CREATED_FILES.length;
  return rank(a) - rank(b) || a.localeCompare(b);
}

/**
 * The paths whose bytes an update changed. One the operator had already
 * edited, and the update left alone, is not among them.
 *
 * @param {TreeState | null} before
 * @param {TreeState | null} after
 * @returns {{ names: string[], staged: boolean } | null} `staged` when the
 *   index already holds all of it; `null` when git could not say.
 */
export function changedByUpdate(before, after) {
  if (!before || !after) return null;
  const names = new Set();
  let staged = true;
  for (const [file, entry] of after.entries) {
    if (before.entries.get(file)?.content === entry.content) continue;
    const name = stagingName(file, entry, after.trackedDirs);
    if (!name) continue;
    names.add(name);
    if (entry.worktree !== '.') staged = false;
  }
  return { names: [...names].sort(byStagingOrder), staged };
}

const shellQuote = (name) =>
  /^[\w@%+=:,./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;

/**
 * The line a successful update closes with; `''` when it changed no file the
 * project tracks.
 *
 * @param {ReturnType<typeof changedByUpdate>} changed
 * @returns {string}
 */
export function formatStagingReport(changed) {
  if (!changed) {
    return 'Review the working tree and commit the upgrade (git not available to report what changed).';
  }
  const { names, staged } = changed;
  if (names.length === 0) return '';
  return staged
    ? `The upgrade is staged for review (${names.join(', ')}).`
    : `The upgrade is NOT staged. Review and stage it: git add ${names.map(shellQuote).join(' ')}`;
}
