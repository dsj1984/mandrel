/**
 * `mandrel sync`: materialize `node_modules/mandrel/.agents/` into
 * `./.agents/` by plain file copy (never symlinks, so Windows and POSIX
 * match), then prune managed-zone files with no payload counterpart and write
 * the version marker. Idempotent; `--dry-run` writes nothing. `.agents/local/`
 * and `*.local.*` files are never copied into or pruned.
 *
 * No network, no shell. The one write outside `./.agents/` is the per-clone
 * `merge.mandrel-baseline.driver` git config, made only when the project's
 * tracked `.gitattributes` already declares the attribute — git will not run
 * a command shipped by the repo, so every fresh clone needs it installed
 * locally, and `sync` is the command every consumer runs.
 *
 * The `mandrel sync` command then applies pending migrations and generates
 * both hosts' files, in that order: generating validates the config, and the
 * resolver caches it. npm's postinstall loads this module and only copies, so
 * the generating code (which reaches `ajv`) is imported on demand.
 */

import nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { ensureBaselineMergeDriver } from '../../.agents/scripts/lib/bootstrap/baseline-merge-driver.js';
import { LEDGER_RELATIVE_PATH } from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { CODEX_SKILLS_DIR } from '../../.agents/scripts/lib/codex/skills-projection.js';
import { detectPackageManagerWithWorkspace } from '../../.agents/scripts/lib/detect-package-manager.js';
import {
  copyFileAtomic,
  writeFileAtomic,
} from '../../.agents/scripts/lib/util/atomic-write.js';
import { toPosix } from '../../.agents/scripts/lib/util/paths.js';
import { isSemver } from './version-check.js';
import { compareVersions } from './version-helpers.js';

export const PACKAGE_NAME = 'mandrel';

const AGENTS_DIR = '.agents';

/**
 * The oldest version an upgrade may start from. Mandrel ships no migration
 * step for this version or an earlier one.
 */
const SUPPORT_FLOOR = '2.97.0';

/**
 * What a project below the floor installs first: the first release whose
 * `mandrel sync` applies migrations itself. Earlier ones stop on retired keys.
 */
const WAYPOINT_VERSION = '2.149.0';

/**
 * How `mandrel sync` exits when it refuses a project below the floor. An
 * updater reads it from the release it just installed, so it never changes.
 */
export const SYNC_REFUSED_EXIT_CODE = 78;

const INSTALL_COMMANDS = Object.freeze({
  npm: 'npm install',
  pnpm: 'pnpm add -D',
  yarn: 'yarn add -D',
  bun: 'bun add -d',
});

/** Windows stat modes carry only the readonly flag, so only POSIX compares. */
const COMPARES_MODE = process.platform !== 'win32';

/** Top-level `.agents/` subdirectory reserved for consumer additions. */
export const LOCAL_ZONE_DIR = 'local';

/** Consumer local-override basenames (`instructions.local.md`, …). */
export const LOCAL_OVERRIDE_RE = /\.local\.[^.]+$/;

/**
 * `.agents/`-relative directory of the operator runbooks every sync lists in
 * its closing report, so `init`, `update` and the npm postinstall surface them
 * too. Adding or deleting a file here is the whole registration.
 */
export const RUNBOOKS_DIR = path.join('docs', 'runbooks');

/** `.agents/`-relative path of the version marker written after each sync. */
export const VERSION_MARKER_RELATIVE_PATH = '.mandrel-version';

/**
 * `.agents/`-relative path of the last version whose migrations all succeeded.
 * Separate from the version marker, which npm's postinstall moves on before
 * any migration has run.
 */
const MIGRATED_VERSION_RELATIVE_PATH = '.mandrel-migrated-version';

/**
 * Convert a project-root-relative POSIX path into the `.agents/`-relative,
 * OS-separator form {@link listDestFiles} enumerates. Throws on a path
 * outside `.agents/` at module load, since registering one would be a silent
 * no-op that reads as protection.
 *
 * @param {string} projectRelativePosixPath - e.g. `.agents/.install-manifest.json`.
 * @returns {string} e.g. `.install-manifest.json` (OS separators).
 */
