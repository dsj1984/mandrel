/**
 * `mandrel update`: install the newest published version, then run `sync` and
 * `doctor` from the NEW binary (Node cannot hot-swap loaded modules, so
 * in-process phases would materialize the old payload), and surface the new
 * package's changelog. Already-newest with `.agents/` drift or a pending
 * migration runs `sync` alone. Never mutates git: it reports what to stage.
 * Windows: `npm`/`pnpm`/`yarn` are `.cmd` shims that need `shell: true` under
 * CVE-2024-27980; every argv here is a fixed vector, so that stays safe.
 */

import { spawnSync } from 'node:child_process';
import nodeFs from 'node:fs';
import path from 'node:path';

import { detectPackageManagerWithWorkspace } from '../../.agents/scripts/lib/detect-package-manager.js';
import { runInstallCommand } from '../../.agents/scripts/lib/install-cmd-parser.js';
import { listPending } from '../migrations/pending.js';
import { runAgentsDrift } from './registry.js';
import { defaultResolvePackageRoot, SYNC_REFUSED_EXIT_CODE } from './sync.js';
import {
  changedByUpdate,
  formatStagingReport,
  hasStagedChanges,
  readTreeState,
} from './update-git.js';
import { DEFAULT_CACHE_FILENAME, isSemver, isStale } from './version-check.js';
import {
  compareVersions,
  readOwnVersion,
  resolveConsumerPinSpec,
  resolveConsumerPinVersion,
} from './version-helpers.js';

const PACKAGE_NAME = 'mandrel';

const GITHUB_RELEASES_URL = 'https://github.com/dsj1984/mandrel/releases';

/**
 * The update decision's `current`: the consumer's declared pin (it is what
 * `npm-update` moves, so a pin lagging an inflated `node_modules` still
 * updates), else the consumer's resolved `node_modules` version. The executing
 * package's own is the last resort only: it is tautologically newest and would
 * hide a lagging consumer pin.
 *
 * @param {typeof nodeFs} [fs]
 * @param {{ resolvePackageRoot?: (fromDir: string) => string }} [opts]
 */
export function resolveCurrentVersionForUpdate(
  consumerRoot,
  fs = nodeFs,
  { resolvePackageRoot = defaultResolvePackageRoot } = {},
) {
  const pinned = resolveConsumerPinVersion(consumerRoot, fs);
  if (pinned) return pinned;
  try {
    const packageRoot = resolvePackageRoot(consumerRoot);
    const parsed = JSON.parse(
      fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
    );
    return String(parsed.version);
  } catch {
    return readOwnVersion(fs);
  }
}

/**
 * Newest published version via the daily freshness cache. `bypassCache` forces
 * one probe but still writes the cache.
 *
 * @param {{
 *   cachePath: string,
 *   fs?: typeof nodeFs,
 *   runner?: () => string,
 *   now?: Date,
 *   bypassCache?: boolean,
 *   log?: (msg: string) => void,
 * }} [opts]
 * @returns {Promise<string>} The newest published version string.
 */
async function defaultResolveTargetVersion({
  cachePath,
  fs = nodeFs,
  runner = defaultVersionRunner,
  now = new Date(),
  bypassCache = false,
  log = () => {},
}) {
  // Bypass via forceRefresh, never by shifting `now`: `now` is persisted as
  // `checkedAt`, and a shifted stamp would defeat the 24h window.
  const result = await isStale({
    cachePath,
    now,
    runner,
    forceRefresh: bypassCache,
    fs,
    log,
  });
  return String(result.latestVersion);
}

/**
 * @param {{ spawnSync?: typeof spawnSync }} [deps]
 */
