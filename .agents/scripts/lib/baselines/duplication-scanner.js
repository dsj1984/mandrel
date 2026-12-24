import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDependencyVersion } from '../dependency-version.js';
import { jscpdFormatsFor } from '../source-extensions.js';
import { toPosix } from '../util/paths.js';
import { canonicalPath } from '../worktree/canonical-path.js';

const MIN_TOKENS = 50;

const require = createRequire(import.meta.url);

/**
 * jscpd is an optional peer dependency: only a project that enables the
 * duplication gate installs it. Major 5 is the one that exports `runJscpd`;
 * without it the error names the install command. Any other load failure
 * propagates as it is.
 *
 * @param {NodeJS.Require} requireFn
 */
function loadRunJscpd(requireFn) {
  let jscpd = null;
  try {
    jscpd = requireFn('jscpd');
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (typeof jscpd?.runJscpd === 'function') return jscpd.runJscpd;
  const found = jscpd
    ? `jscpd ${resolveDependencyVersion('jscpd', requireFn) ?? '(unknown version)'} is installed`
    : 'it is not installed';
  throw new Error(
    `[Duplication] the duplication gate scans with jscpd 5, an optional peer dependency of mandrel, and ${found}. Install it in this project: npm i -D jscpd@^5`,
  );
}

/** jscpd skips an unknown format silently; refuse it instead. */
function assertKnownFormats(formats, runJscpd) {
  if (formats.length === 0) return;
  const { stdout } = runJscpd(['--list', '--no-colors'], { encoding: 'utf8' });
  const known = new Set(String(stdout ?? '').split(/\r?\n/));
  const unknown = formats.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `[Duplication] unknown jscpd format(s) in duplication.additionalFormats: ${unknown.join(', ')}`,
    );
  }
}

/**
 * Runs in the canonical cwd with relative paths. The config file is always
 * ours, so a `.jscpd.json` in the scanned folder cannot make two scans
 * differ; it also carries the globs, which `--ignore` would split on commas.
 */
