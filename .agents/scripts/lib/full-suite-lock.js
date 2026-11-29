/**
 * full-suite-lock.js — admit suite spawns across one repository's worktrees
 * (they contend for cores and shared artifacts), over the `sweep-lock.js`
 * primitive. An undeclared spawn runs exclusively; a declared one is admitted
 * against a capacity budget by `suite-admission.js`.
 *
 * It queues, never overlaps: an expired wait behind a live holder spawns
 * nothing ({@link LOCK_WAIT_EXPIRED_EXIT_CODE}). A dead holder is taken over
 * and a lockfile I/O error proceeds unserialized. Waits are async (the
 * holder's heartbeat keeps working) and FIFO via `full-suite-queue.js`; the
 * lock covers only the spawn.
 */
import fs from 'node:fs';
import path from 'node:path';

import { getQuality } from './config/quality.js';
import { mainCheckoutRoot } from './config/temp-paths.js';
import { resolveConfig } from './config-resolver.js';
import { packageScriptArgv } from './detect-package-manager.js';
import { isFirstInLine, waitInLine } from './full-suite-queue.js';
import { acquireSweepLock } from './single-story-sweep/sweep-lock.js';
import {
  ADMISSION_REFUSED_EXIT_CODE,
  completedProgress,
  createAttempt,
  describeRefusal,
  FULL_SUITE_STALE_MS,
  inheritedReservation,
  reservationEnv,
  resolveAdmission,
  resolveSuiteCapacity,
  SUITE_RESERVATION_ENV,
} from './suite-admission.js';
import {
  admissionRecord,
  runSizeCommand,
  sizeWorkload,
} from './suite-sizing.js';
import { defaultSleep } from './util/sleep.js';

export { ADMISSION_REFUSED_EXIT_CODE, SUITE_RESERVATION_ENV };

/** Environment escape hatch: set to `0`/`false`/`off`/`no` to disable. */
export const FULL_SUITE_LOCK_ENV = 'MANDREL_FULL_SUITE_LOCK';

/** `EX_TEMPFAIL`. */
export const LOCK_WAIT_EXPIRED_EXIT_CODE = 75;

/** Under the main checkout's `.git`, so every worktree shares one file. */
const FULL_SUITE_LOCK_FILENAME = 'mandrel-full-suite.lock';

/** The wait floor, and the budget when no kill bound is known. */
const MIN_WAIT_MS = 300_000;

const DEFAULT_POLL_MS = 2_000;

/** A `backfill` waiter passes no earlier waiter that has waited this long. */
const BACKFILL_WINDOW_MS = 300_000;

/** More than one poll under 30 s, so jitter never stretches a gap past 30 s. */
const DEFAULT_REPORT_MS = 25_000;

const FALSEY = /^(0|false|off|no)$/i;

const LOCK_TAG = '[full-suite-lock]';

const LOCK_DEFAULTS = Object.freeze({
  enabled: true,
  log: () => {},
  ...resolveFullSuiteLockBudget(),
  pollMs: DEFAULT_POLL_MS,
  reportMs: DEFAULT_REPORT_MS,
  backfillWindowMs: BACKFILL_WINDOW_MS,
  runSizeFn: runSizeCommand,
  fsImpl: fs,
  env: process.env,
  nowFn: Date.now,
  sleepFn: (ms) => defaultSleep(ms),
  acquireOnceFn: (opts) => acquireSweepLock(opts),
  onWaitExpired: () => LOCK_WAIT_EXPIRED_EXIT_CODE,
  onAdmissionRefused: () => ADMISSION_REFUSED_EXIT_CODE,
  workload: Object.freeze({ kind: 'exclusive' }),
  capacity: resolveSuiteCapacity(),
  onLockOutcome: () => {},
  onLockProgress: () => {},
  rerunCommand: 'the same command',
});

/**
 * The one wait budget every lock taker uses: a holder's suite is killed at
 * its supervisor's `killBoundMs` (the coverage gate's `timeoutMs`). Staleness
 * is fixed, never derived from the waiter's budget — a waiter with a shorter
 * budget than the holder's timeout must not read a live holder stale.
 *
 * @param {number} [killBoundMs]
 * @returns {{ waitMs: number, staleMs: number }}
 */
export function resolveFullSuiteLockBudget(killBoundMs) {
  const waitMs = Math.max(MIN_WAIT_MS, Number(killBoundMs) || 0);
  return { waitMs, staleMs: FULL_SUITE_STALE_MS };
}