export function defaultVersionRunner({ spawnSync: spawn = spawnSync } = {}) {
  const r = spawn('npm', ['view', PACKAGE_NAME, 'version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (r.error) {
    throw new Error(
      `mandrel update: failed to probe newest ${PACKAGE_NAME} version: ${r.error.message}`,
    );
  }
  if (r.status !== 0) {
    const snippet = (r.stderr || r.stdout || '').trim().slice(0, 200);
    throw new Error(
      `mandrel update: \`npm view ${PACKAGE_NAME} version\` exited ${r.status}: ${snippet}`,
    );
  }
  const version = String(r.stdout || '').trim();
  if (!isSemver(version)) {
    throw new Error(
      `mandrel update: \`npm view ${PACKAGE_NAME} version\` returned no semver version`,
    );
  }
  return version;
}

/**
 * @param {'pnpm' | 'yarn' | 'npm'} packageManager
 */
function repairInstallCommand(packageManager) {
  if (packageManager === 'pnpm') return 'pnpm install';
  if (packageManager === 'yarn') return 'yarn install';
  return 'npm install';
}

/**
 * The lockfile-detected package manager, so the bump runs under the tool that
 * owns the tree (npm in a pnpm workspace fails and can corrupt `node_modules`).
 * `workspaceRoot` means `pnpm add` needs `-w`. `bun` coerces to `npm`: the
 * install builder has no bun command.
 *
 * @param {typeof nodeFs} [fs]
 * @returns {{ packageManager: 'pnpm' | 'yarn' | 'npm', workspaceRoot: boolean }}
 */
export function detectPackageManager(cwd = process.cwd(), fs = nodeFs) {
  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  const result = detectPackageManagerWithWorkspace(cwd, exists);
  const packageManager =
    result.packageManager === 'bun' ? 'npm' : result.packageManager;
  return { packageManager, workspaceRoot: result.workspaceRoot };
}

/**
 * The save flag and spec that keep the consumer's pin style: an exact pin
 * gains the manager's save-exact flag, a tilde rides in the spec (which all
 * three managers record as-is), and caret or unknown keeps the bare spec.
 *
 * @param {'pnpm' | 'yarn' | 'npm'} packageManager
 * @param {'^' | '~' | '' | null} pinOperator
 * @returns {{ exact: string, spec: string }}
 */
function pinPreservingSpec(target, packageManager, pinOperator) {
  const exactFlag = packageManager === 'yarn' ? '--exact' : '--save-exact';
  return {
    exact: pinOperator === '' ? ` ${exactFlag}` : '',
    spec: `${PACKAGE_NAME}@${pinOperator === '~' ? '~' : ''}${target}`,
  };
}

function assertSemverTarget(target) {
  if (!isSemver(target)) {
    throw new Error('mandrel update: install target is not a semver version');
  }
}

/**
 * The install command; a non-semver `target` throws before any string is
 * built. An `--install-cmd` override is used verbatim except
 * that `{target}` is replaced with the resolved semver. Otherwise the
 * consumer's current pin operator decides the save style: exact keeps an
 * exact pin, tilde keeps a tilde, and caret or unknown keeps today's form.
 *
 * @param {string} target
 * @param {string} [override]
 * @param {{
 *   packageManager?: 'pnpm' | 'yarn' | 'npm',
 *   workspaceRoot?: boolean,
 *   pinOperator?: '^' | '~' | '' | null,
 * }} [detected]
 * @returns {string}
 */
export function resolveInstallCmd(
  target,
  override,
  { packageManager = 'npm', workspaceRoot = false, pinOperator = null } = {},
) {
  assertSemverTarget(target);
  const trimmed = String(override ?? '').trim();
  if (trimmed.length > 0) {
    return trimmed.includes('{target}')
      ? trimmed.replaceAll('{target}', target)
      : trimmed;
  }
  const { exact, spec } = pinPreservingSpec(
    target,
    packageManager,
    pinOperator,
  );
  if (packageManager === 'pnpm') {
    return `pnpm add -D${exact} ${spec}${workspaceRoot ? ' -w' : ''}`;
  }
  if (packageManager === 'yarn') {
    return `yarn add -D${exact} ${spec}`;
  }
  return `npm install${exact} ${spec}`;
}

/**
 * Install `target` with the detected package manager (no git mutation). The
 * shared `runInstallCommand` tokenizes and escapes per-arg under the win32
 * shell. A failure names the repair install so `node_modules` is never left
 * silently half-mutated.
 *
 * @param {string} target
 * @param {{
 *   installCmd?: string,
 *   runInstall?: typeof runInstallCommand,
 *   cwd?: string,
 *   fs?: typeof nodeFs,
 * }} [opts]
 * @returns {void}
 */
export function defaultNpmUpdate(
  target,
  {
    installCmd,
    runInstall = runInstallCommand,
    cwd = process.cwd(),
    fs = nodeFs,
  } = {},
) {
  const detected = detectPackageManager(cwd, fs);
  const pinOperator = resolveConsumerPinSpec(cwd, fs)?.operator ?? null;
  const cmd = resolveInstallCmd(target, installCmd, {
    ...detected,
    pinOperator,
  });
  const repairHint =
    `\n   → If node_modules looks wrong, run \`${repairInstallCommand(detected.packageManager)}\`` +
    ' to restore it to a consistent state.';
  let r;
  try {
    r = runInstall(cmd, cwd);
  } catch (err) {
    throw new Error(
      `mandrel update: install command \`${cmd}\` failed to spawn: ${err.message}${repairHint}`,
    );
  }
  if (r.status !== 0) {
    const snippet = (r.stderr || '').trim().slice(0, 200);
    throw new Error(
      `mandrel update: install command \`${cmd}\` exited ${r.status}: ${snippet}${repairHint}`,
    );
  }
}

/**
 * Print the changelog sections in `(current, target]` from the installed
 * package's own `docs/CHANGELOG.md`. Best-effort: an unreadable file or a
 * missing section becomes a warning with the Releases link, never a throw.
 *
 * @param {string} target
 * @param {{
 *   current?: string,
 *   projectRoot: string,
 *   resolvePackageRoot?: (fromDir: string) => string,
 *   fs?: typeof nodeFs,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 * }} opts
 * @returns {void}
 */
function defaultSurfaceChangelog(
  target,
  {
    current,
    projectRoot,
    resolvePackageRoot = defaultResolvePackageRoot,
    fs = nodeFs,
    write = (s) => process.stdout.write(s),
    writeErr = (s) => process.stderr.write(s),
  },
) {
  let raw;
  try {
    // Resolved only now: this process may still run from the old version's
    // folder, which pnpm leaves on disk.
    const packageRoot = resolvePackageRoot(projectRoot);
    raw = fs.readFileSync(
      path.join(packageRoot, 'docs', 'CHANGELOG.md'),
      'utf8',
    );
  } catch {
    writeErr(
      `mandrel update: changelog not available for v${target} — ` +
        `view the release notes at ${GITHUB_RELEASES_URL}\n`,
    );
    return;
  }

  const sections = parseChangelogSections(raw);
  const relevant = sections.filter((s) => {
    const aboveFloor = current ? compareVersions(s.version, current) > 0 : true;
    const atOrBelowTarget = compareVersions(s.version, target) <= 0;
    return aboveFloor && atOrBelowTarget;
  });

  if (relevant.length === 0) {
    writeErr(
      `mandrel update: no CHANGELOG section found for v${target} — ` +
        `view the release notes at ${GITHUB_RELEASES_URL}\n`,
    );
    return;
  }

  write(`\nChangelog for v${target}:\n`);
  for (const section of relevant) {
    write(`${section.body.trimEnd()}\n`);
  }
}

/**
 * Split a release-please changelog on `## [<version>]` headers; each body
 * includes its header line.
 *
 * @returns {Array<{ version: string, body: string }>}
 */
function parseChangelogSections(raw) {
  const lines = String(raw).split('\n');
  const headerRe = /^## \[(\d+\.\d+\.\d+)\]/;
  const sections = [];
  let curVersion = null;
  let curLines = [];

  const flush = () => {
    if (curVersion) {
      sections.push({ version: curVersion, body: curLines.join('\n') });
    }
  };

  for (const line of lines) {
    const m = headerRe.exec(line);
    if (m) {
      flush();
      curVersion = m[1];
      curLines = [line];
    } else if (curVersion) {
      curLines.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * The consumer's installed `bin/mandrel.js`, NOT the `.bin` shim: the script
 * ships non-executable and pnpm symlinks the shim straight at it, so spawning
 * the shim fails with EACCES. Node runs the script directly instead.
 *
 * @param {{ resolvePackageRoot?: (fromDir: string) => string }} [opts]
 */
export function resolveNewBinScriptPath(
  projectRoot,
  { resolvePackageRoot = defaultResolvePackageRoot } = {},
) {
  const packageRoot = resolvePackageRoot(projectRoot);
  return path.join(packageRoot, 'bin', 'mandrel.js');
}

/**
 * Run one post-install phase as `node <binScript> <phase> …` so the new
 * package's code executes; no shell is needed on any platform. Throws only on
 * a spawn error.
 *
 * @param {string} phase
 * @param {string[]} args
 * @param {{
 *   binPath: string,
 *   cwd: string,
 *   write: (s: string) => void,
 *   writeErr: (s: string) => void,
 *   spawnFn?: typeof spawnSync,
 * }} opts
 * @returns {{ ok: boolean, refused: boolean, stdout: string, stderr: string }}
 *   `refused` marks a project the new package cannot upgrade; it changed nothing.
 */
export function defaultSpawnPhase(
  phase,
  args,
  { binPath, cwd, write, writeErr, spawnFn = spawnSync },
) {
  const argv = [phase, ...args];
  const r = spawnFn(process.execPath, [binPath, ...argv], {
    cwd,
    encoding: 'utf8',
  });
  const stdout = typeof r.stdout === 'string' ? r.stdout : '';
  const stderr = typeof r.stderr === 'string' ? r.stderr : '';
  if (stdout) write(stdout);
  if (stderr) writeErr(stderr);
  if (r.error) {
    throw new Error(
      `mandrel update: failed to spawn \`mandrel ${phase}\` from new binary: ${r.error.message}`,
    );
  }
  return {
    ok: r.status === 0,
    refused: r.status === SYNC_REFUSED_EXIT_CODE,
    stdout,
    stderr,
  };
}

/** The `--dry-run` printout of the full-upgrade step order. */
const STEP_PLAN = ['npm-update', 'runSync', 'doctor', 'surface changelog'];

/** @typedef {{ kind: 'npm-update' | 'spawn' | 'doctor', label: string, phase?: string, args?: string[], failMessage?: string }} UpdateStep */

/**
 * The fatal phase: a non-zero exit throws `failMessage`, unless it is a
 * refusal. The message names `sync`, not `update`, as the way on: the version
 * is already newest by then, so a second update may find nothing to do.
 * `label` is what `stepsRun[]` reports.
 *
 * @param {'new' | 'installed'} binary Which package the message names.
 * @returns {UpdateStep}
 */
function syncStep(binary) {
  return {
    kind: 'spawn',
    phase: 'sync',
    args: [],
    label: 'runSync',
    failMessage:
      `mandrel update: \`mandrel sync\` from ${binary} binary exited non-zero — ` +
      'the project is only partly upgraded, so do not commit it. Fix the cause ' +
      'named above, then run `npx mandrel sync` and `npx mandrel doctor`.',
  };
}

/**
 * A `doctor` failure is soft (`doctor-failed`, exit 1), unlike `sync`.
 *
 * @returns {UpdateStep[]}
 */
function fullUpgradeSteps() {
  return [
    { kind: 'npm-update', label: 'npm-update' },
    syncStep('new'),
    { kind: 'doctor', phase: 'doctor', args: [], label: 'doctor' },
  ];
}

/**
 * Pure (no I/O) choice of action and phase plan.
 *
 * @param {{ current: string, target: string, dryRun: boolean, hasDrift: boolean }} input
 * @returns {{
 *   action: 'up-to-date' | 'dry-run' | 'resynced' | 'updated',
 *   steps: UpdateStep[],
 *   variant?: 'drift-heal' | 'full-upgrade',
 * }}
 */
export function planUpdate({ current, target, dryRun, hasDrift }) {
  const versionCurrent = compareVersions(target, current) <= 0;

  if (versionCurrent) {
    if (!hasDrift) {
      return { action: 'up-to-date', steps: [] };
    }
    if (dryRun) {
      return { action: 'dry-run', steps: [], variant: 'drift-heal' };
    }
    return { action: 'resynced', steps: [syncStep('installed')] };
  }

  // Drift is irrelevant here: the post-upgrade doctor re-checks it.
  if (dryRun) {
    return { action: 'dry-run', steps: [], variant: 'full-upgrade' };
  }
  return { action: 'updated', steps: fullUpgradeSteps() };
}

/**
 * `--install-cmd <cmd>` or `--install-cmd=<cmd>`; the shell has already joined
 * a quoted value into one token.
 */
function parseInstallCmdFlag(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--install-cmd') {
      return argv[i + 1];
    }
    if (arg.startsWith('--install-cmd=')) {
      return arg.slice('--install-cmd='.length);
    }
  }
  return undefined;
}

const STAGED_WARNING =
  '⚠️  The git index already has staged changes, which a commit of this upgrade would include. ' +
  'Unstage them first if they are unrelated: git restore --staged <path>\n';

/**
 * Whether the project's own `package.json` declares the dependency an update
 * would move.
 *
 * @param {string} projectRoot
 * @param {typeof nodeFs} fs
 */
function declaresMandrel(projectRoot, fs) {
  let pkg;
  try {
    pkg = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
    );
  } catch {
    return false;
  }
  return [
    pkg?.dependencies,
    pkg?.devDependencies,
    pkg?.optionalDependencies,
  ].some((deps) => Object.hasOwn(deps ?? {}, PACKAGE_NAME));
}

const NOT_DECLARED =
  `mandrel update: the package.json in this folder does not list \`${PACKAGE_NAME}\` ` +
  'under dependencies, devDependencies or optionalDependencies. Nothing was installed.\n' +
  '   → Run it from the folder that declares the dependency, or add it first: npm install -D mandrel\n';

/** A stale `.agents/`, or a migration that still matches the project. */
function hasDrifted(cwd) {
  return (
    !runAgentsDrift({ cwd }).ok ||
    listPending({ projectRoot: cwd() }).length > 0
  );
}

/**
 * Drive `planUpdate`'s steps. A doctor failure still surfaces the changelog,
 * then exits 1. A refused sync stops the plan and exits 1 with no advice added:
 * its own output already names the only steps that work.
 *
 * @param {{
 *   steps: UpdateStep[],
 *   target: string,
 *   installCmd: string | undefined,
 *   npmUpdate: ((version: string, opts: { installCmd?: string }) => unknown | Promise<unknown>) | undefined,
 *   spawnPhase: ((phase: string, args: string[], opts: object) => { ok: boolean, refused?: boolean } | Promise<{ ok: boolean, refused?: boolean }>) | undefined,
 *   surfaceChangelog: ((version: string) => unknown | Promise<unknown>) | undefined,
 *   resolveBinScript: (projectRoot: string) => string,
 *   projectRoot: string,
 *   write: (s: string) => void,
 *   writeErr: (s: string) => void,
 *   exit: (code: number) => void,
 * }} ctx
 * @returns {Promise<{ stepsRun: string[], doctorOk: boolean, refused?: boolean }>}
 */
async function executePlan({
  steps,
  target,
  installCmd,
  npmUpdate,
  spawnPhase,
  surfaceChangelog,
  resolveBinScript,
  projectRoot,
  write,
  writeErr,
  exit,
}) {
  const stepsRun = [];
  let doctorOk = true;

  // Resolved lazily after `npm-update`, so a missing npmUpdate seam reports
  // its own error first.
  let binPath;
  const binScript = () => {
    if (binPath === undefined) binPath = resolveBinScript(projectRoot);
    return binPath;
  };

  for (const step of steps) {
    if (step.kind === 'npm-update') {
      if (typeof npmUpdate !== 'function') {
        throw new Error(
          'mandrel update: npmUpdate seam is required to bump the dependency',
        );
      }
      // Steps run in order: each phase depends on the one before it.
      await npmUpdate(target, { installCmd });
      stepsRun.push(step.label);
      continue;
    }

    // Steps run in order: each phase depends on the one before it.
    const result = await spawnPhase(step.phase, step.args, {
      binPath: binScript(),
      cwd: projectRoot,
      write,
      writeErr,
    });
    stepsRun.push(step.label);

    if (step.kind === 'doctor') {
      doctorOk = result.ok;
    } else if (result.refused) {
      exit(1);
      return { stepsRun, doctorOk, refused: true };
    } else if (!result.ok) {
      throw new Error(step.failMessage);
    }
  }

  if (typeof surfaceChangelog === 'function') {
    await surfaceChangelog(target);
  }

  if (!doctorOk) {
    writeErr(
      `mandrel update: upgraded to v${target} but doctor reported failures.\n` +
        '   → Apply the remedies above, then run `npx mandrel doctor` again before you commit.\n',
    );
    exit(1);
  }

  return { stepsRun, doctorOk };
}

/**
 * @param {{
 *   argv?: string[],
 *   currentVersion?: string | (() => string),
 *   resolveTargetVersion?: () => (string | Promise<string>),
 *   npmUpdate?: (version: string, opts: { installCmd?: string }) => unknown | Promise<unknown>,
 *   checkDrift?: () => (boolean | Promise<boolean>),
 *   spawnPhase?: (phase: string, args: string[], opts: { binPath: string, cwd: string, write: (s: string) => void, writeErr: (s: string) => void }) => Promise<{ ok: boolean, refused?: boolean, stdout: string, stderr: string }> | { ok: boolean, refused?: boolean, stdout: string, stderr: string },
 *   surfaceChangelog?: (version: string) => unknown | Promise<unknown>,
 *   readTree?: typeof readTreeState,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 *   exit?: (code: number) => void,
 *   cwd?: () => string,
 *   resolveBinScript?: (projectRoot: string) => string,
 * }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   action: 'updated' | 'resynced' | 'dry-run' | 'up-to-date' | 'doctor-failed' | 'refused',
 *   currentVersion: string,
 *   targetVersion: string | null,
 *   stepsRun: string[],
 *   dryRun: boolean,
 * }>}
 */
export async function runUpdate({
  argv = [],
  currentVersion,
  resolveTargetVersion,
  npmUpdate,
  spawnPhase,
  surfaceChangelog,
  readTree = readTreeState,
  write = (s) => process.stdout.write(s),
  writeErr = (s) => process.stderr.write(s),
  exit = (code) => process.exit(code),
  cwd = () => process.cwd(),
  checkDrift = () => hasDrifted(cwd),
  resolveBinScript = resolveNewBinScriptPath,
} = {}) {
  const dryRun = argv.includes('--dry-run');
  const installCmd = parseInstallCmdFlag(argv);

  const current =
    typeof currentVersion === 'function'
      ? currentVersion()
      : (currentVersion ?? readOwnVersion());

  if (typeof resolveTargetVersion !== 'function') {
    throw new Error(
      'mandrel update: resolveTargetVersion seam is required to determine the newest version',
    );
  }
  const target = String(await resolveTargetVersion());

  // Probe drift only when already newest; a real bump never calls the seam.
  const hasDrift =
    compareVersions(target, current) <= 0 ? Boolean(await checkDrift()) : false;

  const plan = planUpdate({ current, target, dryRun, hasDrift });

  if (plan.action === 'up-to-date') {
    write(`✅  Already up to date (v${current} is the newest version).\n`);
    return {
      ok: true,
      action: 'up-to-date',
      currentVersion: current,
      targetVersion: target,
      stepsRun: [],
      dryRun,
    };
  }

  if (plan.action === 'dry-run') {
    if (plan.variant === 'drift-heal') {
      write(
        `mandrel update — drift detected, sync heal planned (v${current} is already current)\n`,
      );
      write(
        '  1. runSync — copy .agents/ from the installed package, apply pending migrations, generate the command and agent files\n',
      );
      write('Dry run: no files written.\n');
    } else {
      write(`mandrel update — planned upgrade v${current} → v${target}\n`);
      STEP_PLAN.forEach((step, i) => {
        write(`  ${i + 1}. ${step}\n`);
      });
      write('Dry run: no files written, no dependency bumped.\n');
    }
    return {
      ok: true,
      action: 'dry-run',
      currentVersion: current,
      targetVersion: target,
      stepsRun: [],
      dryRun: true,
    };
  }

  const projectRoot = cwd();
  const treeBefore = readTree(projectRoot);
  if (hasStagedChanges(treeBefore)) writeErr(STAGED_WARNING);

  if (plan.action === 'resynced') {
    write(
      `Healing drift (v${current} is already current, but .agents/ is stale or a migration is pending)…\n`,
    );
  } else {
    write(`Updating v${current} → v${target}…\n`);
  }

  const { stepsRun, doctorOk, refused } = await executePlan({
    steps: plan.steps,
    target,
    installCmd,
    npmUpdate,
    spawnPhase,
    // Nothing was installed on a resync, so there is no range to print.
    surfaceChangelog: plan.action === 'updated' ? surfaceChangelog : undefined,
    resolveBinScript,
    projectRoot,
    write,
    writeErr,
    exit,
  });

  if (refused) {
    return {
      ok: false,
      action: 'refused',
      currentVersion: current,
      targetVersion: target,
      stepsRun,
      dryRun: false,
    };
  }

  const staging = () => {
    const changed = changedByUpdate(treeBefore, readTree(projectRoot));
    const line = formatStagingReport(changed);
    return line ? ` ${line}` : '';
  };

  if (plan.action === 'resynced') {
    write(`✅  Synced (v${current} is already the newest).${staging()}\n`);
    return {
      ok: true,
      action: 'resynced',
      currentVersion: current,
      targetVersion: target,
      stepsRun,
      dryRun: false,
    };
  }

  if (!doctorOk) {
    return {
      ok: false,
      action: 'doctor-failed',
      currentVersion: current,
      targetVersion: target,
      stepsRun,
      dryRun: false,
    };
  }

  write(`✅  Updated to v${target}.${staging()}\n`);
  return {
    ok: true,
    action: 'updated',
    currentVersion: current,
    targetVersion: target,
    stepsRun,
    dryRun: false,
  };
}

/**
 * Entry point for `bin/mandrel.js`: wires the production seams. `deps` exposes
 * the process boundaries for tests only; it is not public contract.
 *
 * @param {string[]} argv
 * @param {{
 *   currentVersion?: string,
 *   cachePath?: string,
 *   fs?: typeof nodeFs,
 *   now?: Date,
 *   versionRunner?: () => string,
 *   runInstall?: (installCmd: string, cwd: string) => { status: number, stderr: string },
 *   spawnFn?: typeof spawnSync,
 *   resolvePackageRoot?: (fromDir: string) => string,
 *   runUpdate?: typeof runUpdate,
 *   cwd?: () => string,
 *   resolveBinScript?: (projectRoot: string) => string,
 *   checkDrift?: () => (boolean | Promise<boolean>),
 *   readTree?: typeof readTreeState,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 *   exit?: (code: number) => void,
 *   log?: (msg: string) => void,
 * }} [deps]
 * @returns {Promise<void>}
 */
export default async function run(argv = [], deps = {}) {
  const {
    fs = nodeFs,
    cachePath,
    now,
    versionRunner,
    runInstall,
    spawnFn,
    resolvePackageRoot,
    runUpdate: runUpdateImpl = runUpdate,
    write = (s) => process.stdout.write(s),
    writeErr = (s) => process.stderr.write(s),
    exit = (code) => process.exit(code),
    log,
    cwd,
    resolveBinScript,
    checkDrift,
    readTree,
  } = deps;

  const cwdFn = typeof cwd === 'function' ? cwd : () => process.cwd();

  if (!declaresMandrel(cwdFn(), fs)) {
    writeErr(NOT_DECLARED);
    exit(1);
    return;
  }

  const current =
    deps.currentVersion ?? resolveCurrentVersionForUpdate(cwdFn(), fs);

  const productionSpawnPhase = (phase, args, opts) =>
    defaultSpawnPhase(phase, args, {
      ...opts,
      ...(spawnFn ? { spawnFn } : {}),
    });

  await runUpdateImpl({
    argv,
    currentVersion: current,
    // An explicit update always bypasses the 24h cache.
    resolveTargetVersion: () =>
      defaultResolveTargetVersion({
        cachePath:
          cachePath ?? path.join(process.cwd(), 'temp', DEFAULT_CACHE_FILENAME),
        fs,
        runner: versionRunner ?? defaultVersionRunner,
        now: now ?? new Date(),
        bypassCache: true,
        log: log ?? (() => {}),
      }),
    npmUpdate: (target, { installCmd } = {}) =>
      defaultNpmUpdate(target, {
        ...(installCmd ? { installCmd } : {}),
        runInstall: runInstall ?? runInstallCommand,
        fs,
      }),
    ...(checkDrift ? { checkDrift } : {}),
    ...(readTree ? { readTree } : {}),
    spawnPhase: productionSpawnPhase,
    surfaceChangelog: (target) =>
      defaultSurfaceChangelog(target, {
        current,
        projectRoot: cwdFn(),
        ...(resolvePackageRoot ? { resolvePackageRoot } : {}),
        fs,
        write,
        writeErr,
      }),
    write,
    writeErr,
    exit,
    cwd: cwdFn,
    resolveBinScript,
  });
}
