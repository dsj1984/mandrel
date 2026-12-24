/**
 * A fake `gh` whose GitHub limits the test sets: a used-up resource refuses,
 * in GitHub's wording, and `api rate_limit` reports it. Every spawn is
 * recorded, so a test can count the requests GitHub would have charged.
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';

import { createGh } from '../../.agents/scripts/lib/gh-exec.js';
import { createRateLimiter } from '../../.agents/scripts/lib/gh-rate-limiter.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

export const REST_REFUSAL =
  'gh: API rate limit exceeded for user ID 1. (HTTP 403)';
export const GRAPHQL_REFUSAL =
  'GraphQL: API rate limit already exceeded for user ID 1.';

export const HOUR_MS = 60 * 60_000;

/** GitHub states resets in whole seconds. */
export const NOW_MS = 1_798_000_000_000;

export function makeClock(startMs = NOW_MS) {
  const clock = {
    nowMs: startMs,
    now: () => clock.nowMs,
    sleeps: [],
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.nowMs += ms;
    },
  };
  return clock;
}

export function makeSharedFile() {
  return path.join(makeTempDir('gh-limit-'), 'github-rate-limit.json');
}

function resourceOf(args) {
  if (args[0] !== 'api') return 'graphql';
  if (args.some((a) => /search\//.test(a))) return 'search';
  return args.includes('graphql') ? 'graphql' : 'core';
}

/**
 * @param {{
 *   now: () => number,
 *   usedUp?: Record<string, number>,
 *   answer?: (args: string[]) => string | { code?: number, stdout?: string, stderr?: string },
 *   limitsReadable?: boolean,
 * }} github `usedUp` maps a resource to its reset; it refuses until then.
 *   GitHub charges nothing for a 304, so such an answer is not in `charged`.
 */
export function makeLimitedSpawn({
  now,
  usedUp = {},
  answer = () => '{}',
  limitsReadable = true,
}) {
  const charged = [];
  let limitReads = 0;

  function limits() {
    const row = (resource) => {
      const resetMs = usedUp[resource];
      return resetMs > now()
        ? { remaining: 0, reset: resetMs / 1000 }
        : { remaining: 4000, reset: (now() + HOUR_MS) / 1000 };
    };
    return JSON.stringify({
      resources: {
        core: row('core'),
        graphql: row('graphql'),
        search: row('search'),
      },
    });
  }

  function respond(args) {
    if (args.includes('rate_limit')) {
      limitReads += 1;
      return limitsReadable
        ? { code: 0, stdout: limits() }
        : { code: 1, stderr: 'gh: HTTP 502' };
    }
    const resource = resourceOf(args);
    if (usedUp[resource] > now()) {
      const stderr = resource === 'graphql' ? GRAPHQL_REFUSAL : REST_REFUSAL;
      charged.push(args);
      return { code: 1, stderr };
    }
    const answered = answer(args);
    const reply =
      typeof answered === 'string'
        ? { code: 0, stdout: answered }
        : { code: 0, ...answered };
    if (!/HTTP 304/.test(reply.stderr ?? '')) charged.push(args);
    return reply;
  }

  const spawnImpl = (_cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    const { code, stdout = '', stderr = '' } = respond(args);
    queueMicrotask(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code, null);
    });
    return child;
  };
  /** The same `gh`, for `runGh`'s synchronous runner seam. */
  const runner = (_cmd, args) => {
    const { code, stdout = '', stderr = '' } = respond(args);
    return { status: code, stdout, stderr };
  };
  return { spawnImpl, runner, charged, limitReads: () => limitReads, usedUp };
}

/** One process: its own limiter over `sharedFile`, spawning `github`. */
export function makeProcess({ github, clock, sharedFile = makeSharedFile() }) {
  const limiter = createRateLimiter({
    now: clock.now,
    filePath: () => sharedFile,
  });
  const gh = createGh(
    undefined,
    { spawnImpl: github.spawnImpl, limiter },
    { lazyProbe: false },
  );
  return { gh, limiter, sharedFile };
}
