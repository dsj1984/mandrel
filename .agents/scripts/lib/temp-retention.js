/**
 * Allowlisted auto-purge of spent temp artifacts: only a declared class's
 * entries are candidates; the rest are reported, never touched by the
 * auto-purge (only `/clean-temp`'s operator-confirmed path). Never throws
 * — a failed purge must not fail a land, boot, or persist.
 */

import fsPromises from 'node:fs/promises';
import path from 'node:path';

import {
  anchorTempRoot,
  isRunDir,
  ORCHESTRATION_DIRNAME,
  RUN_LEDGER_BASENAME,
  tempRootFrom,
} from './config/temp-paths.js';
import { Logger } from './Logger.js';
import {
  KEEP_BASENAMES,
  removeSparingKept,
  safeReaddir,
  sizeOf,
} from './temp-removal.js';

export { KEEP_BASENAMES };

/**
 * Defaults for `delivery.tempRetention`; purge is on unless turned off.
 * `staleDays` is not configurable — only switches that turn a deletion off are.
 */
export const TEMP_RETENTION_DEFAULTS = Object.freeze({
  enabled: true,
  staleDays: 7,
  classes: Object.freeze({
    orchestrationLogs: true,
    validationEvidence: true,
    auditResults: true,
    planDirs: true,
    scratch: true,
  }),
});

export const PURGE_CLASS_NAMES = Object.freeze(
  Object.keys(TEMP_RETENTION_DEFAULTS.classes),
);

/** Explicit allowlist: an untaught file in a Story dir is kept. */
const STORY_EVIDENCE_BASENAMES = Object.freeze([
  'validation-evidence.json',
  'lifecycle.ndjson',
  'manifest.md',
]);

/** Framework-owned, never purged (`*.lock` files are also skipped). */
const RESERVED_TOP_LEVEL = Object.freeze(['qa', 'cache']);

/** Agent-authored scratch: `scratch/story-<id>/` or any other child. */
const SCRATCH_DIRNAME = 'scratch';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const STORY_DIR_PATTERN = /^story-(\d+)$/;
const TRAILING_ID_PATTERN = /-(\d+)$/;
const AUDIT_STORY_PATTERN = /^audit-story-(\d+)-/;
/** Lens reports' own folder under `audits/` (`auditResultsDir`). */
const AUDIT_RESULTS_DIRNAME = 'audit-results';

/**
 * @returns {{ enabled: boolean, staleDays: number, classes: Record<string, boolean> }}
 */
export function resolveTempRetention(config) {
  const raw = config?.delivery?.tempRetention ?? {};
  const classes = {};
  for (const name of PURGE_CLASS_NAMES) {
    classes[name] =
      raw.classes?.[name] ?? TEMP_RETENTION_DEFAULTS.classes[name];
  }
  return {
    enabled: raw.enabled ?? TEMP_RETENTION_DEFAULTS.enabled,
    staleDays: TEMP_RETENTION_DEFAULTS.staleDays,
    classes,
  };
}

/**
 * One classified entry. `mtimeMs` is the entry's own mtime, not the newest
 * beneath it; widening it would change when an abandoned dir becomes eligible.
 *
 * @param {typeof fsPromises} fsp
 */
async function makeEntry(fsp, target, className, storyId, keep = false) {
  let stats;
  try {
    stats = await fsp.stat(target);
  } catch {
    return null;
  }
  return {
    path: target,
    className,
    storyId,
    keep,
    mtimeMs: stats.mtimeMs,
    bytes: stats.isDirectory() ? await sizeOf(fsp, target) : stats.size,
  };
}

/** `.json` covers the persisted terminal envelope beside each gate log. */
const ORCHESTRATION_EXTENSIONS = Object.freeze(['.log', '.json']);

/**
 * Story id from an `orchestration/` basename; every writer there ends the
 * name with `-<id>`.
 */
function storyIdFromLogName(name) {
  const match = TRAILING_ID_PATTERN.exec(name.replace(/\.(log|json)$/, ''));
  return match ? Number(match[1]) : null;
}

function isRunFolder(dirent, tempRoot, fsp) {
  if (!dirent.isDirectory()) return Promise.resolve(false);
  const ledger = path.join(tempRoot, dirent.name, RUN_LEDGER_BASENAME);
  return isRunDir(dirent.name, () => fsp.readFile(ledger, 'utf8'));
}

/**
 * When a run folder was last written, judged by the newest file in it:
 * rewriting a file leaves its folder's own date alone. A part that cannot be
 * read counts as written now. `spent` is false when only never-purged files
 * are left.
 *
 * @param {typeof fsPromises} fsp
 * @returns {Promise<{ mtimeMs: number|null, spent: boolean }>}
 */
