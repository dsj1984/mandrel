/* node:coverage ignore file -- node_modules placement strategies (symlink/copy/install); pure filesystem I/O, integration-shaped */

/**
 * Strategies for populating a new worktree's `node_modules`: `per-worktree`
 * (PM install), `clone` (copy-on-write clone of the donor, else a plain copy,
 * else install), `symlink` (to a donor; opt-in on Windows) and `pnpm-store`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnChild } from '../child-exec.js';
import { detectPackageManager } from '../detect-package-manager.js';
import { sleepSync } from '../util/sleep.js';
import { findNestedInstall } from './workspace-installs.js';

/**
 * Every spawn here goes through `spawnChild` so the wrapper's stdout ceiling
 * applies: a chatty install overflowing Node's 1 MiB default would be killed
 * mid-write and leave a half-populated `node_modules`. An injected `spawnFn`
 * becomes the wrapper's `run` seam, so tests still see every call.
 */
function runChild(spawnFn, cmd, args, opts) {
  return spawnChild(cmd, args, spawnFn ? { ...opts, run: spawnFn } : opts);
}

/**
 * Clone donor: `primeFromPath` when pinned, else the (host-installed) repo root.
 *
 * @param {{ config: object, repoRoot: string }} ctx
 */
function resolveCloneDonor(ctx) {
  const primeFromPath = ctx.config?.primeFromPath;
  return primeFromPath
    ? path.resolve(ctx.repoRoot, primeFromPath)
    : path.resolve(ctx.repoRoot);
}

/**
 * @param {{ config: object, platform: NodeJS.Platform, logger: object, repoRoot: string }} ctx
 */
export function applyNodeModulesStrategy(ctx, wtPath) {
  const strategy = ctx.config.nodeModulesStrategy ?? 'per-worktree';

  switch (strategy) {
    case 'per-worktree':
    case 'pnpm-store':
      return;

    case 'clone': {
      cloneNodeModules(ctx, wtPath);
      return;
    }

    case 'symlink':
      symlinkNodeModules(ctx, wtPath);
      return;

    default:
      throw new Error(
        `WorktreeManager: unknown nodeModulesStrategy '${strategy}'. ` +
          'Expected per-worktree | clone | symlink | pnpm-store.',
      );
  }
}

function symlinkNodeModules(ctx, wtPath) {
  const primeFromPath = ctx.config.primeFromPath;
  if (!primeFromPath) {
    throw new Error(
      "WorktreeManager: nodeModulesStrategy='symlink' requires orchestration.worktreeIsolation.primeFromPath.",
    );
  }
  if (ctx.platform === 'win32' && !ctx.config.allowSymlinkOnWindows) {
    throw new Error(
      "WorktreeManager: nodeModulesStrategy='symlink' refuses on Windows. " +
        'Symlink semantics vary by Windows version and may require admin rights. ' +
        'Set orchestration.worktreeIsolation.allowSymlinkOnWindows=true to opt in.',
    );
  }

  const resolvedPrime = path.resolve(ctx.repoRoot, primeFromPath);
  const primeNodeModules = path.join(resolvedPrime, 'node_modules');
  if (!fs.existsSync(primeNodeModules)) {
    throw new Error(
      `WorktreeManager: primeFromPath '${primeFromPath}' has no node_modules directory. ` +
        'Prime the donor worktree (run install there) before using the symlink strategy.',
    );
  }

  const target = path.join(wtPath, 'node_modules');
  try {
    // A junction needs no admin rights on Windows. Keyed off the real host
    // OS: `ctx.platform` is a test hook the filesystem ignores.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(primeNodeModules, target, linkType);
  } catch (err) {
    throw new Error(
      `WorktreeManager: failed to symlink node_modules for ${wtPath}: ${err.message}`,
    );
  }
  ctx.logger.info(
    `worktree.node_modules strategy=symlink target=${target} source=${primeNodeModules}`,
  );
}

/** Bounds one `cp` of the whole tree, clone or copy. */
const PLACE_TIMEOUT_MS = 120_000;

