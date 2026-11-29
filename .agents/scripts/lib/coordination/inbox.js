/**
 * The inbox: one reader's pertinent events it has not been given yet,
 * tracked by a cursor file under the anchored temp root so a worktree and
 * the main checkout share it. Advisory and fail-open.
 */

import { getCoordination } from '../config/github.js';
import { coordinationCursorPath } from '../config/temp-paths.js';
import { readJsonOrNull } from '../json-utils.js';
import { createProvider } from '../provider-factory.js';
import { writeFileAtomic } from '../util/atomic-write.js';
import { withTimeout } from '../util/with-timeout.js';
import { createChannel, degradedReason } from './channel.js';
import { isPertinent, resolveReader } from './pertinence.js';

const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const THROTTLE_MS = 120_000;
const POLL_TIMEOUT_MS = 5000;
const SEEN_CAP = 1000;

/** The `degraded` value of a read that outran its time limit. */
export const POLL_TIMEOUT = 'poll-timeout';

const isTimestamp = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/**
 * The saved cursor, or a fresh one starting 24 hours back. `startedAt` is
 * the watermark the reader started from, so `sinceStart` re-lists everything
 * it was ever given.
 *
 * @param {string} file
 * @param {number} nowMs
 * @returns {{ since: string, startedAt: string, seen: number[], polledAt: string|null }}
 */
function loadCursor(file, nowMs) {
  const saved = readJsonOrNull(file);
  if (
    isTimestamp(saved?.since) &&
    isTimestamp(saved.startedAt) &&
    Array.isArray(saved.seen)
  ) {
    return saved;
  }
  const start = new Date(nowMs - LOOKBACK_MS).toISOString();
  return { since: start, startedAt: start, seen: [], polledAt: null };
}

/** Best-effort: an unwritten cursor only re-delivers on the next read. */
function saveCursor(file, cursor) {
  try {
    writeFileAtomic(file, `${JSON.stringify(cursor, null, 2)}\n`);
  } catch {
    // Advisory channel; the events are still returned.
  }
}

const degradedOf = (err) =>
  err?.code === 'ETIMEDOUT' ? POLL_TIMEOUT : degradedReason(err);

/** Poll within `timeoutMs`; a timeout aborts the page fetch. */
async function pollWithin({ provider, config, since, timeoutMs, ...who }) {
  const controller = new AbortController();
  const { signal } = controller;
  const source = provider ?? createProvider(config);
  const { storyId, cwd, git } = who;
  const work = Promise.all([
    resolveReader({ storyId, cwd, git, provider: source, config }),
    createChannel({ provider: source, config }).poll(since, { signal }),
  ]);
  return withTimeout(work, timeoutMs).catch((err) => {
    controller.abort();
    throw err;
  });
}

/**
 * Read a reader's inbox; never throws. A default read advances the cursor,
 * `peek` and `sinceStart` leave it untouched, and `throttle` skips the
 * provider when the last advancing or degraded read was under 120 seconds
 * ago. A timeout aborts the poll so no further page is requested.
 *
 * @param {{ config: object, storyId?: number|null, provider?: object,
 *   env?: NodeJS.ProcessEnv, peek?: boolean, sinceStart?: boolean,
 *   throttle?: boolean, now?: () => Date, cwd?: string, git?: object,
 *   timeoutMs?: number, cursorFile?: string }} opts `storyId: null` is the
 *   `--all` reader; `cursorFile` replaces the reader's shared cursor.
 * @returns {Promise<object>} `{ reader, since, events, dropped }`, or
 *   `disabled`, `skipped: 'throttled'` or `degraded` in place of the events.
 */
export async function readInbox({
  config,
  storyId = null,
  env = process.env,
  peek = false,
  sinceStart = false,
  cursorFile,
  ...rest
} = {}) {
  const reader = storyId === null ? 'all' : `story-${storyId}`;
  if (!getCoordination(config, env).enabled) return { reader, disabled: true };
  try {
    return await readCursor({
      ...rest,
      reader,
      config,
      storyId,
      sinceStart,
      file: cursorFile ?? coordinationCursorPath(reader, config),
      advances: !peek && !sinceStart,
    });
  } catch (err) {
    return { reader, degraded: degradedOf(err), events: [] };
  }
}

const throttled = (cursor, nowMs) =>
  nowMs - Date.parse(cursor.polledAt) < THROTTLE_MS;

function advance(file, cursor, polled, events, polledAt) {
  saveCursor(file, {
    since: polled.watermark,
    startedAt: cursor.startedAt,
    seen: [...cursor.seen, ...events.map((e) => e.id)].slice(-SEEN_CAP),
    polledAt,
  });
}

/** A degraded advancing read still stamps `polledAt`, arming the throttle. */
async function readCursor({
  reader,
  file,
  advances,
  sinceStart,
  throttle = false,
  now = () => new Date(),
  timeoutMs = POLL_TIMEOUT_MS,
  ...opts
}) {
  const nowMs = now().getTime();
  const polledAt = new Date(nowMs).toISOString();
  const cursor = loadCursor(file, nowMs);
  if (throttle && throttled(cursor, nowMs)) {
    return { reader, skipped: 'throttled' };
  }
  const since = sinceStart ? cursor.startedAt : cursor.since;
  const [who, polled] = await pollWithin({ ...opts, since, timeoutMs }).catch(
    (err) => {
      if (advances) saveCursor(file, { ...cursor, polledAt });
      throw err;
    },
  );
  const seen = new Set(sinceStart ? [] : cursor.seen);
  const events = polled.events.filter(
    (event) => !seen.has(event.id) && isPertinent(event, who),
  );
  if (advances) advance(file, cursor, polled, events, polledAt);
  return { reader, since, events, dropped: polled.dropped };
}
