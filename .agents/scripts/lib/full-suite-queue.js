/**
 * full-suite-queue.js — FIFO for full-suite lock waiters (the lockfile alone
 * is first-come-first-polled). A ticket counts only while well-formed, its
 * pid alive and its mtime fresh; any I/O failure means "first in line", so
 * no waiter can wait forever. A ticket's body names its waiter's workload, so
 * a `backfill` waiter may pass earlier ones it provably fits beside.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { Logger } from './Logger.js';
import {
  isHolderAlive,
  readLockHolderPid,
} from './single-story-sweep/sweep-lock.js';
import {
  admissionWaitLine,
  blockingLabel,
  publicBlocking,
} from './suite-admission.js';
import { admittedLine } from './suite-sizing.js';

const LOCK_TAG = '[full-suite-lock]';

/** Fixed-width, so lexical order is arrival order. */
const TICKET_RE = /^\d{15}-\d{6}-(\d+)-[0-9a-f]+$/;

let sequence = 0;

/**
 * @typedef {{ dir: string, name: string, file: string }} Ticket
 */

/** The ticket body: a declared waiter's weight and resources, else exclusive. */
function ticketBody(workload) {
  return JSON.stringify(
    workload?.kind === 'declared'
      ? {
          kind: 'declared',
          weight: workload.weight,
          resources: workload.resources,
        }
      : { kind: 'exclusive' },
  );
}

/**
 * An empty, unreadable or malformed ticket reads as exclusive, after one
 * debug line: silent degradation in lock code would hide corruption.
 */
function readTicketWorkload(file, fsImpl) {
  try {
    const body = JSON.parse(String(fsImpl.readFileSync(file, 'utf8')));
    if (
      body?.kind === 'declared' &&
      Number.isInteger(body.weight) &&
      Array.isArray(body.resources)
    ) {
      return body;
    }
  } catch (err) {
    Logger.debug(
      `${LOCK_TAG} unreadable queue ticket ${file}, read as exclusive: ${err?.message ?? err}`,
    );
  }
  return { kind: 'exclusive' };
}

/**
 * `null` when unwritable: unordered, not blocked.
 *
 * @param {{ lockPath: string, nowFn?: () => number, fsImpl?: object,
 *   processImpl?: object, workload?: object }} opts
 * @returns {Ticket|null}
 */
