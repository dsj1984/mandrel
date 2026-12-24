/**
 * gh-rate-limiter.js — what this machine knows about used-up GitHub limits.
 * A refusal holds its resource until the reset, so no further request is
 * charged; the reset is shared through a small file under the temp root. The
 * limiter only answers "held until when"; it never sleeps.
 */

import fs from 'node:fs';
import path from 'node:path';
import { anchorTempRoot, tempRootFrom } from './config/temp-paths.js';
import { readEffectiveAgentrc } from './gh-env.js';
import { headerResetMsOf } from './gh-rate-limit.js';
import { writeFileAtomic } from './util/atomic-write.js';

const SHARED_FILENAME = 'github-rate-limit.json';

/** GitHub's longest window is an hour; a later reset is a wrong entry. */
const MAX_RESET_AHEAD_MS = 2 * 60 * 60_000;

/** A hold whose reset could not be read: long enough not to be a backoff. */
const UNKNOWN_RESET_HOLD_MS = 60_000;

/** `null` when the config is unreadable: the reset is then not shared. */
function sharedFilePath() {
  try {
    const { effective } = readEffectiveAgentrc();
    return path.join(anchorTempRoot(tempRootFrom(effective)), SHARED_FILENAME);
  } catch {
    return null;
  }
}

/**
 * @typedef {{ resource: string, resetAtMs: number|null, retryAtMs: number }} Hold
 *   `resetAtMs` null: unread; `retryAtMs` is when to ask again either way.
 */

/**
 * `readLimits` arguments return a parsed `GET /rate_limit` body, or `null`
 * when it cannot be read, and never throw. That read is free.
 *
 * @param {{ now?: () => number, filePath?: () => string|null, fsImpl?: typeof fs }} [deps]
 */
export function createRateLimiter({
  now = Date.now,
  filePath = sharedFilePath,
  fsImpl = fs,
} = {}) {
  /** @type {Map<string, Hold>} */
  const holds = new Map();
  /** Shared resets another token owns: ours was seen to have room under them. */
  const notOurs = new Map();

  const isLive = (resetAtMs) =>
    Number.isFinite(resetAtMs) &&
    resetAtMs > now() &&
    resetAtMs <= now() + MAX_RESET_AHEAD_MS;

  /** Live entries only: a stale, malformed or missing file is no entry. */
  function readShared() {
    try {
      const entries = Object.entries(
        JSON.parse(fsImpl.readFileSync(filePath(), 'utf8')),
      );
      return Object.fromEntries(entries.filter(([, ms]) => isLive(ms)));
    } catch {
      return {};
    }
  }

  function share(resource, resetAtMs) {
    try {
      const entries = { ...readShared(), [resource]: resetAtMs };
      writeFileAtomic(filePath(), `${JSON.stringify(entries)}\n`, { fsImpl });
    } catch {
      // Best-effort: another process then learns the limit by its own refusal.
    }
  }

  function holdUntil(resource, resetAtMs) {
    const known = isLive(resetAtMs);
    const hold = {
      resource,
      resetAtMs: known ? resetAtMs : null,
      retryAtMs: known ? resetAtMs : now() + UNKNOWN_RESET_HOLD_MS,
    };
    holds.set(resource, hold);
    if (known) share(resource, resetAtMs);
    return hold;
  }

  function ownHold(resource) {
    const hold = holds.get(resource);
    return hold && hold.retryAtMs > now() ? hold : null;
  }

  /** The reset of `resource` once used up, else `null`. */
  function usedUpResetMs(limits, resource) {
    const row = limits?.resources?.[resource];
    return row?.remaining === 0 ? row.reset * 1000 : null;
  }

  function sharedResetToSettle(resource) {
    const resetAtMs = readShared()[resource];
    return resetAtMs === undefined || notOurs.get(resource) === resetAtMs
      ? null
      : resetAtMs;
  }

  /** An unread limit does not hold: the entry may be another token's. */
  function settleShared(resource, sharedResetMs, limits) {
    const resetAtMs = usedUpResetMs(limits, resource);
    if (isLive(resetAtMs)) return holdUntil(resource, resetAtMs);
    notOurs.set(resource, sharedResetMs);
    return null;
  }

  return {
    /**
     * The hold that refuses a request on `resource`, or `null` to send it.
     * A promise only when a shared entry has to be checked against this token.
     *
     * @param {() => Promise<object|null>} readLimits
     * @returns {Hold|null|Promise<Hold|null>}
     */
    admit(resource, readLimits) {
      const hold = ownHold(resource);
      if (hold) return hold;
      const sharedResetMs = sharedResetToSettle(resource);
      if (sharedResetMs === null) return null;
      return readLimits().then((limits) =>
        settleShared(resource, sharedResetMs, limits),
      );
    },

    /** @param {() => object|null} readLimits */
    admitSync(resource, readLimits) {
      const hold = ownHold(resource);
      if (hold) return hold;
      const sharedResetMs = sharedResetToSettle(resource);
      return sharedResetMs === null
        ? null
        : settleShared(resource, sharedResetMs, readLimits());
    },

    /**
     * Record a primary refusal. The refusal's own header wins over the read.
     *
     * @param {() => Promise<object|null>} readLimits
     * @returns {Promise<Hold>}
     */
    async refused(resource, failure, readLimits) {
      const resetAtMs =
        headerResetMsOf(failure) ?? usedUpResetMs(await readLimits(), resource);
      return ownHold(resource) ?? holdUntil(resource, resetAtMs);
    },

    /** @param {() => object|null} readLimits */
    refusedSync(resource, failure, readLimits) {
      const resetAtMs =
        headerResetMsOf(failure) ?? usedUpResetMs(readLimits(), resource);
      return holdUntil(resource, resetAtMs);
    },
  };
}

/** The process-wide limiter every `gh` spawn goes through. */
export const rateLimiter = createRateLimiter();
