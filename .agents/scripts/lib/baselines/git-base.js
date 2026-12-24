// The one loader for base-ref baseline reads: `git show <ref>:<file>` via
// argv tokens (no shell), with a `(ref, file)` LRU that also caches `null`.
//
// Exit semantics: 0 → contents; 128 → `null`; anything else (signal-killed
// child) throws, so callers may treat a throw as a hard config failure. Git
// answers 128 for a missing path and for a bad ref alike, so `null` means
// "no baseline yet" only for a ref `base-ref.js` has vouched for.

import { formatChildFailure, spawnChild } from '../child-exec.js';

// 64 bounds long-lived runs without evicting hot entries.
const DEFAULT_MAX_ENTRIES = 64;

let _spawnRunner;
let _cache = new Map();
let _maxEntries = DEFAULT_MAX_ENTRIES;

export function __setSpawnRunner(opts = {}) {
  if (opts.spawn) {
    _spawnRunner = opts.spawn;
  }
  if (typeof opts.maxEntries === 'number') {
    _maxEntries = opts.maxEntries;
  }
  _cache = new Map();
}

export function __resetForTests() {
  _spawnRunner = undefined;
  _maxEntries = DEFAULT_MAX_ENTRIES;
  _cache = new Map();
}

/**
 * NUL-joined: neither refs nor paths may contain NUL.
 */
function cacheKey(ref, file) {
  return `${ref}\u0000${file}`;
}

/**
 * Move to the MRU end (Map iteration is insertion order) and evict the LRU.
 */
function touch(key, value) {
  _cache.delete(key);
  _cache.set(key, value);
  while (_cache.size > _maxEntries) {
    const oldest = _cache.keys().next().value;
    _cache.delete(oldest);
  }
}

/**
 * Drop inherited `GIT_*` vars: under husky, `GIT_DIR`/`GIT_WORK_TREE` would
 * point git at the wrong worktree.
 */
function cleanGitEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function stdoutOf(result) {
  return typeof result?.stdout === 'string' ? result.stdout : '';
}

/**
 * @param {{ cwd?: string, env?: Record<string, string>, input?: string }} opts
 */
function runGit(args, { cwd = process.cwd(), env, input }) {
  return spawnChild('git', args, {
    run: _spawnRunner,
    cwd,
    env: { ...cleanGitEnv(), ...env },
    ...(input === undefined ? {} : { input }),
  });
}

/** Trimmed stdout of a git command that must succeed, else `null`. */
export function gitLine(args, opts) {
  const result = runGit(args, opts);
  return result?.status === 0 ? stdoutOf(result).trim() : null;
}

/** The stdout of a git command that must succeed; throws when it does not. */
function gitOrThrow(args, opts) {
  const result = runGit(args, opts);
  if (result?.status === 0) return stdoutOf(result);
  throw new Error(
    formatChildFailure({
      label: `git ${args[0]}`,
      status: result?.status,
      stderr: result?.stderr || result?.error?.message,
    }),
  );
}

/**
 * The regular files of the tree at `ref`, below `cwd` and named from it.
 * Symlinks and submodules are left out.
 *
 * @param {string} ref
 * @param {{ cwd: string }} opts
 * @returns {Array<{ mode: string, sha: string, path: string }>}
 * @throws when git cannot read the tree
 */