function detectClones(runJscpd, { targetDirs, cwd, formats, ignore, canon }) {
  const root = canon(cwd);
  const outDir = mkdtempSync(path.join(tmpdir(), 'mandrel-jscpd-'));
  const config = path.join(outDir, 'config.json');
  try {
    writeFileSync(config, JSON.stringify({ ignore }));
    const result = runJscpd(
      [
        ...['--config', config],
        ...['--min-tokens', String(MIN_TOKENS)],
        ...['--format', formats.join(',')],
        ...['--reporters', 'json', '--output', outDir],
        ...['--no-gitignore', '--absolute', '--no-colors'],
        ...targetDirs,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `[Duplication] jscpd exited with ${result.status}: ${String(result.stderr ?? '').trim()}`,
      );
    }
    const report = JSON.parse(
      readFileSync(path.join(outDir, 'jscpd-report.json'), 'utf8'),
    );
    return (report.duplicates ?? []).map(({ firstFile, secondFile }) => [
      cloneSide(firstFile, root, canon),
      cloneSide(secondFile, root, canon),
    ]);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

const EXTENDED_LENGTH_PREFIX = /^(?:\/\/|\\\\)\?[/\\]/;

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[/\\]/;

/** Win32 rules (case-insensitive) for a drive path, on any host. */
function relativeToRoot(target, root) {
  return WINDOWS_DRIVE_PATH.test(target)
    ? path.win32.relative(root, target).replaceAll('\\', '/')
    : toPosix(path.relative(root, target));
}

/**
 * `paths` (or globs) with each absolute one below `cwd` made relative to it:
 * jscpd runs under the canonical name of a folder, which one spelled through a
 * symlink or an 8.3 short name would never match. Both sides are compared by
 * canonical name, whatever the spelling; of a glob, that resolves the folders
 * before its first pattern. One outside `cwd` stays.
 *
 * @param {string[]} paths
 * @param {string} cwd
 * @param {(target: string) => string} [canon]
 */
export function relativeToCwd(paths, cwd, canon = canonicalPath) {
  const root = canon(cwd);
  return paths.map((given) => {
    const bare = given.replace(EXTENDED_LENGTH_PREFIX, '');
    if (!path.isAbsolute(bare) && !WINDOWS_DRIVE_PATH.test(bare)) return given;
    const relative = relativeToRoot(canonicalGlob(bare, canon), root);
    return isBelowRoot(relative) ? relative : given;
  });
}

/** `glob` with the folders before its first pattern under their real names. */
function canonicalGlob(glob, canon) {
  // Elsewhere a backslash escapes the character after it.
  const segments = glob.split(WINDOWS_DRIVE_PATH.test(glob) ? /[/\\]/ : '/');
  const at = segments.findIndex((segment) => /[*?[\]{}]/.test(segment));
  if (at === -1) return canon(glob);
  const folder = `${segments.slice(0, at).join('/')}/`;
  return [canon(folder), ...segments.slice(at)].join('/');
}

/** Not a climb out of the root, nor the other drive win32 answers with. */
function isBelowRoot(relative) {
  return !/^(?:\.\.(?:\/|$)|[A-Za-z]:|\/)/.test(relative);
}

function cloneSide({ name, startLoc, endLoc }, root, canon) {
  const bare = canon(name.replace(EXTENDED_LENGTH_PREFIX, ''));
  return {
    path: relativeToRoot(bare, root),
    start: startLoc.line,
    end: endLoc.line,
  };
}

/**
 * Pure. Both sides of each clone pair accrue lines; overlapping clones are
 * unioned per file so a line counts once. A side that ends past its file's
 * end counts nothing: its real span is unknown. `partners` names the other
 * files jscpd paired this one with.
 *
 * @param {Array<Array<{ path: string, start: number, end: number }>>} clones
 * @param {(file: string) => number} lineCountOf
 * @returns {Array<{path: string, duplicatedLines: number, totalLines: number, percentage: number, partners: string[]}>}
 *   one row for each file with a clone, by path
 */
export function buildDuplicationRows(clones, lineCountOf) {
  const files = new Map();
  const entryOf = (file) => {
    if (!files.has(file)) {
      files.set(file, {
        totalLines: lineCountOf(file),
        lines: new Set(),
        partners: new Set(),
      });
    }
    return files.get(file);
  };
  for (const sides of clones) {
    for (const { path: file, start, end } of sides) {
      const { totalLines, lines, partners } = entryOf(file);
      if (end <= totalLines) {
        for (let n = start; n <= end; n += 1) lines.add(n);
      }
      for (const other of sides) {
        if (other.path !== file) partners.add(other.path);
      }
    }
  }
  return [...files.keys()].sort().map((file) => {
    const { totalLines, lines, partners } = files.get(file);
    const ratio = totalLines > 0 ? (lines.size / totalLines) * 100 : 0;
    return {
      path: file,
      duplicatedLines: lines.size,
      totalLines,
      percentage: Number(ratio.toFixed(2)),
      partners: [...partners].sort(),
    };
  });
}

export function readLineCount(absPath) {
  const text = readFileSync(absPath, 'utf8');
  if (text.length === 0) return 0;
  const lines = text.split(/\r\n|\r|\n/);
  // Drop the empty element after a trailing newline.
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

/**
 * Scan the folders of one tree. `additionalFormats` only extends the scorable
 * formats; an unknown name throws.
 *
 * @param {{
 *   targetDirs: string[],
 *   cwd: string,
 *   ignoreGlobs?: string[],
 *   additionalFormats?: string[],
 *   requireFn?: NodeJS.Require,
 *   canon?: (target: string) => string,
 *   countLines?: typeof readLineCount,
 * }} params `targetDirs` is relative to `cwd`, and so is each of
 *   `ignoreGlobs` unless it is absolute; every folder must exist. The last
 *   three are test seams.
 * @returns {ReturnType<typeof buildDuplicationRows>}
 */
export function scanDuplication({
  targetDirs,
  cwd,
  ignoreGlobs = [],
  additionalFormats = [],
  requireFn = require,
  canon = canonicalPath,
  countLines = readLineCount,
}) {
  const runJscpd = loadRunJscpd(requireFn);
  assertKnownFormats(additionalFormats, runJscpd);
  // Without a path jscpd scans the whole working directory.
  if (targetDirs.length === 0) return [];
  const clones = detectClones(runJscpd, {
    targetDirs,
    cwd,
    formats: [...new Set([...jscpdFormatsFor(), ...additionalFormats])],
    ignore: relativeToCwd(ignoreGlobs, cwd, canon),
    canon,
  });
  return buildDuplicationRows(clones, (file) =>
    countLines(path.resolve(cwd, file)),
  );
}