function enqueueWaiter({
  lockPath,
  nowFn = Date.now,
  fsImpl = fs,
  processImpl = process,
  workload,
}) {
  const dir = `${lockPath}.queue`;
  const arrival = String(Math.max(0, Math.floor(nowFn()))).padStart(15, '0');
  sequence = (sequence + 1) % 1_000_000;
  const seq = String(sequence).padStart(6, '0');
  const name = `${arrival}-${seq}-${processImpl.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const file = path.join(dir, name);
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(file, ticketBody(workload));
  } catch {
    return null;
  }
  // No exit hook needed: a dead pid never holds a place in line.
  return { dir, name, file };
}

/**
 * @param {Ticket|null} ticket
 * @param {{ nowFn?: () => number, fsImpl?: object }} [opts]
 */
function refreshTicket(ticket, { nowFn = Date.now, fsImpl = fs } = {}) {
  if (!ticket) return;
  try {
    const stamp = new Date(nowFn());
    fsImpl.utimesSync(ticket.file, stamp, stamp);
  } catch {
    // A vanished ticket just stops ordering this waiter.
  }
}

/**
 * @param {Ticket|null} ticket
 * @param {{ fsImpl?: object }} [opts]
 */
function dequeueWaiter(ticket, { fsImpl = fs } = {}) {
  if (!ticket) return;
  try {
    fsImpl.unlinkSync(ticket.file);
  } catch {
    // Already gone.
  }
}

/**
 * @param {{ dir: string, name: string, staleMs: number, nowFn: () => number, fsImpl: object, killFn?: Function }} args
 * @returns {boolean}
 */
function isLiveEntry({ dir, name, staleMs, nowFn, fsImpl, killFn }) {
  const match = TICKET_RE.exec(name);
  if (!match) return false;
  if (isHolderAlive(Number(match[1]), killFn) === false) return false;
  try {
    return nowFn() - fsImpl.statSync(path.join(dir, name)).mtimeMs <= staleMs;
  } catch {
    return false;
  }
}

/** Live ticket names ahead of `ticket`, oldest first; `null` when unreadable. */
function liveAhead({
  lockPath,
  ticket,
  staleMs,
  nowFn = Date.now,
  fsImpl = fs,
  killFn,
}) {
  const dir = `${lockPath}.queue`;
  let names;
  try {
    names = fsImpl.readdirSync(dir).map(String).sort();
  } catch {
    return null;
  }
  const own = ticket ? names.indexOf(ticket.name) : -1;
  return names
    .slice(0, own === -1 ? names.length : own)
    .filter((name) =>
      isLiveEntry({ dir, name, staleMs, nowFn, fsImpl, killFn }),
    );
}

/** Live waiters ahead of `ticket`; `null` when the queue is unreadable. */
function countAhead(opts) {
  return liveAhead(opts)?.length ?? null;
}

const QUEUE_BLOCK = Object.freeze({ reason: 'queue' });

/**
 * Run under the admission mutex: `null` (with `passed` set) only when every
 * earlier live waiter is declared, fits beside this run and shares no
 * resource with it, and the oldest has waited less than the window.
 */
function backfillGate(opts, ticket, state) {
  const { lockPath, workload, capacity, backfillWindowMs, nowFn, fsImpl } =
    opts;
  const ahead = liveAhead({ ...opts, ticket });
  if (!ahead?.length) return QUEUE_BLOCK;
  if (nowFn() - Number(ahead[0].slice(0, 15)) >= backfillWindowMs) {
    return QUEUE_BLOCK;
  }
  const fitsBeside = ahead.every((name) => {
    const e = readTicketWorkload(path.join(`${lockPath}.queue`, name), fsImpl);
    return (
      e.kind === 'declared' &&
      e.weight + workload.weight <= capacity &&
      !e.resources.some((r) => workload.resources.includes(r))
    );
  });
  if (!fitsBeside) return QUEUE_BLOCK;
  state.passed = ahead.length;
  return null;
}

function tryBackfill(opts, ticket, state) {
  if (!opts.workload?.backfill)
    return { acquired: false, blocking: QUEUE_BLOCK };
  return opts.attempt.tryOnce(() => backfillGate(opts, ticket, state));
}

/**
 * With no ticket, true only when nobody is queued.
 *
 * @param {{
 *   lockPath: string,
 *   ticket: Ticket|null,
 *   staleMs: number,
 *   nowFn?: () => number,
 *   fsImpl?: object,
 *   killFn?: Function,
 * }} opts
 * @returns {boolean}
 */
export function isFirstInLine(opts) {
  return (countAhead(opts) ?? 0) === 0;
}

/**
 * @typedef {{ ownerId: string|null, pid: number|null, ageSeconds: number|null }} LockHolder
 */

/**
 * Lockfile lines: owner id, creation stamp, pid. Unreadable parts are null.
 *
 * @param {string} lockPath
 * @param {{ fsImpl?: object, nowFn?: () => number }} [opts]
 * @returns {LockHolder}
 */
export function readLockHolder(
  lockPath,
  { fsImpl = fs, nowFn = Date.now } = {},
) {
  let lines = [];
  try {
    lines = String(fsImpl.readFileSync(lockPath, 'utf8')).split('\n');
  } catch {
    // No lockfile.
  }
  const created = Date.parse(lines[1] ?? '');
  return {
    ownerId: lines[0] ? lines[0] : null,
    pid: readLockHolderPid(lockPath, fsImpl),
    ageSeconds: Number.isFinite(created)
      ? Math.max(0, Math.round((nowFn() - created) / 1000))
      : null,
  };
}

/** @param {LockHolder} holder */
function describeHolder({ ownerId, pid, ageSeconds }) {
  return `holder ${ownerId ?? 'unknown'}, pid ${pid ?? 'unknown'}, lock age ${ageSeconds ?? 'unknown'}s`;
}

function holderLabel(lockPath, fsImpl) {
  return `holding pid ${readLockHolderPid(lockPath, fsImpl) ?? 'unknown'}`;
}

/**
 * @typedef {{
 *   phase: 'waiting'|'still-waiting'|'admitted'|'completed'|'expired',
 *   waitedSeconds: number, waitBudgetSeconds: number,
 *   holder?: LockHolder, queueAhead?: number, blocking?: object,
 *   waitMs?: number, executionMs?: number,
 * }} LockProgress
 */

/**
 * @param {{
 *   lockPath: string, waitMs: number, pollMs: number, staleMs: number,
 *   reportMs: number, fsImpl: object, nowFn: () => number,
 *   sleepFn: (ms: number) => Promise<void>,
 *   attempt: { tryOnce: () => object }, workload?: object,
 *   log: (m: string) => void, rerunCommand: string,
 *   onLockProgress?: (progress: LockProgress) => void,
 * }} opts A throwing `onLockProgress` is swallowed.
 * @returns {Promise<{ held: object|null, expired: boolean, waited: true, waitedMs: number, holder?: LockHolder }>}
 */
export async function waitInLine(opts) {
  const { lockPath, fsImpl, nowFn } = opts;
  const clock = waitClock(opts);
  clock.blocking = opts.blocking ?? null;
  announceWait(opts);
  reportProgress(opts, clock, 'waiting', null);
  const ticket = enqueueWaiter({
    lockPath,
    nowFn,
    fsImpl,
    workload: opts.workload,
  });
  try {
    const outcome = await pollForTurn(opts, ticket, clock);
    if (outcome)
      return { ...outcome, waited: true, waitedMs: clock.waitedMs() };
  } finally {
    dequeueWaiter(ticket, { fsImpl });
  }
  return giveUp(opts, clock);
}

function waitClock({ waitMs, reportMs, nowFn }) {
  const startedAt = nowFn();
  return {
    deadline: startedAt + Math.max(0, waitMs),
    nextReport: startedAt + reportMs,
    waitedMs: () => Math.max(0, nowFn() - startedAt),
    waited: () => Math.round((nowFn() - startedAt) / 1000),
  };
}

function reportProgress(opts, clock, phase, ticket, knownHolder) {
  try {
    opts.onLockProgress?.({
      phase,
      waitedSeconds: clock.waited(),
      waitBudgetSeconds: Math.round(Math.max(0, opts.waitMs) / 1000),
      ...(phase === 'admitted'
        ? {}
        : waitContext(opts, ticket, knownHolder, clock.blocking)),
    });
  } catch {
    // best-effort: a throwing progress observer never costs the wait.
  }
}

/** Holder, queue position and what blocks admission, each when known. */
function waitContext(opts, ticket, known, blocking) {
  const { lockPath, staleMs, fsImpl, nowFn } = opts;
  const holder = known ?? waitHolder(opts, blocking);
  const queueAhead = countAhead({ lockPath, ticket, staleMs, nowFn, fsImpl });
  return {
    ...(holder.ownerId === null && holder.pid === null ? {} : { holder }),
    ...(queueAhead === null ? {} : { queueAhead }),
    ...publicBlocking(blocking, queueAhead),
  };
}

function waitHolder({ lockPath, fsImpl, nowFn }, blocking) {
  return blocking?.holder ?? readLockHolder(lockPath, { fsImpl, nowFn });
}

function announceWait(opts) {
  const line = admissionWaitLine(opts.workload, opts.blocking, opts.waitMs);
  opts.log(line ?? exclusiveWaitLine(opts));
}

function exclusiveWaitLine({ lockPath, waitMs, fsImpl }) {
  return `${LOCK_TAG} ⏳ another full suite is already running on this host (${holderLabel(lockPath, fsImpl)}) — waiting up to ${Math.round(waitMs / 1000)}s for it to finish before spawning.`;
}

function giveUp(opts, clock) {
  const { lockPath, fsImpl, nowFn, log, rerunCommand } = opts;
  const holder = readLockHolder(lockPath, { fsImpl, nowFn });
  log(
    `${LOCK_TAG} ⌛ gave up waiting for the full-suite lock (waited ${clock.waited()}s, ${describeHolder(holder)}) — not spawning, so two full suites never overlap. Re-run once it finishes: ${rerunCommand}`,
  );
  reportProgress(opts, clock, 'expired', null, holder);
  return {
    held: null,
    expired: true,
    waited: true,
    waitedMs: clock.waitedMs(),
    holder,
  };
}

/** `null` means the deadline passed. */
async function pollForTurn(opts, ticket, clock) {
  const { lockPath, staleMs, fsImpl, nowFn, log } = opts;
  while (nowFn() < clock.deadline) {
    await opts.sleepFn(Math.max(0, opts.pollMs));
    refreshTicket(ticket, { nowFn, fsImpl });
    const state = { passed: 0 };
    const attempt = isFirstInLine({ lockPath, ticket, staleMs, nowFn, fsImpl })
      ? opts.attempt.tryOnce()
      : tryBackfill(opts, ticket, state);
    clock.blocking = attempt.blocking ?? null;
    if (attempt.acquired) {
      log(acquiredLine(opts.workload, clock.waited(), state.passed));
      reportProgress(opts, clock, 'admitted', ticket);
      return { held: attempt, expired: false, backfilled: state.passed > 0 };
    }
    // A hard I/O error will not resolve by waiting; it is not an expiry.
    if (attempt.reason === 'error') return { held: null, expired: false };
    reportStillWaiting(opts, clock, ticket);
  }
  return null;
}

function acquiredLine(workload, waited, passed) {
  return (
    admittedLine(workload, waited, passed) ??
    `${LOCK_TAG} ✅ acquired the full-suite lock (waited ${waited}s).`
  );
}

function reportStillWaiting(opts, clock, ticket) {
  const { lockPath, fsImpl, nowFn, log, reportMs } = opts;
  if (nowFn() < clock.nextReport) return;
  const reason = blockingLabel(clock.blocking) ?? holderLabel(lockPath, fsImpl);
  log(
    `${LOCK_TAG} ⏳ still waiting for the full-suite lock (${reason}, waited ${clock.waited()}s).`,
  );
  reportProgress(opts, clock, 'still-waiting', ticket);
  clock.nextReport += reportMs;
}