async function runFolderAge(fsp, runDir) {
  const age = { mtimeMs: null, spent: false };
  const dirs = [runDir];
  while (dirs.length > 0) {
    const dir = dirs.pop();
    try {
      for (const child of await fsp.readdir(dir, { withFileTypes: true })) {
        const target = path.join(dir, child.name);
        if (child.isDirectory()) {
          dirs.push(target);
          continue;
        }
        const { mtimeMs } = await fsp.lstat(target);
        age.mtimeMs = Math.max(age.mtimeMs ?? 0, mtimeMs);
        age.spent ||= !KEEP_BASENAMES.includes(child.name);
      }
    } catch {
      return { mtimeMs: Number.POSITIVE_INFINITY, spent: false };
    }
  }
  return age;
}

/** `<tempRoot>/run-<id>/`, whole; a run outlives any one of its Stories. */
async function scanRunFolders(tempRoot, fsp) {
  const entries = [];
  for (const dirent of await safeReaddir(fsp, tempRoot)) {
    if (!(await isRunFolder(dirent, tempRoot, fsp))) continue;
    const dir = path.join(tempRoot, dirent.name);
    const entry = await makeEntry(fsp, dir, 'orchestrationLogs', null);
    if (!entry) continue;
    const { mtimeMs, spent } = await runFolderAge(fsp, dir);
    entries.push({
      ...entry,
      mtimeMs: mtimeMs ?? entry.mtimeMs,
      keep: mtimeMs !== null && !spent,
    });
  }
  return entries;
}

/**
 * `<tempRoot>/orchestration/*.{log,json}` (an id-less name is age-floored)
 * and every run folder.
 */
async function scanOrchestrationLogs(tempRoot, fsp) {
  const dir = path.join(tempRoot, ORCHESTRATION_DIRNAME);
  const entries = [];
  for (const dirent of await safeReaddir(fsp, dir)) {
    if (
      !dirent.isFile() ||
      !ORCHESTRATION_EXTENSIONS.some((ext) => dirent.name.endsWith(ext))
    ) {
      continue;
    }
    const entry = await makeEntry(
      fsp,
      path.join(dir, dirent.name),
      'orchestrationLogs',
      storyIdFromLogName(dirent.name),
    );
    if (entry) entries.push(entry);
  }
  entries.push(...(await scanRunFolders(tempRoot, fsp)));
  return entries;
}

/**
 * `standalone/stories/story-<id>/*`; non-allowlisted files are emitted `keep: true`
 * so the envelope shows what survived.
 */
