/**
 * jscpd-backed scanner for the duplication baseline (lower is better).
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDependencyVersion } from '../dependency-version.js';
import { jscpdFormatsFor } from '../source-extensions.js';
import { toPosix } from '../util/paths.js';

const DEFAULT_MIN_TOKENS = 50;

const require = createRequire(import.meta.url);

/**
 * Major 4 exposes a `detectClones` Node API; major 5 is a Rust binary run
 * through `runJscpd`, whose JSON report is mapped onto the major-4 clone shape.
 */
const SUPPORTED_JSCPD_MAJORS = '4 or 5';
const INSTALL_SPEC = 'jscpd@^5';

/** `err.code` of the missing-install refusal, so a CLI prints it stackless. */
export const JSCPD_MISSING = 'JSCPD_MISSING';

/**
 * jscpd is an optional peer dependency: only a consumer that enables the
 * duplication gate installs it. A missing install names the fix rather than
 * surfacing `MODULE_NOT_FOUND`; any other load failure propagates as-is.
 *
 * @param {NodeJS.Require} requireFn
 * @returns {object}
 */
function loadJscpd(requireFn) {
  try {
    return requireFn('jscpd');
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
    const missing = new Error(
      `[Duplication] jscpd is not installed. The duplication gate scans with jscpd ${SUPPORTED_JSCPD_MAJORS}, an optional peer dependency of mandrel — install it in this project: npm i -D ${INSTALL_SPEC}`,
    );
    missing.code = JSCPD_MISSING;
    throw missing;
  }
}

/**
 * Extend-only: no input can drop a scorable format.
 *
 * @param {unknown} additionalFormats
 * @returns {string[]}
 */
function scanFormatsFor(additionalFormats) {
  const extra = Array.isArray(additionalFormats) ? additionalFormats : [];
  return [...new Set([...jscpdFormatsFor(), ...extra])];
}

/**
 * Dot-prefixed extensions from jscpd's own format table. An unknown name
 * throws rather than scanning nothing.
 *
 * @param {string[]} formats
 * @param {NodeJS.Require} [requireFn] substitutes the module resolver
 * @returns {Set<string>}
 */
export function resolveFormatExtensions(formats, requireFn = require) {
  if (!Array.isArray(formats) || formats.length === 0) return new Set();
  assertKnownFormats(formats, requireFn);
  if (typeof loadJscpd(requireFn)?.detectClones !== 'function') {
    // shortcut: jscpd 5 publishes no format-to-extension table, so a
    // diff-scoped refresh cannot map a changed file to an additional format
    // under it; upgrade when jscpd ships one.
    throw new Error(
      `[Duplication] duplication.additionalFormats (${formats.join(', ')}) needs jscpd 4 to scope a refresh: jscpd 5 publishes no format-to-extension table`,
    );
  }
  const FORMATS = tokenizerFormats(requireFn);
  return new Set(
    formats.flatMap((name) =>
      FORMATS[name].exts.map((ext) => `.${ext.toLowerCase()}`),
    ),
  );
}

/**
 * Refuses a format name the installed jscpd does not know, which jscpd 4
 * would otherwise skip silently.
 *
 * @param {unknown} formats
 * @param {NodeJS.Require} [requireFn] substitutes the module resolver
 */
function assertKnownFormats(formats, requireFn = require) {
  if (!Array.isArray(formats) || formats.length === 0) return;
  const jscpd = loadJscpd(requireFn);
  const known =
    typeof jscpd?.detectClones === 'function'
      ? new Set(Object.keys(tokenizerFormats(requireFn)))
      : binaryFormatNames(jscpd);
  const unknown = formats.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `[Duplication] unknown jscpd format(s) in duplication.additionalFormats: ${unknown.join(', ')}`,
    );
  }
}

/**
 * jscpd 4's format table. The tokenizer is resolved through jscpd: it is
 * transitive, so pnpm-isolated installs do not hoist it.
 *
 * @param {NodeJS.Require} requireFn
 * @returns {Record<string, { exts: string[] }>}
 */
function tokenizerFormats(requireFn) {
  return createRequire(requireFn.resolve('jscpd'))('@jscpd/tokenizer').FORMATS;
}