/**
 * Both hatches (env, then config) can only turn the lock off.
 *
 * @param {{ config?: object, env?: Record<string, string|undefined> }} [opts]
 * @returns {boolean}
 */
export function isFullSuiteLockEnabled({ config, env = process.env } = {}) {
  const raw = env?.[FULL_SUITE_LOCK_ENV];
  if (typeof raw === 'string' && FALSEY.test(raw.trim())) return false;
  return config?.delivery?.execution?.fullSuiteLock !== false;
}

/**
 * `null` (no lock) when the root is unresolvable — a cwd-local path would
 * never collide with its sibling.
 *
 * @param {{ cwd: string, mainCheckoutRootFn?: typeof mainCheckoutRoot }} opts
 * @returns {string|null}
 */
export function resolveFullSuiteLockPath({
  cwd,
  mainCheckoutRootFn = mainCheckoutRoot,
}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null;
  const root = mainCheckoutRootFn(cwd);
  if (typeof root !== 'string' || root.length === 0) return null;
  return path.join(root, '.git', FULL_SUITE_LOCK_FILENAME);
}

/**
 * Uncontended fast path, skipped when waiters are queued (no overtaking).
 *
 * @returns {{ attempt: object|null, lock: object|null, lockPath: string|null,
 *   blocking?: object }} null `lock` with a `lockPath` means wait; a null
 *   `lockPath` means no lock.
 */
function beginLock(opts) {
  const lockPath = lockHome(opts);
  if (lockPath === null) return NO_LOCK;
  const attempt = createAttempt({ ...opts, lockPath });
  return { attempt, lockPath, ...firstTry(opts, attempt, lockPath) };
}

const NO_LOCK = Object.freeze({ attempt: null, lock: null, lockPath: null });

const QUEUED = Object.freeze({ reason: 'queue' });

function firstTry({ staleMs, fsImpl }, attempt, lockPath) {
  if (!isFirstInLine({ lockPath, ticket: null, staleMs, fsImpl })) {
    return { lock: null, blocking: QUEUED };
  }
  return afterFirst(attempt.tryOnce());
}

/** A hard I/O error will not resolve by waiting — proceed unserialized. */
function afterFirst(first) {
  if (first.acquired) return { lock: first };
  if (first.reason === 'error') return { lock: null, lockPath: null };
  return { lock: null, blocking: first.blocking };
}

/**
 * @param {{ enabled: boolean, cwd: string, lockPath?: string }} where
 * @returns {string|null}
 */
function lockHome({ enabled, cwd, lockPath }) {
  if (!enabled) return null;
  return lockPath ?? resolveFullSuiteLockPath({ cwd });
}

/**
 * Consulted only after a real wait: the suite we waited behind may already
 * have established what we were about to spawn for.
 *
 * @template T
 * @param {(() => T|undefined)|undefined} probe
 * @param {boolean} applies
 * @returns {{ satisfied: boolean, value?: T }}
 */
function consult(probe, applies) {
  if (!(applies && typeof probe === 'function')) return { satisfied: false };
  const value = probe();
  return value === undefined
    ? { satisfied: false }
    : { satisfied: true, value };
}

/**
 * Never throws on the lock's account and spawns at most once — a lock defect
 * can slow a suite, never duplicate it.
 *
 * @template T
 * @param {{
 *   cwd: string,
 *   enabled?: boolean,
 *   env?: Record<string, string|undefined>,
 *   log?: (m: string) => void,
 *   waitMs?: number,
 *   pollMs?: number,
 *   staleMs?: number,
 *   reportMs?: number,
 *   fsImpl?: object,
 *   nowFn?: () => number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   acquireOnceFn?: typeof acquireSweepLock,
 *   lockPath?: string,
 *   skipIfSatisfied?: () => T|undefined,
 *   onWaitExpired?: (holder: import('./full-suite-queue.js').LockHolder) => T,
 *   onLockOutcome?: (outcome: object) => void,
 *   onLockProgress?: (progress: import('./full-suite-queue.js').LockProgress) => void,
 *   rerunCommand?: string,
 *   spawnEnv?: Record<string, string|undefined>,
 *   backfillWindowMs?: number,
 * }} opts A non-`undefined` `skipIfSatisfied` return stands in for the spawn.
 *   `spawnEnv` (the child's own env) joins `env` for a sizing command.
 *   `env` naming a live holder in this lock home spawns at once, inside it.
 * @param {(lock: { lockWaitMs: number, env: Record<string, string> }) => Promise<T>} spawn
 *   `env` carries {@link SUITE_RESERVATION_ENV} for the child; merge it in.
 * @returns {Promise<T>}
 */