function toManagedZoneRelative(projectRelativePosixPath) {
  const segments = projectRelativePosixPath.split('/');
  if (segments[0] !== AGENTS_DIR || segments.length < 2) {
    throw new Error(
      `generated-files registry: '${projectRelativePosixPath}' is not inside ${AGENTS_DIR}/ — ` +
        'only files the sync prune pass walks can be registered as never-pruned.',
    );
  }
  return path.join(...segments.slice(1));
}

/**
 * Framework-generated `.agents/` files with no payload counterpart, which the
 * prune pass would otherwise delete (losing the install ledger makes
 * `mandrel uninstall` silently reverse nothing). Register a new one here,
 * keyed off the generator's exported constant — not as a branch in
 * {@link listDestFiles}. Consumer overrides are a separate concept.
 */
export const GENERATED_FILES = Object.freeze([
  VERSION_MARKER_RELATIVE_PATH,
  MIGRATED_VERSION_RELATIVE_PATH,
  toManagedZoneRelative(LEDGER_RELATIVE_PATH),
]);

/**
 * Framework-generated `.agents/` directories, the prefix sibling of
 * {@link GENERATED_FILES}: everything under one is a projection `mandrel sync`
 * regenerates, so neither the payload copy, the prune pass nor the
 * `agents-drift` comparison treats it as payload. Keyed off the projector's
 * exported constant.
 */
export const GENERATED_DIRS = Object.freeze([
  toManagedZoneRelative(CODEX_SKILLS_DIR),
]);

/**
 * The top-level local zone or a {@link GENERATED_DIRS} directory — skipped by
 * both the payload walk and the prune walk.
 *
 * @param {import('node:fs').Dirent} ent
 * @param {string} rel - `.agents/`-relative path (OS separators).
 * @param {string} prefix - Parent's relative path (`''` at the top level).
 * @returns {boolean}
 */
function isSkippedDir(ent, rel, prefix) {
  if (!ent.isDirectory()) return false;
  if (prefix === '' && ent.name === LOCAL_ZONE_DIR) return true;
  return GENERATED_DIRS.includes(rel);
}

/**
 * Whether the prune walk leaves an entry alone: {@link isSkippedDir}, a
 * `*.local.*` override, or a {@link GENERATED_FILES} file.
 *
 * @param {import('node:fs').Dirent} ent
 */
function isPruneExempt(ent, rel, prefix) {
  if (ent.isDirectory()) return isSkippedDir(ent, rel, prefix);
  return LOCAL_OVERRIDE_RE.test(ent.name) || GENERATED_FILES.includes(rel);
}

/**
 * Version of the payload just copied, read at `packageRoot` — not the
 * running CLI's own version, which may differ.
 *
 * @param {string} packageRoot - Absolute path to the resolved package root.
 * @param {typeof nodeFs} fsImpl
 * @returns {string}
 */
export function resolvePackageVersion(packageRoot, fsImpl) {
  const pkgJsonPath = path.join(packageRoot, 'package.json');
  const parsed = JSON.parse(fsImpl.readFileSync(pkgJsonPath, 'utf8'));
  return String(parsed.version);
}

