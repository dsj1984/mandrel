/**
 * Record-and-skip for validation gates: each pass is keyed by
 * `{ gateName, contentDigest, commandConfigHash }` in
 * `<tempRoot>/standalone/stories/story-<id>/validation-evidence.json`.
 * A perf optimization, NOT a trust boundary — pre-push and CI still run their
 * own checks, so tampering only skips local re-runs.
 */

import { createHash } from 'node:crypto';
import {
  existsSync as defaultExistsSync,
  linkSync as defaultLinkSync,
  mkdirSync as defaultMkdirSync,
  readFileSync as defaultReadFileSync,
  renameSync as defaultRenameSync,
  rmSync as defaultRmSync,
  statSync as defaultStatSync,
  unlinkSync as defaultUnlinkSync,
  writeFileSync as defaultWriteFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { storyTempDir } from './config/temp-paths.js';
import { createAjv2020 } from './util/ajv.js';
import { writeFileAtomic } from './util/atomic-write.js';
import { withFileLock } from './util/file-lock.js';

/** A file of any other version is read as empty: nothing in it was checked. */
export const SCHEMA_VERSION = 2;
const DEFAULT_TEMP_DIR = 'temp';
const EVIDENCE_FILENAME = 'validation-evidence.json';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'schemas',
  'validation-evidence.schema.json',
);

let cachedValidator = null;

/**
 * Lazy so importing never reads disk; cached so calls never recompile.
 *
 * @returns {(data: unknown) => boolean}
 */
function getEvidenceValidator() {
  if (cachedValidator) return cachedValidator;
  const ajv = createAjv2020({ allErrors: true, strict: false });
  const schema = JSON.parse(defaultReadFileSync(SCHEMA_PATH, 'utf8'));
  cachedValidator = ajv.compile(schema);
  return cachedValidator;
}

const defaultFsAdapter = {
  existsSync: defaultExistsSync,
  linkSync: defaultLinkSync,
  mkdirSync: defaultMkdirSync,
  readFileSync: defaultReadFileSync,
  renameSync: defaultRenameSync,
  rmSync: defaultRmSync,
  statSync: defaultStatSync,
  unlinkSync: defaultUnlinkSync,
  writeFileSync: defaultWriteFileSync,
};

function resolveOpts(opts = {}) {
  return {
    cwd: opts.cwd ?? process.cwd(),
    tempDir: opts.tempDir ?? DEFAULT_TEMP_DIR,
    fs: opts.fs ?? defaultFsAdapter,
    now: opts.now ?? (() => new Date()),
  };
}

function requirePositiveInt(value, label) {
  const n = typeof value === 'number' ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      `[validation-evidence] ${label} must be a positive integer; got ${value}`,
    );
  }
  return n;
}

/**
 * Absolute evidence-file path. `opts.standalone` must be `true` (the only
 * keyspace); the synthetic config bag avoids a disk-bound `.agentrc.json` read.
 *
 * @param {number|string} scopeId
 * @param {{ cwd?: string, tempDir?: string, standalone?: boolean }} opts
 * @returns {string}
 */
export function evidencePath(scopeId, opts = {}) {
  if (opts.standalone !== true) {
    throw new Error(
      '[validation-evidence] evidencePath requires opts.standalone (the storyId-anchored keyspace is the only keyspace).',
    );
  }
  const { cwd, tempDir } = resolveOpts(opts);
  const scope = requirePositiveInt(scopeId, 'scopeId');
  // Pre-absolutise under `cwd`: evidence is per-cwd, and a relative root
  // would be anchored to the main checkout by `temp-paths`.
  const absTempRoot = path.isAbsolute(tempDir)
    ? tempDir
    : path.join(cwd, tempDir);
  const configBag = { project: { paths: { tempRoot: absTempRoot } } };
  // `null` is `storyTempDir`'s standalone-story sentinel.
  const dir = storyTempDir(null, scope, configBag);
  return path.join(dir, EVIDENCE_FILENAME);
}

/**
 * Any change to `cmd`, `args`, or `cwd` invalidates prior evidence.
 *
 * @param {{ cmd: string, args?: string[], cwd?: string }} input
 * @returns {string} `sha256:<hex>` form, matching the schema pattern.
 */
export function hashCommandConfig({ cmd, args = [], cwd = '' } = {}) {
  if (typeof cmd !== 'string' || cmd.length === 0) {
    throw new Error('hashCommandConfig requires a non-empty `cmd` string.');
  }
  return sha256(JSON.stringify({ cmd, args, cwd }));
}