async function scanValidationEvidence(tempRoot, fsp) {
  const entries = [];
  const parent = path.join(tempRoot, 'standalone', 'stories');
  for (const dirent of await safeReaddir(fsp, parent)) {
    const match = STORY_DIR_PATTERN.exec(dirent.name);
    if (!dirent.isDirectory() || !match) continue;
    const storyDir = path.join(parent, dirent.name);
    for (const file of await safeReaddir(fsp, storyDir)) {
      if (!file.isFile()) continue;
      const entry = await makeEntry(
        fsp,
        path.join(storyDir, file.name),
        'validationEvidence',
        Number(match[1]),
        !STORY_EVIDENCE_BASENAMES.includes(file.name),
      );
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

/** One `auditResults` entry; `audit-story-<id>-*` is Story-keyed, rest age-floored. */
function auditEntry(fsp, dir, name) {
  const match = AUDIT_STORY_PATTERN.exec(name);
  return makeEntry(
    fsp,
    path.join(dir, name),
    'auditResults',
    match ? Number(match[1]) : null,
  );
}

/**
 * `<tempRoot>/audits/*`, with `audits/audit-results/` walked per report —
 * reaping that folder wholesale would take fresh reports with stale ones.
 */
async function scanAuditResults(tempRoot, fsp) {
  const dir = path.join(tempRoot, 'audits');
  const resultsDir = path.join(dir, AUDIT_RESULTS_DIRNAME);
  const pending = [];
  for (const dirent of await safeReaddir(fsp, dir)) {
    if (dirent.name === AUDIT_RESULTS_DIRNAME && dirent.isDirectory()) continue;
    pending.push(auditEntry(fsp, dir, dirent.name));
  }
  for (const dirent of await safeReaddir(fsp, resultsDir)) {
    pending.push(auditEntry(fsp, resultsDir, dirent.name));
  }
  return (await Promise.all(pending)).filter(Boolean);
}

/** `<tempRoot>/plan-<slug>/`: predates its Stories, so age is the only signal. */
async function scanPlanDirs(tempRoot, fsp) {
  const entries = [];
  for (const dirent of await safeReaddir(fsp, tempRoot)) {
    if (!dirent.isDirectory() || !dirent.name.startsWith('plan-')) continue;
    const entry = await makeEntry(
      fsp,
      path.join(tempRoot, dirent.name),
      'planDirs',
      null,
    );
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * `<tempRoot>/scratch/*`: `story-<id>/` is Story-keyed, anything else is
 * age-floored — the one place an agent's ad-hoc files are reapable.
 */
async function scanScratch(tempRoot, fsp) {
  const dir = path.join(tempRoot, SCRATCH_DIRNAME);
  const entries = [];
  for (const dirent of await safeReaddir(fsp, dir)) {
    const match = dirent.isDirectory()
      ? STORY_DIR_PATTERN.exec(dirent.name)
      : null;
    const entry = await makeEntry(
      fsp,
      path.join(dir, dirent.name),
      'scratch',
      match ? Number(match[1]) : null,
    );
    if (entry) entries.push(entry);
  }
  return entries;
}

const SCANNERS = Object.freeze({
  orchestrationLogs: scanOrchestrationLogs,
  validationEvidence: scanValidationEvidence,
  auditResults: scanAuditResults,
  planDirs: scanPlanDirs,
  scratch: scanScratch,
});

const CLASS_OWNED_DIRNAMES = Object.freeze([
  ORCHESTRATION_DIRNAME,
  'standalone',
  'audits',
  SCRATCH_DIRNAME,
]);

/**
 * Keep in lockstep with the scanners: an entry no class walks must surface
 * as unrecognized.
 */
async function isClassOwnedTopLevel(dirent, tempRoot, fsp) {
  return (
    CLASS_OWNED_DIRNAMES.includes(dirent.name) ||
    dirent.name.startsWith('plan-') ||
    (await isRunFolder(dirent, tempRoot, fsp))
  );
}

/**
 * Top-level names no path may ever delete: the reserved trees, lock files,
 * and the never-purged basenames.
 */
export function isReservedTopLevel(name) {
  return (
    RESERVED_TOP_LEVEL.includes(name) ||
    name.endsWith('.lock') ||
    KEEP_BASENAMES.includes(name)
  );
}

/**
 * Unclaimed, non-reserved top-level entries: reported with sizes and the
 * entry's own mtime. The auto-purge never deletes one; only an operator-
 * confirmed `purgeUnrecognizedEntries` call does.
 *
 * @param {typeof fsPromises} fsp
 * @returns {Promise<Array<{ path: string, bytes: number, mtimeMs: number }>>}
 */
async function collectUnrecognized(tempRoot, fsp) {
  const found = [];
  for (const dirent of await safeReaddir(fsp, tempRoot)) {
    const { name } = dirent;
    if (isReservedTopLevel(name)) continue;
    if (await isClassOwnedTopLevel(dirent, tempRoot, fsp)) continue;
    const entry = await makeEntry(fsp, path.join(tempRoot, name), null, null);
    if (entry) {
      found.push({
        path: entry.path,
        bytes: entry.bytes,
        mtimeMs: entry.mtimeMs,
      });
    }
  }
  return found;
}

/**
 * Classify a temp tree without deleting anything.
 *
 * @param {{ config?: object, tempRoot?: string, fsp?: typeof fsPromises }} [args]
 * @returns {Promise<{ tempRoot: string, entries: object[], unrecognized: Array<{ path: string, bytes: number, mtimeMs: number }> }>}
 */
export async function collectTempEntries({
  config,
  tempRoot,
  fsp = fsPromises,
} = {}) {
  const root = tempRoot ?? anchorTempRoot(tempRootFrom(config));
  const entries = [];
  for (const className of PURGE_CLASS_NAMES) {
    entries.push(...(await SCANNERS[className](root, fsp)));
  }
  return {
    tempRoot: root,
    entries,
    unrecognized: await collectUnrecognized(root, fsp),
  };
}

function isPurgeable(entry, ctx) {
  if (entry.keep) return false;
  if (KEEP_BASENAMES.includes(path.basename(entry.path))) return false;
  if (!ctx.classes[entry.className]) return false;
  if (ctx.only && !ctx.only.includes(entry.className)) return false;
  if (ctx.excluded.has(path.resolve(entry.path))) return false;
  if (entry.storyId !== null && ctx.storyIds.has(entry.storyId)) return true;
  return ctx.sweepStale && ctx.now - entry.mtimeMs >= ctx.staleMs;
}

/**
 * Purge core; module-private because each exported entry point encodes the
 * Story-keyed vs. age-floored policy a direct caller could get wrong.
 *
 * @param {number[]} [args.storyIds] Stories whose merge the caller CONFIRMED.
 * @param {boolean} [args.sweepStale] Opt into the age floor for un-keyed entries.
 * @param {typeof fsPromises} [args.fsp]
 * @param {{ info: Function }} [args.logger]
 * @param {boolean} [args.dryRun] Report what would go; delete nothing.
 * @returns {Promise<object>} Result envelope; never throws.
 */
async function purgeTempArtifacts({
  config,
  storyIds = [],
  sweepStale = false,
  only = null,
  excludePaths = [],
  now = Date.now(),
  tempRoot,
  fsp = fsPromises,
  logger = Logger,
  label = 'temp-retention',
  dryRun = false,
} = {}) {
  const policy = resolveTempRetention(config);
  const base = {
    enabled: policy.enabled,
    tempRoot: tempRoot ?? anchorTempRoot(tempRootFrom(config)),
    purged: [],
    kept: [],
    unrecognized: [],
    bytesReclaimed: 0,
    errors: [],
  };
  if (!policy.enabled) return { ...base, skipped: 'disabled' };

  let scan;
  try {
    scan = await collectTempEntries({ config, tempRoot: base.tempRoot, fsp });
  } catch (err) {
    return { ...base, skipped: null, errors: [String(err?.message ?? err)] };
  }

  const ctx = {
    classes: policy.classes,
    only,
    storyIds: new Set(storyIds),
    sweepStale,
    staleMs: policy.staleDays * MS_PER_DAY,
    now,
    excluded: new Set(excludePaths.map((p) => path.resolve(p))),
  };
  const result = { ...base, skipped: null, unrecognized: scan.unrecognized };

  for (const entry of scan.entries) {
    if (!isPurgeable(entry, ctx)) {
      if (entry.keep) result.kept.push(entry.path);
      continue;
    }
    await purgeOne(fsp, entry, result, dryRun);
  }

  if (!dryRun) reportPurge(logger, label, result);
  return result;
}

/**
 * @param {{ info?: Function }|undefined} logger
 */
function reportPurge(logger, label, result) {
  if (result.purged.length === 0) return;
  logger?.info?.(
    `[${label}] purged ${result.purged.length} spent temp artifact(s), ` +
      `reclaimed ${formatBytes(result.bytesReclaimed)} under ${result.tempRoot}.`,
  );
}

/**
 * @param {typeof fsPromises} fsp
 * @param {{ path: string, bytes: number }} entry
 */
async function purgeOne(fsp, entry, result, dryRun) {
  if (dryRun) {
    result.purged.push({ path: entry.path, bytes: entry.bytes });
    result.bytesReclaimed += entry.bytes;
    return;
  }
  try {
    const { bytes, kept } = await removeSparingKept(
      fsp,
      entry.path,
      entry.bytes,
    );
    result.kept.push(...kept);
    result.purged.push({ path: entry.path, bytes });
    result.bytesReclaimed += bytes;
  } catch (err) {
    result.errors.push(`${entry.path}: ${String(err?.message ?? err)}`);
  }
}

/**
 * @param {number|null} bytes `null` (size unknown) renders as `-`.
 * @returns {string}
 */
export function formatBytes(bytes) {
  return bytes == null ? '-' : scaledBytes(bytes);
}

function scaledBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)}${units[unit]}`;
}

/**
 * Purge one confirmed-merged Story's artifacts; never applies the age floor.
 *
 * @param {{ storyId: number, config?: object, now?: number, tempRoot?: string,
 *   fsp?: typeof fsPromises, logger?: object }} args
 * @returns {Promise<object>} Result envelope; never throws.
 */
export async function purgeStoryTempArtifacts({ storyId, config, ...rest }) {
  return purgeTempArtifacts({
    config,
    storyIds: Number.isInteger(storyId) ? [storyId] : [],
    sweepStale: false,
    ...rest,
  });
}

/**
 * Catch-up sweep: confirmed-merged Stories plus age-floored entries past
 * `staleDays`.
 *
 * @param {{ config?: object, mergedStoryIds?: number[], now?: number,
 *   tempRoot?: string, fsp?: typeof fsPromises, logger?: object,
 *   only?: string[]|null, excludePaths?: string[], label?: string }} [args]
 * @returns {Promise<object>} Result envelope; never throws.
 */
export async function sweepTempRetention({
  mergedStoryIds = [],
  ...rest
} = {}) {
  return purgeTempArtifacts({
    storyIds: mergedStoryIds,
    sweepStale: true,
    ...rest,
  });
}