/**
 * Why the donor's `node_modules` cannot stand in for an install, or `null`.
 * Checked before anything is written, so a refused tree goes straight to the
 * install.
 *
 * @returns {{ reason: string, detail?: string } | null}
 */
function placementRefusal(ctx, { donor, source, target, wtPath, fsLike }) {
  // Real host OS, not `ctx.platform`: Windows has no `cp` here.
  if (process.platform === 'win32') return { reason: 'windows-unsupported' };
  if (!fsLike.existsSync(source)) {
    return { reason: 'donor-node-modules-missing', detail: `donor=${source}` };
  }
  // cp would nest into an existing dir; let the install-skip probe decide.
  if (fsLike.existsSync(target)) {
    return { reason: 'target-exists', detail: `target=${target}` };
  }
  // No lockfile in the worktree means nothing to compare or `ci` against.
  const wanted = lockfileHash(wtPath, fsLike);
  if (wanted !== null && wanted !== lockfileHash(donor, fsLike)) {
    return { reason: 'lockfile-mismatch' };
  }
  const nested = findNestedInstall(donor, { worktreeRoot: ctx.worktreeRoot });
  if (nested) {
    return { reason: 'workspace-node-modules', detail: `package=${nested}` };
  }
  return null;
}

/**
 * `cp` the donor tree to `target`; a partial result is removed so the next
 * attempt, or the install, starts empty.
 */
function placeTree(ctx, { method, flags, source, target, wtPath, io }) {
  const result = runChild(io.spawnFn, 'cp', [...flags, '-R', source, target], {
    cwd: wtPath,
    stdio: 'pipe',
    encoding: 'utf-8',
    timeout: PLACE_TIMEOUT_MS,
  });
  if (result.status === 0) {
    ctx.logger.info(
      `worktree.node_modules strategy=clone method=${method} target=${target} source=${source}`,
    );
    return true;
  }
  try {
    io.fsLike.rmSync(target, { recursive: true, force: true });
  } catch {
    // best-effort
  }
  // A failed clone is the normal case off a copy-on-write filesystem.
  const log = method === 'clone' ? ctx.logger.info : ctx.logger.warn;
  log.call(
    ctx.logger,
    `worktree.node_modules strategy=clone method=${method} failed ` +
      `(${describeAttemptFailure(result, PLACE_TIMEOUT_MS)}) stderr=${(result.stderr ?? '').slice(0, 300)}`,
  );
  return false;
}

/**
 * Place the donor's `node_modules` in the worktree: a copy-on-write clone,
 * else a plain copy. A fast path only: every refusal or failure returns
 * `cloned: false` (never throws) and the regular install runs instead.
 *
 * @param {{ config: object, platform: NodeJS.Platform, logger: object, repoRoot: string, worktreeRoot?: string }} ctx
 * @param {string} wtPath
 * @param {{ spawnFn?: Function, fsLike?: typeof fs }} [io]
 * @returns {{ cloned: boolean, method?: 'clone'|'copy', reason?: string }}
 */
export function cloneNodeModules(ctx, wtPath, { spawnFn, fsLike = fs } = {}) {
  const donor = resolveCloneDonor(ctx);
  const source = path.join(donor, 'node_modules');
  const target = path.join(wtPath, 'node_modules');
  const refusal = placementRefusal(ctx, {
    donor,
    source,
    target,
    wtPath,
    fsLike,
  });
  if (refusal) {
    ctx.logger.info(
      `worktree.node_modules strategy=clone fallback=per-worktree reason=${refusal.reason}${refusal.detail ? ` ${refusal.detail}` : ''}`,
    );
    return { cloned: false, reason: refusal.reason };
  }

  // `--reflink=always` (not `auto`), so the log tells a clone from a copy.
  const cloneFlags =
    process.platform === 'darwin' ? ['-c'] : ['--reflink=always'];
  const tree = { source, target, wtPath, io: { spawnFn, fsLike } };
  for (const [method, flags] of [
    ['clone', cloneFlags],
    ['copy', []],
  ]) {
    if (placeTree(ctx, { ...tree, method, flags })) {
      return { cloned: true, method };
    }
    // Leftovers that could not be removed: a second `cp` would nest in them.
    if (fsLike.existsSync(target)) break;
  }
  return { cloned: false, reason: 'copy-command-failed' };
}