function emptyDoc(scopeId) {
  return {
    storyId: Number(scopeId),
    schemaVersion: SCHEMA_VERSION,
    records: [],
  };
}

/**
 * Missing, unparseable, schema-invalid (an older version's), or other-Story files all yield an
 * empty document (so `shouldSkip` says no).
 *
 * @param {number|string} scopeId
 * @param {{ cwd?: string, tempDir?: string, standalone?: boolean, fs?: object }} opts
 * @returns {{ storyId: number, schemaVersion: number, records: object[] }}
 */
export function loadEvidence(scopeId, opts = {}) {
  const resolved = resolveOpts(opts);
  const file = evidencePath(scopeId, {
    ...resolved,
    standalone: opts.standalone,
  });
  if (!resolved.fs.existsSync(file)) return emptyDoc(scopeId);
  let parsed;
  try {
    parsed = JSON.parse(resolved.fs.readFileSync(file, 'utf8'));
  } catch {
    return emptyDoc(scopeId);
  }
  const validator = getEvidenceValidator();
  if (!validator(parsed)) return emptyDoc(scopeId);
  if (parsed.storyId !== Number(scopeId)) return emptyDoc(scopeId);
  return parsed;
}

/**
 * Upsert a gate's pass record; a schema-invalid document throws before write.
 * `digest` is the content the gate reads, from {@link digestFor}.
 *
 * @param {{
 *   storyId: number|string,
 *   gateName: string,
 *   digest: string,
 *   configHash: string,
 *   exitCode?: number,
 *   durationMs?: number|null,
 *   scope?: 'full'|'delta',
 *   since?: string,
 * }} input
 * @param {{ cwd?: string, tempDir?: string, standalone?: boolean, fs?: object, now?: Function, lock?: object }} opts
 *   `lock` tunes the write lock (`waitMs`, `staleMs`, `sleep`, `isAlive`, `pid`).
 * @returns {object} The persisted record.
 */
export function recordPass(
  {
    storyId,
    gateName,
    digest,
    configHash,
    exitCode = 0,
    durationMs = null,
    scope,
    since,
  },
  opts = {},
) {
  if (storyId == null || !gateName || !digest || !configHash) {
    throw new Error(
      'recordPass requires { storyId, gateName, digest, configHash }.',
    );
  }
  const record = {
    gateName,
    contentDigest: digest,
    commandConfigHash: configHash,
    exitCode,
    durationMs,
    ...(scope ? { scope } : {}),
    ...(since ? { since } : {}),
    timestamp: resolveOpts(opts).now().toISOString(),
  };
  updateRecords(storyId, opts, (records) => [
    ...records.filter((r) => r.gateName !== gateName),
    record,
  ]);
  return record;
}

/**
 * Record every pass held for the content `from` again for the content `to`: a
 * commit the handoff made of nothing but baseline rows it had just checked.
 * `configHashes` names the gates whose command changed with that commit.
 *
 * @param {{ storyId: number|string, from: string, to: string,
 *   configHashes?: Record<string, string> }} move
 * @param {Parameters<typeof recordPass>[1]} [opts]
 */
export function recordAgain(
  { storyId, from, to, configHashes = {} },
  opts = {},
) {
  const moved = (r) => ({
    ...r,
    contentDigest: to,
    commandConfigHash: configHashes[r.gateName] ?? r.commandConfigHash,
  });
  updateRecords(storyId, opts, (records) =>
    records.map((r) => (r.contentDigest === from ? moved(r) : r)),
  );
}

/** Rewrite the records under the write lock, against other depositors. */
function updateRecords(storyId, opts, update) {
  const resolved = resolveOpts(opts);
  const evidenceOpts = { ...resolved, standalone: opts.standalone };
  const file = evidencePath(storyId, evidenceOpts);
  withFileLock(
    `${file}.lock`,
    () => {
      const doc = loadEvidence(storyId, evidenceOpts);
      doc.records = update(doc.records);
      assertValidEvidence(doc);
      writeFileAtomic(file, JSON.stringify(doc, null, 2), {
        fsImpl: resolved.fs,
      });
    },
    { ...opts.lock, fsImpl: resolved.fs },
  );
}

function assertValidEvidence(doc) {
  const validator = getEvidenceValidator();
  if (validator(doc)) return;
  const detail = (validator.errors || [])
    .map((e) => `${e.instancePath || '(root)'} ${e.message}`)
    .join('; ');
  throw new Error(`Evidence document failed schema validation: ${detail}`);
}