/** One-line version file under `.agents/`; `null` when absent or empty. */
function readVersionFile(consumerRoot, rel, fsImpl) {
  try {
    const file = path.join(consumerRoot, AGENTS_DIR, rel);
    return fsImpl.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function writeVersionFile(consumerRoot, rel, version, fsImpl) {
  if (readVersionFile(consumerRoot, rel, fsImpl) === version) return;
  const file = path.join(consumerRoot, AGENTS_DIR, rel);
  writeFileAtomic(file, `${version}\n`, { fsImpl });
}

/**
 * `null` when absent (pre-marker install or never synced), so callers can
 * fall back to content-hash drift checks.
 *
 * @param {string} consumerRoot - Consumer project root (not `.agents/`).
 * @param {typeof nodeFs} [fsImpl]
 * @returns {string | null}
 */
export function readVersionMarker(consumerRoot, fsImpl = nodeFs) {
  return readVersionFile(consumerRoot, VERSION_MARKER_RELATIVE_PATH, fsImpl);
}

/**
 * @param {string} consumerRoot
 * @param {typeof nodeFs} [fsImpl]
 * @returns {string | null}
 */
export function readMigratedVersion(consumerRoot, fsImpl = nodeFs) {
  return readVersionFile(consumerRoot, MIGRATED_VERSION_RELATIVE_PATH, fsImpl);
}

/**
 * @param {string} consumerRoot
 * @param {string} version
 * @param {typeof nodeFs} [fsImpl]
 */
export function writeMigratedVersion(consumerRoot, version, fsImpl = nodeFs) {
  writeVersionFile(
    consumerRoot,
    MIGRATED_VERSION_RELATIVE_PATH,
    version,
    fsImpl,
  );
}

/**
 * Resolved from the consumer project so it finds their install, not a copy
 * hoisted next to this module. Throws `MODULE_NOT_FOUND` when not installed.
 * Probes the `node_modules` folders itself because `require.resolve` caches a
 * link's target for the life of the process, and an update swaps that target;
 * `require.resolve` still answers for layouts without such a folder (PnP).
 *
 * @param {string} fromDir - Directory to resolve from (the consumer project).
 * @returns {string} Absolute path to the package root.
 */
export function defaultResolvePackageRoot(fromDir) {
  const requireFrom = createRequire(path.join(fromDir, 'noop.js'));
  for (const dir of requireFrom.resolve.paths(PACKAGE_NAME) ?? []) {
    const candidate = path.join(dir, PACKAGE_NAME);
    if (nodeFs.existsSync(path.join(candidate, 'package.json'))) {
      return nodeFs.realpathSync(candidate);
    }
  }
  const pkgJsonPath = requireFrom.resolve(`${PACKAGE_NAME}/package.json`);
  return path.dirname(pkgJsonPath);
}

/**
 * Every file under `dir` (relative, OS separators), skipping the top-level
 * local zone and {@link GENERATED_DIRS}.
 *
 * @param {string} dir - Absolute directory to walk.
 * @param {typeof nodeFs} fsImpl
 * @param {string} [prefix] - Accumulated relative prefix (internal).
 * @returns {string[]} Relative file paths.
 */
export function listFiles(dir, fsImpl, prefix = '') {
  const out = [];
  for (const ent of fsImpl.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? path.join(prefix, ent.name) : ent.name;
    if (isSkippedDir(ent, rel, prefix)) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listFiles(abs, fsImpl, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

/**
 * The version whose migrations the project has: the recorded one, else the
 * one whose `.agents/` it holds. `null` when neither is known.
 */
function readProjectVersion(projectRoot, fsImpl) {
  return (
    [
      readMigratedVersion(projectRoot, fsImpl),
      readVersionMarker(projectRoot, fsImpl),
    ].find(isSemver) ?? null
  );
}

/** The command that installs the waypoint, in the project's own manager. */
function waypointInstallCommand(projectRoot, fsImpl) {
  const { packageManager, workspaceRoot } = detectPackageManagerWithWorkspace(
    projectRoot,
    (file) => fsImpl.existsSync(file),
  );
  const flag = workspaceRoot ? ' -w' : '';
  return `${INSTALL_COMMANDS[packageManager]} ${PACKAGE_NAME}@${WAYPOINT_VERSION}${flag}`;
}

const isBelowFloor = (version) =>
  isSemver(version) && compareVersions(version, SUPPORT_FLOOR) < 0;

/** What is wrong; `from` counts only when the recorded version is supported. */
function describeBelowFloor(recorded, from) {
  const limit = `the installed release only upgrades projects on ${SUPPORT_FLOOR} or later. No project file was changed.\n`;
  if (isBelowFloor(recorded)) {
    return `mandrel: this project is on Mandrel ${recorded}, and ${limit}`;
  }
  if (!isBelowFloor(from)) return null;
  if (!recorded)
    return `mandrel: this project is on Mandrel ${from}, and ${limit}`;
  return (
    `mandrel: --from ${from} is too old: ${limit}` +
    `   → This project records ${recorded}. Run \`npx mandrel migrate\` without a range to apply what it still owes.\n` +
    `   If its migrations really stopped at ${from}:\n`
  );
}

/**
 * Why a project cannot upgrade, with the way out; `null` when it can, or when
 * its version is unknown. The closing line is for updaters up to 2.149.0, which
 * send the reader back to `mandrel sync` right after this text.
 *
 * @param {{ projectRoot: string, fs?: typeof nodeFs, from?: string }} opts
 *   `from` is a start version the operator named, judged as well as the one
 *   the project records.
 * @returns {string | null}
 */
export function explainBelowFloor({ projectRoot, fs = nodeFs, from }) {
  const problem = describeBelowFloor(readProjectVersion(projectRoot, fs), from);
  if (!problem) return null;
  return (
    problem +
    `   → Go through ${WAYPOINT_VERSION} first. It is older than the release now installed, so this is a step back:\n` +
    `       ${waypointInstallCommand(projectRoot, fs)}\n` +
    '       npx mandrel sync\n' +
    '       npx mandrel update\n' +
    '   → If `mandrel update` printed this, these steps replace any other advice it prints after them.\n'
  );
}

function installFile(src, dest, fsImpl) {
  if (!isSameFile(src, dest, fsImpl)) copyFileAtomic(src, dest, { fsImpl });
}

/**
 * Moves the marker to `version`. The version it replaces is the last one whose
 * migrations the project has, so it is kept as the migrated version unless one
 * is recorded.
 */
function writeVersionMarker(projectRoot, version, fsImpl) {
  const prior = readVersionMarker(projectRoot, fsImpl);
  if (prior === version) return;
  if (prior && !readMigratedVersion(projectRoot, fsImpl)) {
    writeMigratedVersion(projectRoot, prior, fsImpl);
  }
  writeVersionFile(projectRoot, VERSION_MARKER_RELATIVE_PATH, version, fsImpl);
}

/**
 * Size and permission bits first, then bytes: an unchanged payload file is
 * never rewritten, and a mode-only change re-lands with the source's mode.
 */
function isSameFile(src, dest, fsImpl) {
  let destStat;
  try {
    destStat = fsImpl.statSync(dest);
  } catch {
    return false;
  }
  const srcStat = fsImpl.statSync(src);
  if (destStat.size !== srcStat.size || !samePermissions(srcStat, destStat))
    return false;
  return fsImpl.readFileSync(src).equals(fsImpl.readFileSync(dest));
}

function samePermissions(a, b) {
  return !COMPARES_MODE || (a.mode & 0o777) === (b.mode & 0o777);
}

/**
 * Destination-tree enumeration for pruning. Skips the top-level local zone,
 * `*.local.*` overrides, {@link GENERATED_FILES} and {@link GENERATED_DIRS}.
 *
 * @param {string} dir - Absolute directory to walk.
 * @param {typeof nodeFs} fsImpl
 * @param {string} [prefix] - Accumulated relative prefix (internal).
 * @returns {string[]} Relative file paths.
 */
function listDestFiles(dir, fsImpl, prefix = '') {
  const out = [];
  let entries;
  try {
    entries = fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const rel = prefix ? path.join(prefix, ent.name) : ent.name;
    if (isPruneExempt(ent, rel, prefix)) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listDestFiles(abs, fsImpl, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Runs `migrate`, when the caller passed one; a throw becomes exit 1.
 *
 * @returns {boolean} `false` when a migration threw.
 */
function migrateProject({ migrate, projectRoot, fs, dryRun, io }) {
  const { write, writeErr, exit } = io;
  try {
    migrate?.({
      projectRoot,
      fs,
      dryRun,
      log: (line) => write(`${line}\n`),
    });
    return true;
  } catch (err) {
    writeErr(
      `mandrel sync: a migration failed: ${err instanceof Error ? err.message : err}\n` +
        '   → ./.agents/ is current, but the project files are not fully migrated. ' +
        'Fix the cause, then run `npx mandrel sync` again.\n',
    );
    exit(1);
    return false;
  }
}

/**
 * `migrate` is what `mandrel sync` adds over npm's postinstall, which calls
 * this without it: an install must not change project files. Both refuse a
 * project below the support floor before writing anything.
 *
 * @param {{
 *   argv?: string[],
 *   resolvePackageRoot?: (fromDir: string) => string,
 *   migrate?: (opts: { projectRoot: string, fs: typeof nodeFs, dryRun: boolean, log: (line: string) => void }) => unknown,
 *   fs?: typeof nodeFs,
 *   cwd?: () => string,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 *   exit?: (code: number) => void,
 *   ensureMergeDriver?: typeof ensureBaselineMergeDriver,
 * }} [opts]
 * @returns {{ ok: boolean, refused?: boolean, copied: number, planned: number, pruned: number, dryRun: boolean }}
 *   Summary (also returned in dry-run / error paths, `ok: false` on the latter).
 *   `refused` marks a project below the support floor, which exits
 *   {@link SYNC_REFUSED_EXIT_CODE}; every other failure exits 1.
 */
export function runSync({
  argv = [],
  resolvePackageRoot = defaultResolvePackageRoot,
  ensureMergeDriver = ensureBaselineMergeDriver,
  migrate,
  fs = nodeFs,
  cwd = () => process.cwd(),
  write = (s) => process.stdout.write(s),
  writeErr = (s) => process.stderr.write(s),
  exit = (code) => process.exit(code),
} = {}) {
  const dryRun = argv.includes('--dry-run');
  const projectRoot = cwd();
  const io = { write, writeErr, exit };
  const stop = (message, { code = 1, ...fields } = {}) => {
    writeErr(message);
    exit(code);
    return { ok: false, copied: 0, planned: 0, pruned: 0, dryRun, ...fields };
  };

  const belowFloor = explainBelowFloor({ projectRoot, fs });
  if (belowFloor) {
    return stop(belowFloor, { refused: true, code: SYNC_REFUSED_EXIT_CODE });
  }

  let packageRoot;
  try {
    packageRoot = resolvePackageRoot(projectRoot);
  } catch {
    return stop(
      `mandrel sync: cannot find '${PACKAGE_NAME}' in node_modules.\n` +
        `   → Install it first: npm install ${PACKAGE_NAME}\n`,
    );
  }

  const sourceRoot = path.join(packageRoot, '.agents');
  if (!fs.existsSync(sourceRoot)) {
    return stop(
      `mandrel sync: '${PACKAGE_NAME}' is installed but ships no .agents/ payload at ${sourceRoot}.\n` +
        `   → Reinstall the package: npm install ${PACKAGE_NAME}\n`,
    );
  }

  const destRoot = path.join(projectRoot, '.agents');
  const payloadFiles = listFiles(sourceRoot, fs);

  if (dryRun) {
    for (const rel of payloadFiles) {
      write(`would copy  ${path.join('.agents', rel)}\n`);
    }
    const payloadSet = new Set(payloadFiles);
    const destFiles = listDestFiles(destRoot, fs);
    const stale = destFiles.filter((f) => !payloadSet.has(f));
    for (const rel of stale) {
      write(`would prune ${path.join('.agents', rel)}\n`);
    }
    const ok = migrateProject({ migrate, projectRoot, fs, dryRun, io });
    write(
      `✅  Dry run: ${payloadFiles.length} file(s) would be installed, ${stale.length} stale file(s) would be pruned from ./.agents/\n`,
    );
    return {
      ok,
      copied: 0,
      planned: payloadFiles.length,
      pruned: 0,
      dryRun: true,
    };
  }

  for (const rel of payloadFiles) {
    installFile(path.join(sourceRoot, rel), path.join(destRoot, rel), fs);
  }

  const payloadSet = new Set(payloadFiles);
  const destFiles = listDestFiles(destRoot, fs);
  const staleFiles = destFiles.filter((f) => !payloadSet.has(f));
  for (const rel of staleFiles) {
    const dest = path.join(destRoot, rel);
    fs.unlinkSync(dest);
  }

  // Written after the prune as a second safeguard beside GENERATED_FILES.
  writeVersionMarker(projectRoot, resolvePackageVersion(packageRoot, fs), fs);

  const summary = {
    ok: true,
    copied: payloadFiles.length,
    planned: payloadFiles.length,
    pruned: staleFiles.length,
    dryRun: false,
  };
  if (!migrateProject({ migrate, projectRoot, fs, dryRun, io })) {
    return { ...summary, ok: false };
  }

  // Config half only; never allowed to fail the sync (no git, read-only config).
  const driver = ensureMergeDriver({
    projectRoot,
    configOnly: true,
    fsImpl: fs,
  });
  if (driver?.action === 'updated') {
    write('✅  Registered the baselines/*.json merge driver for this clone\n');
  }

  if (staleFiles.length > 0) {
    write(
      `✅  Installed ${payloadFiles.length} file(s) into ./.agents/ (pruned ${staleFiles.length} stale file(s))\n`,
    );
  } else {
    write(`✅  Installed ${payloadFiles.length} file(s) into ./.agents/\n`);
  }
  for (const runbook of listRunbooks(payloadFiles, (rel) =>
    fs.readFileSync(path.join(destRoot, rel), 'utf8'),
  )) {
    write(`📖  Runbook: ${runbook.title} — ${runbook.path}\n`);
  }
  return summary;
}

/**
 * The payload's runbooks, each titled by its first `# ` heading (its file name
 * when it has none), in path order.
 *
 * @param {string[]} payloadFiles - `.agents/`-relative payload paths.
 * @param {(rel: string) => string} readText - reads one payload file.
 * @returns {{ title: string, path: string }[]}
 */
export function listRunbooks(payloadFiles, readText) {
  return payloadFiles
    .filter((rel) => path.dirname(rel) === RUNBOOKS_DIR && rel.endsWith('.md'))
    .sort()
    .map((rel) => {
      let title;
      try {
        title = /^# (.+)$/m.exec(readText(rel))?.[1]?.trim();
      } catch {
        title = undefined;
      }
      return {
        title: title || path.basename(rel, '.md'),
        path: toPosix(path.join(AGENTS_DIR, rel)),
      };
    });
}

/**
 * Generate both hosts' files from the `.agents/` on disk. A failure, loading
 * the generator included, prints its cause and exits 1.
 *
 * @param {{
 *   command: string,
 *   cwd?: () => string,
 *   load?: () => Promise<{ generateProjections: (opts: { projectRoot: string, write: (s: string) => void }) => unknown }>,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 *   exit?: (code: number) => void,
 * }} opts `command` names the subcommand in messages.
 * @returns {Promise<boolean>} `false` when generating failed.
 */
export async function runGenerate({
  command,
  cwd = () => process.cwd(),
  load = () => import('./projections.js'),
  write = (s) => process.stdout.write(s),
  writeErr = (s) => process.stderr.write(s),
  exit = (code) => process.exit(code),
}) {
  try {
    const { generateProjections } = await load();
    generateProjections({ projectRoot: cwd(), write });
    return true;
  } catch (err) {
    writeErr(
      `mandrel ${command}: could not generate the slash commands, role agents and Codex files: ` +
        `${err instanceof Error ? err.message : err}\n` +
        '   → ./.agents/ is installed. Fix the cause, then run `npx mandrel sync` again.\n',
    );
    exit(1);
    return false;
  }
}

/** {@link applyPending}, saying so when a dry run finds nothing to migrate. */
function migrateAloud(applyPending) {
  return (opts) => {
    const count = applyPending(opts);
    if (opts.dryRun && count === 0) opts.log('would apply no migration');
    return count;
  };
}

const DRY_RUN_GENERATE =
  '    Then .claude/commands/, .claude/agents/, .agents/skills/workflows/ and .codex/agents/ would be generated.\n';

/**
 * `mandrel sync`: copy and prune, migrate, generate.
 *
 * @param {string[]} [argv]
 * @param {Omit<Parameters<typeof runSync>[0], 'argv' | 'migrate'> & Pick<Parameters<typeof runGenerate>[0], 'load'>} [deps]
 */
export default async function run(argv = [], { load, ...deps } = {}) {
  const { applyPending } = await import('../migrations/pending.js');
  const { ok, dryRun } = runSync({
    ...deps,
    argv,
    migrate: migrateAloud(applyPending),
  });
  if (!ok) return;
  const { cwd, write = (s) => process.stdout.write(s), writeErr, exit } = deps;
  if (dryRun) {
    write(DRY_RUN_GENERATE);
    return;
  }
  await runGenerate({ command: 'sync', cwd, load, write, writeErr, exit });
}