/**
 * Install command for a strategy, or `null` for `symlink` / no `package.json`.
 *
 * @param {{ existsSync: (p: string) => boolean }} [fsLike]
 * @returns {{ cmd: string, args: string[] } | null}
 */
export function selectInstallCommand(strategy, wtPath, fsLike = fs) {
  if (strategy === 'symlink') return null;
  if (!fsLike.existsSync(path.join(wtPath, 'package.json'))) return null;

  if (strategy === 'pnpm-store') {
    return { cmd: 'pnpm', args: ['install', '--frozen-lockfile'] };
  }
  const pm = detectPackageManager(wtPath, (p) => fsLike.existsSync(p)) ?? 'npm';
  if (pm === 'pnpm') {
    return { cmd: 'pnpm', args: ['install', '--frozen-lockfile'] };
  }
  if (pm === 'yarn') {
    return { cmd: 'yarn', args: ['install', '--frozen-lockfile'] };
  }
  return { cmd: 'npm', args: ['ci'] };
}

/** Markers a PM writes only once an install completes. */
const INSTALL_MARKERS = [
  '.package-lock.json', // npm ci / npm install
  '.modules.yaml', // pnpm
  '.yarn-state.yml', // yarn berry (node-modules linker)
  '.yarn-integrity', // yarn classic
];

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/**
 * SHA-256 of the first lockfile in `dir`, or `null`. The freshness key is a
 * content hash, never mtime, which clones and checkouts do not preserve.
 *
 * @param {{ existsSync: Function, readFileSync: Function }} [fsLike]
 */
function lockfileHash(dir, fsLike = fs) {
  const lockfile = LOCKFILES.map((l) => path.join(dir, l)).find((p) =>
    fsLike.existsSync(p),
  );
  if (!lockfile) return null;
  try {
    const bytes = fsLike.readFileSync(lockfile);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return null;
  }
}

/**
 * The install is skippable iff a completed-install marker exists and the
 * worktree lockfile hash matches the donor's (vacuous with no donor).
 *
 * @param {{ existsSync: Function, readFileSync: Function }} [opts.fsLike]
 * @returns {{ skippable: boolean, reason: string }}
 */
export function isInstallSkippable({ wtPath, donorPath, fsLike = fs }) {
  const nmPath = path.join(wtPath, 'node_modules');
  if (!fsLike.existsSync(nmPath)) {
    return { skippable: false, reason: 'node-modules-missing' };
  }
  const marker = INSTALL_MARKERS.map((m) => path.join(nmPath, m)).find((p) =>
    fsLike.existsSync(p),
  );
  if (!marker) {
    return { skippable: false, reason: 'install-incomplete' };
  }
  const wtHash = lockfileHash(wtPath, fsLike);
  if (wtHash === null) {
    return { skippable: true, reason: 'marker-present-no-lockfile' };
  }
  if (donorPath) {
    const donorHash = lockfileHash(donorPath, fsLike);
    if (donorHash !== null && donorHash !== wtHash) {
      return { skippable: false, reason: 'lockfile-mismatch' };
    }
  }
  return { skippable: true, reason: 'lockfile-match' };
}

/**
 * Whether a reused worktree has a completed install. Reports `failed` rather
 * than a blind `skipped` so a prior failed install is retried.
 *
 * @param {{ existsSync: Function, readFileSync: Function }} [fsLike]
 * @returns {{ status: 'skipped' | 'failed', reason: string }}
 */