/**
 * The format names a jscpd 5 binary lists; none when it cannot run.
 *
 * @param {{ runJscpd?: Function }} jscpd
 * @returns {Set<string>}
 */
function binaryFormatNames(jscpd) {
  if (typeof jscpd?.runJscpd !== 'function') return new Set();
  const { stdout } = jscpd.runJscpd(['--list', '--no-colors'], {
    encoding: 'utf8',
  });
  return new Set(
    String(stdout ?? '')
      .split(/\r?\n/)
      .filter(Boolean),
  );
}

/**
 * Lazy CJS load: jscpd's ESM entry has a broken transitive `colors/safe`
 * specifier under strict ESM resolution, and importers that never scan should
 * not pay the load.
 *
 * Neither `detectClones` nor `runJscpd` means an unsupported major, not a
 * missing install.
 *
 * @param {NodeJS.Require} [requireFn] substitutes the module resolver
 * @returns {(opts: object) => Promise<Array<object>>}
 */
export function resolveDetectClones(requireFn = require) {
  const detect = detectFor(loadJscpd(requireFn));
  if (detect) return detect;
  const version = resolveDependencyVersion('jscpd', requireFn) ?? 'unknown';
  throw new Error(
    `[Duplication] jscpd ${version} exposes neither detectClones nor runJscpd — ` +
      `the duplication gate supports jscpd ${SUPPORTED_JSCPD_MAJORS}; install ${INSTALL_SPEC}`,
  );
}

/**
 * @param {object} jscpd the loaded module
 * @returns {((opts: object) => Promise<Array<object>>) | null} null for an unsupported major
 */
function detectFor(jscpd) {
  if (typeof jscpd?.detectClones === 'function') return jscpd.detectClones;
  if (typeof jscpd?.runJscpd === 'function') {
    return (opts) => detectWithBinary(jscpd.runJscpd, opts);
  }
  return null;
}

/**
 * Runs the jscpd 5 binary over the major-4 `detectClones` options and returns
 * its clones in the major-4 shape. Ignore globs go one per `--ignore` flag
 * (the binary splits a flag's value on commas) and relative to `cwd`. The
 * binary reports real paths, so sources come back relative to `cwd`'s real
 * path: a symlinked `cwd` (macOS `/var`) must not turn them into `../` paths.
 *
 * @param {(args: string[], options: object) => { status: number|null, stderr: string, error?: Error }} runJscpd
 * @param {{ path: string[], cwd: string, format: string[], minTokens: number, ignore: string[] }} opts
 * @returns {Promise<Array<object>>}
 */
