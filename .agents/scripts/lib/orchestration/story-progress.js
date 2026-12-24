/**
 * The live story-progress record: which handoff step or close
 * phase a Story is in right now, so live tooling can see the post-validation
 * close phases that otherwise leave nothing on disk until the terminal
 * envelope. Shape: `.agents/schemas/story-progress.schema.json`.
 *
 * `deliver-recover.js` reads it to tell a running handoff or close from a dead
 * one ({@link readRun}); nothing else in Mandrel decides on it. Every write is
 * best effort (an fs error is swallowed and logged at debug) and atomic (a
 * pid-scoped tmp sibling renamed over the target), so a poller never parses
 * half a file and an unwritable temp folder changes no delivery outcome.
 */

import fs from 'node:fs';
import os from 'node:os';

import { storyProgressPath } from '../config/temp-paths.js';
import { readJsonOrNull } from '../json-utils.js';
import { Logger } from '../Logger.js';
import { isHolderAlive } from '../single-story-sweep/sweep-lock.js';
import { writeFileAtomic } from '../util/atomic-write.js';

const STORY_PROGRESS_KIND = 'story-progress';

/**
 * A handoff step's reported name from its function name: `stepBaseMerge` →
 * `base-merge`. The handoff suite pins that these equal the names each step
 * reports in its envelope.
 */
export function handoffStepName(step) {
  return step.name
    .replace(/^step/, '')
    .replace(/[A-Z]/g, (c, i) => `${i > 0 ? '-' : ''}${c.toLowerCase()}`);
}

/**
 * Write `record` to `file` atomically. Never throws.
 *
 * @param {{ fsImpl?: typeof fs, debug?: (msg: string) => void }} [deps]
 * @returns {boolean} whether the record landed
 */
function writeStoryProgress(file, record, deps = {}) {
  const fsImpl = deps.fsImpl ?? fs;
  const debug = deps.debug ?? ((msg) => Logger.debug(msg));
  try {
    writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { fsImpl });
    return true;
  } catch (err) {
    debug(`[story-progress] write skipped for ${file}: ${err?.message ?? err}`);
    return false;
  }
}

/**
 * The configured progress path, or `null` when it cannot be resolved.
 *
 * @param {((msg: string) => void)|undefined} debug
 */
function resolveProgressPath(storyId, config, debug) {
  try {
    return storyProgressPath(storyId, config);
  } catch (err) {
    (debug ?? ((msg) => Logger.debug(msg)))(
      `[story-progress] no progress path: ${err?.message ?? err}`,
    );
    return null;
  }
}

/**
 * A per-run recorder: `stageStartedAt` is fixed at creation, `phaseStartedAt`
 * resets on each `phase()`, and `prNumber()` re-writes the current phase with
 * the PR number once known. `evidence()` records the current phase's live
 * evidence log, cleared by the next `phase()`. Nothing is written until the
 * first `phase()`.
 * Construction never throws either: a bad Story id or config degrades to a
 * recorder that writes nothing.
 *
 * @param {{ storyId: number, stage: 'handoff'|'close', config?: object,
 *   file?: string, now?: () => Date, fsImpl?: typeof fs,
 *   debug?: (msg: string) => void }} args
 * @returns {{ phase: (name: string) => boolean, prNumber: (n: number|null) => boolean,
 *   evidence: (file: string) => boolean, file: string|null }}
 */
export function createStoryProgress({
  storyId,
  stage,
  config,
  file,
  now = () => new Date(),
  fsImpl,
  debug,
}) {
  const target = file ?? resolveProgressPath(storyId, config, debug);
  const stageStartedAt = now().toISOString();
  let current = null;
  let phaseStartedAt = stageStartedAt;
  let pr = null;
  let extra = {};
  const write = () => {
    if (!target || current === null) return false;
    return writeStoryProgress(
      target,
      {
        kind: STORY_PROGRESS_KIND,
        storyId,
        stage,
        phase: current,
        stageStartedAt,
        phaseStartedAt,
        prNumber: pr,
        pid: process.pid,
        host: os.hostname(),
        ...extra,
        updatedAt: now().toISOString(),
      },
      { fsImpl, debug },
    );
  };
  return {
    file: target,
    phase(name) {
      current = name;
      phaseStartedAt = now().toISOString();
      extra = {};
      return write();
    },
    evidence(file) {
      extra = { evidencePath: file };
      return write();
    },
    prNumber(n) {
      pr = Number.isInteger(n) && n > 0 ? n : null;
      return write();
    },
  };
}

/** With no process to ask, how recent a run's last sign of life must be. */
const FRESH_MS = 120_000;

/** Longer than any run, so a pid the system has since reused ends reading as one. */
const LONGEST_RUN_MS = 6 * 3_600_000;

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/**
 * The Story's latest handoff or close run and whether it is still going. On
 * the host that recorded it the process itself answers. Elsewhere the last
 * sign of life does: the record moves only between steps, so a long step's
 * evidence log counts too.
 *
 * @param {{ nowMs?: number, isAlive?: typeof isHolderAlive, host?: string }} [deps]
 * @returns {{ stage: string, phase: string, ageMs: number, live: boolean }|null}
 *   `null` when no run left a record.
 */
export function readRun(
  storyId,
  config,
  { nowMs = Date.now(), isAlive = isHolderAlive, host = os.hostname() } = {},
) {
  const file = resolveProgressPath(storyId, config);
  const record = file && readJsonOrNull(file);
  if (!record) return null;
  const { stage, phase, pid, evidencePath } = record;
  const lastSign = Math.max(mtimeOf(file), mtimeOf(evidencePath));
  const ageMs = Math.max(0, nowMs - lastSign);
  const alive = record.host === host ? isAlive(pid) : null;
  const live =
    alive === null ? ageMs <= FRESH_MS : alive && ageMs <= LONGEST_RUN_MS;
  return { stage, phase, ageMs, live };
}