export function probeReusedInstall(strategy, wtPath, fsLike = fs) {
  if (strategy === 'symlink') {
    return { status: 'skipped', reason: 'worktree-reused' };
  }
  if (!fsLike.existsSync(path.join(wtPath, 'package.json'))) {
    return { status: 'skipped', reason: 'no-package-json' };
  }
  const probe = isInstallSkippable({ wtPath, fsLike });
  if (probe.skippable) {
    return { status: 'skipped', reason: 'worktree-reused' };
  }
  return {
    status: 'failed',
    reason:
      probe.reason === 'node-modules-missing'
        ? 'reuse-node-modules-missing'
        : 'reuse-install-incomplete',
  };
}

/** Retry policy per command; this is the only install retry. */
export function installRetryPolicy(cmd) {
  const isPnpm = cmd === 'pnpm';
  return {
    maxAttempts: isPnpm ? 3 : 2,
    timeoutMs: isPnpm ? 300_000 : 120_000,
    backoffMs: [0, 2_000, 5_000],
  };
}

function describeAttemptFailure(result, timeoutMs) {
  if (result.signal === 'SIGTERM') return `timeout after ${timeoutMs / 1000}s`;
  return `exit ${result.status}`;
}

const PNPM_STORE_PRIME_SENTINEL = path.join('temp', '.pnpm-store-primed');

/**
 * Prime the shared pnpm store once per machine (sentinel under `temp/`): on a
 * cold store, concurrent worktree installs can exhaust their retries racing
 * each other.
 *
 * @returns {{ primed: 'primed' | 'cached' | 'failed' | 'skipped', reason?: string }}
 */
function primePnpmStore({
  strategy,
  repoRoot,
  logger,
  spawnFn,
  fsLike = fs,
  shell = process.platform === 'win32',
}) {
  if (strategy !== 'pnpm-store') {
    return { primed: 'skipped', reason: 'strategy-not-pnpm-store' };
  }
  const sentinelPath = path.join(repoRoot, PNPM_STORE_PRIME_SENTINEL);
  if (fsLike.existsSync(sentinelPath)) {
    logger.info(`worktree.install prime skipped (sentinel ${sentinelPath})`);
    return { primed: 'cached', reason: 'sentinel-present' };
  }
  logger.info(
    `worktree.install priming pnpm content-addressable store at ${repoRoot} (sentinel missing)`,
  );
  const result = runChild(spawnFn, 'pnpm', ['install', '--frozen-lockfile'], {
    cwd: repoRoot,
    stdio: 'pipe',
    encoding: 'utf-8',
    shell,
    timeout: 600_000,
  });
  if (result.status !== 0) {
    logger.warn(
      `worktree.install prime FAILED (${describeAttemptFailure(result, 600_000)}) stderr=${(result.stderr ?? '').slice(0, 500)}`,
    );
    return { primed: 'failed', reason: 'prime-command-nonzero' };
  }
  try {
    fsLike.mkdirSync(path.dirname(sentinelPath), { recursive: true });
    fsLike.writeFileSync(sentinelPath, '');
  } catch (err) {
    logger.warn(
      `worktree.install prime succeeded but sentinel write failed: ${err.message}`,
    );
    return { primed: 'failed', reason: 'sentinel-write-failed' };
  }
  logger.info(
    `worktree.install prime succeeded (sentinel written ${sentinelPath})`,
  );
  return { primed: 'primed' };
}

/**
 * @returns {{ ok: boolean, attempts: number, lastResult: object }}
 */