async function detectWithBinary(runJscpd, opts) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'mandrel-jscpd-'));
  try {
    const result = runJscpd(binaryArgs(opts, outDir), {
      cwd: opts.cwd,
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `[Duplication] jscpd exited with ${result.status}: ${String(result.stderr ?? '').trim()}`,
      );
    }
    const report = JSON.parse(
      readFileSync(path.join(outDir, 'jscpd-report.json'), 'utf8'),
    );
    return clonesFromReport(report, realCwd(opts.cwd));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** `cwd`'s real path, or `cwd` itself when it cannot be resolved. */
function realCwd(cwd) {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function binaryArgs({ path: paths, cwd, format, minTokens, ignore }, outDir) {
  const ignoreArgs = ignore.flatMap((glob) => [
    '--ignore',
    relativeToRoot(glob, cwd),
  ]);
  return [
    '--min-tokens',
    String(minTokens),
    '--format',
    format.join(','),
    '--reporters',
    'json',
    '--output',
    outDir,
    '--no-gitignore',
    '--absolute',
    '--no-colors',
    ...ignoreArgs,
    ...paths,
  ];
}

/**
 * Pure. jscpd 5's `duplicates[]` as major-4 clones: `firstFile` / `secondFile`
 * become `duplicationA` / `duplicationB`, keeping their 1-based line span.
 *
 * @param {{ duplicates?: Array<{ firstFile?: object, secondFile?: object }> }} report
 * @param {string} root the real directory each absolute `name` is made relative to
 * @returns {Array<{ duplicationA?: object, duplicationB?: object }>}
 */
function clonesFromReport(report, root) {
  return (report?.duplicates ?? []).map((dup) => ({
    duplicationA: reportSide(dup?.firstFile, root),
    duplicationB: reportSide(dup?.secondFile, root),
  }));
}

/** The Windows extended-length prefix (`//?/`, `\\?\`) jscpd 5 puts on reported paths. */
const EXTENDED_LENGTH_PREFIX = /^(?:\/\/|\\\\)\?[/\\]/;

/** A drive-letter path, scored with win32 semantics on any host. */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[/\\]/;

/**
 * POSIX path of `target` relative to `root`. A relative `target` (a glob,
 * say) passes through; a Windows path, extended-length prefix stripped, is
 * relativised with win32 rules so its separators and drive casing match.
 *
 * @param {string} target
 * @param {string} root
 * @returns {string}
 */
function relativeToRoot(target, root) {
  if (typeof target !== 'string') return target;
  const bare = target.replace(EXTENDED_LENGTH_PREFIX, '');
  if (WINDOWS_DRIVE_PATH.test(bare)) {
    return path.win32.relative(root, bare).replaceAll('\\', '/');
  }
  return relativisePath(bare, root);
}

function reportSide(file, root) {
  if (!file) return undefined;
  return {
    sourceId: relativeToRoot(file.name, root),
    start: { line: file.startLoc?.line },
    end: { line: file.endLoc?.line },
  };
}

/**
 * POSIX repo-relative path, defending against an absolute `sourceId`.
 *
 * @param {string} sourceId
 * @param {string} cwd
 * @returns {string}
 */
export function relativisePath(sourceId, cwd) {
  if (typeof sourceId !== 'string' || sourceId.length === 0) return sourceId;
  const rel = path.isAbsolute(sourceId)
    ? path.relative(cwd, sourceId)
    : sourceId;
  return toPosix(rel);
}

/**
 * A side ending before it starts, or past its file's counted length, counts
 * nothing: its real span is unrecoverable (jscpd 4 can report the other
 * file's end line), and widening or clamping it records phantom lines.
 *
 * @param {{ start?: { line?: number }, end?: { line?: number } }} dup
 * @param {number} [maxLine] the file's counted length, when known
 * @returns {Array<number>} the 1-based line numbers the clone covers
 */
function cloneLineNumbers(dup, maxLine) {
  const start = dup?.start?.line;
  const end = dup?.end?.line;
  if (!Number.isInteger(start) || !Number.isInteger(end) || end > maxLine) {
    return [];
  }
  const lines = [];
  for (let n = start; n <= end; n += 1) lines.push(n);
  return lines;
}

/**
 * Pure. Both sides of each clone pair accrue lines; overlapping clones are
 * unioned per file so a line counts once. Every counted file gets a row.
 * `partners` names the other files sharing a clone with this one; the
 * refresh service widens a diff scope with it, and `projectRow` drops it.
 *
 * @param {Array<{duplicationA?: object, duplicationB?: object}>} clones
 * @param {Map<string, number>|Record<string, number>} fileLineCounts
 * @param {string} [cwd]
 * @returns {Array<{path: string, duplicatedLines: number, totalLines: number, percentage: number, partners: string[]}>}
 */
export function buildDuplicationRows(
  clones,
  fileLineCounts,
  cwd = process.cwd(),
) {
  const counts = toLineCountMap(fileLineCounts);
  const dupLinesByFile = new Map();
  const partnersByFile = new Map();
  // Seed every visited file with an empty set so clean files get a 0-row.
  for (const file of counts.keys()) {
    dupLinesByFile.set(file, new Set());
  }
  for (const clone of clones ?? []) {
    const files = [];
    for (const side of [clone?.duplicationA, clone?.duplicationB]) {
      if (!side) continue;
      const file = relativisePath(side.sourceId, cwd);
      if (!file) continue;
      files.push(file);
      const set = dupLinesByFile.get(file) ?? new Set();
      for (const n of cloneLineNumbers(side, counts.get(file))) set.add(n);
      dupLinesByFile.set(file, set);
    }
    addClonePartners(partnersByFile, files);
  }
  const rows = [];
  for (const [file, lineSet] of dupLinesByFile) {
    const totalLines = counts.get(file) ?? 0;
    const duplicatedLines = lineSet.size;
    const percentage =
      totalLines > 0 ? (duplicatedLines / totalLines) * 100 : 0;
    rows.push({
      path: file,
      duplicatedLines,
      totalLines,
      percentage: Number(percentage.toFixed(2)),
      partners: [...(partnersByFile.get(file) ?? [])].sort(),
    });
  }
  return rows;
}

/**
 * @param {Map<string, Set<string>>} partnersByFile
 * @param {string[]} files both sides of one clone
 */
function addClonePartners(partnersByFile, files) {
  for (const file of files) {
    const partners = partnersByFile.get(file) ?? new Set();
    for (const other of files) if (other !== file) partners.add(other);
    partnersByFile.set(file, partners);
  }
}

function toLineCountMap(fileLineCounts) {
  if (fileLineCounts instanceof Map) return fileLineCounts;
  const map = new Map();
  if (fileLineCounts && typeof fileLineCounts === 'object') {
    for (const [k, v] of Object.entries(fileLineCounts)) {
      map.set(k, Number(v) || 0);
    }
  }
  return map;
}

/**
 * @param {string} absPath
 * @returns {number}
 */
export function readLineCount(absPath) {
  const text = readFileSync(absPath, 'utf8');
  if (text.length === 0) return 0;
  const lines = text.split(/\r\n|\r|\n/);
  // Drop the empty element after a trailing newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/**
 * jscpd 4's finder globs with `cwd: process.cwd()` and ignores its `cwd`
 * option, so a repo-relative ignore glob only ever matches the process tree.
 * Anchor each one at `cwd`; absolute and `**\/`-prefixed globs pass through,
 * as jscpd itself treats them.
 *
 * @param {unknown} ignoreGlobs
 * @param {string} cwd
 * @returns {string[]}
 */
function anchorIgnoreGlobs(ignoreGlobs, cwd) {
  if (!Array.isArray(ignoreGlobs)) return [];
  return ignoreGlobs.map((glob) =>
    path.isAbsolute(glob) || glob.startsWith('**/')
      ? glob
      : toPosix(path.resolve(cwd, glob)),
  );
}

/**
 * @param {{
 *   targetDirs: string[],
 *   cwd?: string,
 *   minTokens?: number,
 *   ignoreGlobs?: string[],
 *   additionalFormats?: string[],
 *   detect: (opts: object) => Promise<Array<object>>,
 *   readLineCount?: (absPath: string) => number,
 * }} params
 * @returns {Promise<Array<{path: string, duplicatedLines: number, totalLines: number, percentage: number}>>}
 */
export async function scanDuplication({
  targetDirs,
  cwd = process.cwd(),
  minTokens = DEFAULT_MIN_TOKENS,
  ignoreGlobs = [],
  additionalFormats = [],
  detect,
  readLineCount: readLineCountFn = readLineCount,
}) {
  if (typeof detect !== 'function') {
    throw new TypeError('scanDuplication: detect must be a function');
  }
  const dirs = Array.isArray(targetDirs) ? targetDirs : [];
  assertKnownFormats(additionalFormats);
  const clones = await detect({
    path: dirs.map((dir) => toPosix(path.resolve(cwd, dir))),
    cwd,
    silent: true,
    gitignore: false,
    reporters: [],
    format: scanFormatsFor(additionalFormats),
    minTokens,
    ignore: anchorIgnoreGlobs(ignoreGlobs, cwd),
  });
  const visited = collectVisitedFiles(clones, cwd);
  const fileLineCounts = new Map();
  for (const rel of visited) {
    const abs = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    try {
      fileLineCounts.set(rel, readLineCountFn(abs));
    } catch {
      // Unreadable file — record 0 so it never poisons the denominator.
      fileLineCounts.set(rel, 0);
    }
  }
  return buildDuplicationRows(clones, fileLineCounts, cwd);
}

/**
 * Files on either side of any clone. jscpd reports only participating files,
 * so the baseline records exactly the files with detected duplication.
 *
 * @param {Array<object>} clones
 * @param {string} cwd
 * @returns {string[]} canonical POSIX repo-relative paths, deduped + sorted
 */
export function collectVisitedFiles(clones, cwd = process.cwd()) {
  const set = new Set();
  for (const clone of clones ?? []) {
    for (const side of [clone?.duplicationA, clone?.duplicationB]) {
      if (!side) continue;
      const file = relativisePath(side.sourceId, cwd);
      if (file) set.add(file);
    }
  }
  return [...set].sort();
}