const sha256 = (text) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

const BASELINES_ENTRY = /\tbaselines$/;

/**
 * What the commit at `ref` holds: `tree` over everything, `code` over
 * everything but `baselines/`. `null` when it cannot be read, so nothing
 * matches it.
 *
 * @param {string} cwd Absolute worktree root.
 * @param {Function} gitSpawnFn `(cwd, ...args) => { status, stdout }`.
 * @returns {{ tree: string, code: string }|null}
 */
export function contentDigests(cwd, gitSpawnFn, ref = 'HEAD') {
  let res;
  try {
    res = gitSpawnFn(cwd, 'ls-tree', '--full-tree', ref);
  } catch {
    return null;
  }
  const entries = res?.status === 0 ? treeEntries(res.stdout) : [];
  if (entries.length === 0) return null;
  const code = entries.filter((line) => !BASELINES_ENTRY.test(line));
  return { tree: sha256(entries.join('\n')), code: sha256(code.join('\n')) };
}

const treeEntries = (stdout) =>
  String(stdout ?? '')
    .split(/\r?\n/)
    .filter(Boolean);

/** The checks that never read `baselines/`; every other reads the whole tree. */
const READS_NO_BASELINES = new Set(['typecheck', 'coverage-capture']);

/**
 * The digest `check`'s result is stored under: the one place that says what a
 * check reads.
 *
 * @param {string} check
 * @param {{ tree: string, code: string }|null} digests
 * @returns {string|null}
 */
export function digestFor(check, digests) {
  if (!digests) return null;
  return READS_NO_BASELINES.has(check) ? digests.code : digests.tree;
}

/**
 * Why evidence must be bypassed — the tree differs from HEAD, or the probe
 * failed — or `null` on a clean tree. Gitignored files are not counted.
 */
export function dirtyTreeReason(cwd, gitSpawnFn) {
  let res;
  try {
    res = gitSpawnFn(cwd, 'status', '--porcelain', '--untracked-files=normal');
  } catch {
    res = null;
  }
  if (res?.status !== 0) return 'git status probe failed';
  // The runner trims stdout: strip the status code by shape, not width.
  const paths = (res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[ MADRCUT?!]{1,2}\s/, '').trim())
    .filter(Boolean);
  if (paths.length === 0) return null;
  return `tree differs from HEAD: ${paths[0]}, ${paths.length} changed path(s)`;
}

/** Throws the {@link dirtyTreeReason} when evidence must not be recorded. */
export function assertCleanTree(cwd, gitSpawnFn) {
  const reason = dirtyTreeReason(cwd, gitSpawnFn);
  if (reason) throw new Error(reason);
}

/**
 * Skip only when the gate passed over this very content with this very
 * command; otherwise `reason` says why not.
 *
 * @param {{ storyId: number|string, gateName: string, digest: string|null, configHash: string }} input
 * @param {{ cwd?: string, tempDir?: string, standalone?: boolean, fs?: object }} opts
 * @returns {{ skip: boolean, reason: string, record?: object }}
 */
export function shouldSkip(
  { storyId, gateName, digest, configHash },
  opts = {},
) {
  if (storyId == null || !gateName || !digest || !configHash) {
    return { skip: false, reason: 'missing-input' };
  }
  const doc = loadEvidence(storyId, opts);
  const match = doc.records.find((r) => r.gateName === gateName);
  if (!match) return { skip: false, reason: 'no-record' };
  if (match.commandConfigHash !== configHash) {
    return { skip: false, reason: 'config-hash-mismatch', record: match };
  }
  if (match.contentDigest !== digest) {
    return { skip: false, reason: 'content-mismatch', record: match };
  }
  return { skip: true, reason: 'evidence-match', record: match };
}

/**
 * Idempotent delete.
 *
 * @param {number|string} scopeId
 * @param {{ cwd?: string, tempDir?: string, standalone?: boolean, fs?: object }} opts
 * @returns {{ cleared: boolean, path: string }}
 */
export function forceClear(scopeId, opts = {}) {
  const resolved = resolveOpts(opts);
  const file = evidencePath(scopeId, {
    ...resolved,
    standalone: opts.standalone,
  });
  if (!resolved.fs.existsSync(file)) return { cleared: false, path: file };
  resolved.fs.unlinkSync(file);
  return { cleared: true, path: file };
}