export function listTreeFiles(ref, opts) {
  return gitOrThrow(['ls-tree', '-r', '-z', ref], opts)
    .split('\u0000')
    .map((entry) => /^(100\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(entry))
    .filter(Boolean)
    .map(([, mode, sha, file]) => ({ mode, sha, path: file }));
}

/**
 * Write `files` below the empty folder `dest`, each at its `path`. A private
 * index and work tree leave the repository at `cwd` untouched, and unlike
 * `git archive` this honours no `export-ignore`.
 *
 * @param {ReturnType<typeof listTreeFiles>} files
 * @param {string} dest
 * @param {{ cwd: string }} opts
 * @throws when git cannot write every file
 */
export function extractTreeFiles(files, dest, { cwd }) {
  const gitDir = gitOrThrow(['rev-parse', '--absolute-git-dir'], { cwd });
  const opts = {
    cwd: dest,
    env: {
      GIT_DIR: gitDir.trim(),
      GIT_WORK_TREE: dest,
      GIT_INDEX_FILE: `${dest}.index`,
    },
  };
  const input = files
    .map(({ mode, sha, path: file }) => `${mode} ${sha}\t${file}\u0000`)
    .join('');
  gitOrThrow(['update-index', '-z', '--index-info'], { ...opts, input });
  gitOrThrow(['checkout-index', '--all'], opts);
}

/**
 * @param {{ cwd?: string }} [opts]
 */
export function readBaseFromGit(ref, file, opts = {}) {
  if (!isNonEmptyString(ref)) {
    throw new TypeError('readBaseFromGit: ref must be a non-empty string');
  }
  if (!isNonEmptyString(file)) {
    throw new TypeError('readBaseFromGit: file must be a non-empty string');
  }

  const key = cacheKey(ref, file);
  if (_cache.has(key)) {
    const cached = _cache.get(key);
    touch(key, cached);
    return cached;
  }

  const spec = `${ref}:${file}`;
  const result = runGit(['show', spec], opts);

  // `status: null` (signal-killed) falls through to the throw.
  const status = result.status;
  if (status === 0) {
    const out = stdoutOf(result);
    touch(key, out);
    return out;
  }

  // Match the exit code, not stderr: stable across git versions and locales.
  if (status === 128) {
    touch(key, null);
    return null;
  }

  throw new Error(
    formatChildFailure({
      label: `readBaseFromGit: git show ${spec}`,
      status,
      stderr: result.stderr,
    }),
  );
}

/**
 * Commits in `<baseRef>..HEAD` touching `<file>`, or all of them when `file`
 * is `null`; `sha` lets the refresh acknowledgment scope to what that commit
 * rewrote, `body` carries any `Baseline-refresh:` key line. `[]` on failure keeps the ratchet strict.
 * Uncached: depends on live HEAD.
 *
 * @param {{ cwd?: string }} [opts]
 * @returns {{ sha: string, subject: string, body: string }[]} newest first;
 *   `[]` on any failure.
 */
export function readRangeCommitsTouchingFile(baseRef, file, opts = {}) {
  if (!isNonEmptyString(baseRef)) return [];
  if (file !== null && !isNonEmptyString(file)) return [];

  let result;
  try {
    // NUL-separated records: a body spans lines, and NUL cannot occur in one.
    result = runGit(
      [
        'log',
        '-z',
        `${baseRef}..HEAD`,
        '--format=%H%n%s%n%b',
        ...(file === null ? [] : ['--', file]),
      ],
      opts,
    );
  } catch {
    return [];
  }

  if (result?.status !== 0) return [];
  return stdoutOf(result)
    .split('\u0000')
    .map(parseCommitRecord)
    .filter((commit) => commit !== null);
}

function parseCommitRecord(record) {
  const [sha = '', subject, ...body] = record.replace(/^\n+/, '').split('\n');
  if (subject === undefined || sha.trim().length === 0) return null;
  return {
    sha: sha.trim(),
    subject: subject.trim(),
    body: body.join('\n').trim(),
  };
}

/**
 * Renames in `<baseRef>...HEAD` as new path → old path. Uncached: depends on
 * live HEAD. An empty map on any failure leaves the compare unchanged.
 *
 * @param {{ cwd?: string }} [opts]
 * @returns {Map<string, string>}
 */
export function readRenamesFromGit(baseRef, opts = {}) {
  if (!isNonEmptyString(baseRef)) return new Map();
  return parseRenames(tryRunGit(renameArgs(baseRef), opts));
}

function renameArgs(baseRef) {
  return [
    '-c',
    'core.quotePath=false',
    'diff',
    '--relative',
    '--name-status',
    '-M',
    '--diff-filter=R',
    `${baseRef}...HEAD`,
  ];
}

function tryRunGit(args, opts) {
  try {
    return runGit(args, opts);
  } catch {
    return null;
  }
}

function parseRenames(result) {
  const renames = new Map();
  if (result?.status !== 0) return renames;
  for (const line of stdoutOf(result).split('\n')) addRename(renames, line);
  return renames;
}

function addRename(renames, line) {
  const [status, from, to] = line.trim().split('\t');
  if (status?.startsWith('R') && from && to) renames.set(to, from);
}

export function __cacheSize() {
  return _cache.size;
}