export async function withFullSuiteLockAsync(options, spawn) {
  const opts = withDefaults(options);
  if (isRefused(opts)) return refuse(opts);
  return admitAndSpawn(opts, spawn);
}

function admitAndSpawn(opts, spawn) {
  const inherited = inheritedMarker(opts);
  return inherited === null
    ? lockAndSpawn(opts, spawn)
    : spawnInside(opts, inherited, spawn);
}

/** Unsized spawns stay synchronous up to the spawn, as before sizing existed. */
function lockAndSpawn(opts, spawn) {
  return needsSizing(opts)
    ? sizedOpts(opts).then((sized) => reserveAndSpawn(sized, spawn))
    : reserveAndSpawn(opts, spawn);
}

async function reserveAndSpawn(opts, spawn) {
  const begun = beginLock(opts);
  try {
    const wait = await awaitTurn(opts, begun);
    reportOutcome(opts, wait);
    return await spawnOrStandIn(opts, wait, spawn, begun.attempt);
  } finally {
    begun.attempt?.release();
  }
}

/** Sizing runs only on the path about to reserve, never without a lock home. */
function needsSizing(opts) {
  return Boolean(opts.workload?.tiers) && lockHome(opts) !== null;
}

async function sizedOpts(opts) {
  const workload = await sizeWorkload(opts.workload, {
    cwd: opts.cwd,
    env: { ...opts.env, ...opts.spawnEnv },
    log: opts.log,
    runSizeFn: opts.runSizeFn,
  });
  return { ...opts, workload };
}

function inheritedMarker(opts) {
  return inheritedReservation({ ...opts, lockHomeFn: () => lockHome(opts) });
}

function spawnInside(opts, marker, spawn) {
  opts.log(
    `${LOCK_TAG} ↪ already admitted under ${path.basename(marker)} — spawning inside it.`,
  );
  return spawn({ lockWaitMs: 0, env: reservationEnv(marker) });
}

function isRefused({ enabled, workload }) {
  return enabled && workload?.kind === 'refused';
}

function refuse(opts) {
  opts.log(describeRefusal(opts.workload));
  return opts.onAdmissionRefused(opts.workload);
}

function awaitTurn(opts, { attempt, lock, lockPath, blocking }) {
  if (lock !== null || lockPath === null) {
    return { held: lock, expired: false, waited: false, waitedMs: 0 };
  }
  return waitInLine({ ...opts, lockPath, attempt, blocking });
}

/** An I/O-error wait is no outcome; a throwing callback never costs the spawn. */
function reportOutcome({ onLockOutcome, workload }, wait) {
  if (!isFinishedWait(wait)) return;
  const admission = admissionRecord(workload, wait.backfilled);
  try {
    onLockOutcome({
      ...lockOutcome(wait),
      ...(admission ? { admission } : {}),
    });
  } catch {
    // best-effort: a throwing outcome observer never costs the spawn.
  }
}

function isFinishedWait(wait) {
  return wait.waited && (wait.expired || Boolean(wait.held?.acquired));
}

function lockOutcome({ waitedMs, expired, holder }) {
  const outcome = { waitedSeconds: Math.round(waitedMs / 1000), expired };
  return expired && holder ? { ...outcome, holder } : outcome;
}

function withDefaults(options) {
  const opts = { ...LOCK_DEFAULTS };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) opts[key] = value;
  }
  return opts;
}

async function spawnOrStandIn(opts, wait, spawn, attempt) {
  const probe = consult(opts.skipIfSatisfied, wait.waited);
  if (probe.satisfied) {
    opts.log(
      `${LOCK_TAG} ⏭ the run we waited for already covered this tree — skipping the spawn.`,
    );
    return probe.value;
  }
  return wait.expired
    ? opts.onWaitExpired(wait.holder)
    : await timedSpawn(opts, wait, spawn, attempt);
}