export function runInstallWithRetry({
  cmd,
  args,
  cwd,
  shell,
  policy,
  spawnFn,
  sleepFn,
  logger,
  strategy,
}) {
  let lastResult;
  let attempt = 0;
  for (attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    if (attempt > 1) {
      const delay = policy.backoffMs[attempt - 1] ?? 5_000;
      logger.info(
        `worktree.install retry ${attempt}/${policy.maxAttempts} after ${delay}ms...`,
      );
      sleepFn(delay);
    }
    logger.info(
      `worktree.install strategy=${strategy} cmd=${cmd} attempt=${attempt}/${policy.maxAttempts} path=${cwd}`,
    );
    lastResult = runChild(spawnFn, cmd, args, {
      cwd,
      stdio: 'pipe',
      encoding: 'utf-8',
      shell,
      timeout: policy.timeoutMs,
    });
    if (lastResult.status === 0) {
      return { ok: true, attempts: attempt, lastResult };
    }
    const reason = describeAttemptFailure(lastResult, policy.timeoutMs);
    logger.warn(
      `worktree.install attempt ${attempt} failed (${reason}) stderr=${(lastResult.stderr ?? '').slice(0, 500)}`,
    );
  }
  return { ok: false, attempts: attempt - 1, lastResult };
}

/**
 * Failure verdict for an install run (non-zero exit, or exit 0 without
 * `node_modules`), or `null` on success.
 *
 * @param {{ config: object, platform: NodeJS.Platform, logger: object }} ctx
 * @returns {{ status: 'installed' | 'failed' | 'skipped', reason?: string }}
 */
function verifyInstallOutcome(ctx, wtPath, selection, run, policy) {
  if (!run.ok) {
    const errFn = ctx.logger.error ?? ctx.logger.warn;
    errFn.call(
      ctx.logger,
      `worktree.install FAILED after ${policy.maxAttempts} attempt(s) of ` +
        `${selection.cmd} ${selection.args.join(' ')} in ${wtPath}. ` +
        `Recovery: cd "${wtPath}" ; npm ci  ` +
        '(falls back to the npm install path; resolve any underlying registry/network issue first).',
    );
    return { status: 'failed', reason: 'install-command-nonzero' };
  }
  const nmPath = path.join(wtPath, 'node_modules');
  if (!fs.existsSync(nmPath)) {
    ctx.logger.warn(
      `worktree.install cmd=${selection.cmd} exited 0 but node_modules missing at ${nmPath}`,
    );
    return { status: 'failed', reason: 'node-modules-missing' };
  }
  ctx.logger.info(
    `worktree.install succeeded cmd=${selection.cmd} path=${wtPath}`,
  );
  return null;
}

export function installDependencies(ctx, wtPath) {
  const strategy = ctx.config.nodeModulesStrategy ?? 'per-worktree';
  if (strategy === 'symlink') {
    return { status: 'skipped', reason: 'symlink-strategy' };
  }
  const selection = selectInstallCommand(strategy, wtPath);
  if (selection === null) {
    return { status: 'skipped', reason: 'no-package-json' };
  }
  if (strategy === 'clone') {
    const donor = resolveCloneDonor(ctx);
    const probe = isInstallSkippable({ wtPath, donorPath: donor });
    if (probe.skippable) {
      ctx.logger.info(
        `worktree.install strategy=clone skip reason=${probe.reason} path=${wtPath}`,
      );
      return { status: 'skipped', reason: `clone-${probe.reason}` };
    }
    ctx.logger.info(
      `worktree.install strategy=clone install reason=${probe.reason} path=${wtPath}`,
    );
  }
  // A failed prime only warns; the install keeps its full retry budget.
  if (strategy === 'pnpm-store' && ctx.repoRoot) {
    primePnpmStore({
      strategy,
      repoRoot: ctx.repoRoot,
      logger: ctx.logger,
      shell: ctx.platform === 'win32',
    });
  }
  const policy = installRetryPolicy(selection.cmd);
  const run = runInstallWithRetry({
    cmd: selection.cmd,
    args: selection.args,
    cwd: wtPath,
    shell: ctx.platform === 'win32',
    policy,
    sleepFn: sleepSync,
    logger: ctx.logger,
    strategy,
  });
  const verdict = verifyInstallOutcome(ctx, wtPath, selection, run, policy);
  if (verdict) return verdict;
  // Store-backed, not self-contained: report `skipped` (dependency state N/A).
  if (strategy === 'pnpm-store') {
    return { status: 'skipped', reason: 'pnpm-store-strategy' };
  }
  return { status: 'installed' };
}