/** Wait and execution reach progress as separate figures. */
async function timedSpawn(opts, wait, spawn, attempt) {
  const startedAt = opts.nowFn();
  const result = await spawn({
    lockWaitMs: wait.waitedMs ?? 0,
    env: reservationEnv(attempt?.heldPath?.()),
  });
  if (wait.waited) reportCompleted(opts, wait, opts.nowFn() - startedAt);
  return result;
}

function reportCompleted(opts, wait, ranMs) {
  try {
    opts.onLockProgress(completedProgress(wait.waitedMs, opts.waitMs, ranMs));
  } catch {
    // best-effort: a throwing progress observer never costs the result.
  }
}

/**
 * The one admission policy every caller resolves: enablement, budget,
 * capacity, and the workload `argv` classifies to.
 *
 * @param {object} [config]
 * @param {Record<string, string|undefined>} [env]
 * @param {string[]} [argv]
 */
export function fullSuiteLockPolicy(config, env = process.env, argv) {
  return {
    ...resolveFullSuiteLockBudget(getQuality(config).coverage?.timeoutMs),
    enabled: isFullSuiteLockEnabled({ config, env }),
    onWaitExpired: () => LOCK_WAIT_EXPIRED_EXIT_CODE,
    ...resolveAdmission(config, argv),
  };
}

/**
 * The argv a capture spawns — its workload identity: `<pm> run <script>`,
 * where `script` is the pass's own (an own CRAP source) or the coverage
 * gate's `captureScript`.
 *
 * @param {object} [config]
 * @param {{ cwd?: string, script?: string }} [captureOpts]
 * @returns {string[]}
 */
function coverageCaptureArgv(config, { cwd, script } = {}) {
  return packageScriptArgv(
    cwd ?? process.cwd(),
    script ?? getQuality(config).coverage.captureScript,
  );
}

/**
 * Serialize a capture runner's spawn. Wrapped at the one call site below
 * every skip/freshness decision, so a credited capture never waits. The
 * admission policy is resolved per spawn, from that spawn's argv.
 *
 * @param {Function} runCaptureFn
 * @param {object} [config]
 * @param {Record<string, string|undefined>} [env]
 * @param {object} [lockOptions]
 * @returns {(opts?: object) => Promise<number>}
 */
export function lockedCapture(
  runCaptureFn,
  config,
  env = process.env,
  lockOptions = {},
) {
  return (captureOpts = {}) =>
    withFullSuiteLockAsync(
      {
        ...fullSuiteLockPolicy(
          config,
          env,
          coverageCaptureArgv(config, captureOpts),
        ),
        env,
        ...lockOptions,
        cwd: captureOpts.cwd,
        log: captureOpts.log,
        spawnEnv: captureOpts.env,
        skipIfSatisfied: freshnessProbe(captureOpts),
      },
      captureInLock(runCaptureFn, captureOpts),
    );
}

/** The lock's marker joins the capture's own `env`, never replacing it. */
function captureInLock(runCaptureFn, captureOpts) {
  return ({ lockWaitMs, env }) =>
    runCaptureFn({
      ...captureOpts,
      env: { ...captureOpts.env, ...env },
      lockWaitMs,
    });
}

/**
 * The consumer entry point: admit `argv` exactly as an in-framework caller
 * would, or — when `env` already names a live holder — run inside it.
 * Resolves to `spawn`'s result, 75 on an expired wait, or 78 on a refusal.
 *
 * @template T
 * @param {{ argv: string[], cwd: string,
 *   env?: Record<string, string|undefined>, log?: (m: string) => void,
 *   config?: object, lockOptions?: object }} opts `lockOptions`: test seams.
 * @param {(lock: { lockWaitMs: number, env: Record<string, string> }) => Promise<T>} spawn
 * @returns {Promise<T|number>}
 */
export function withSuiteAdmission(
  { argv, cwd, env = process.env, log, config, lockOptions },
  spawn,
) {
  const resolved = config ?? resolveConfig({ cwd });
  return withFullSuiteLockAsync(
    {
      ...fullSuiteLockPolicy(resolved, env, argv),
      ...lockOptions,
      cwd,
      env,
      log,
    },
    spawn,
  );
}

/**
 * A fresh recheck means exit 0 without spawning.
 *
 * @param {{ recheckFresh?: () => boolean }} captureOpts
 * @returns {(() => number|undefined)|undefined}
 */
function freshnessProbe({ recheckFresh }) {
  return typeof recheckFresh === 'function'
    ? () => (recheckFresh() ? 0 : undefined)
    : undefined;
}
