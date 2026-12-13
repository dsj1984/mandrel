/**
 * What every call of a multi-call run goes through: the per-call reply
 * cache, the token budget and one concurrency lane per provider. A stored
 * call holds the request and the reply only; the key never reaches it.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../util/atomic-write.js';
import { estimateTokens } from './payload.js';
import { callProvider } from './providers.js';

const CALLS_DIR = 'calls';
const RATE_LIMITED = 429;

/**
 * @param {string} dir the run directory
 * @returns {{ fileOf: (request: object) => string,
 *   read: (request: object) => object|null,
 *   write: (request: object, reply: object) => void }}
 *   A request is identified by the SHA-256 of its JSON; an absent or
 *   unreadable entry is a miss.
 */
function createRunCache(dir) {
  const fileOf = (request) =>
    path.join(
      dir,
      CALLS_DIR,
      `${createHash('sha256').update(JSON.stringify(request)).digest('hex')}.json`,
    );
  return {
    fileOf,
    read(request) {
      try {
        return JSON.parse(fs.readFileSync(fileOf(request), 'utf8')).reply;
      } catch {
        return null;
      }
    },
    write(request, reply) {
      writeFileAtomic(
        fileOf(request),
        `${JSON.stringify({ request, reply }, null, 2)}\n`,
      );
    },
  };
}

/**
 * Tokens spent plus tokens reserved by calls still in flight. The first
 * refusal is final: once a call would cross the limit, nothing is admitted.
 *
 * @param {number} limit
 */
function createBudget(limit) {
  const state = { limit, spent: 0, reserved: 0, exhausted: false };
  return {
    state,
    /** @returns {boolean} whether the call may be made */
    admit(estimate) {
      if (state.exhausted || state.spent + state.reserved + estimate > limit) {
        state.exhausted = true;
        return false;
      }
      state.reserved += estimate;
      return true;
    },
    settle(estimate, actual) {
      state.reserved -= estimate;
      state.spent += actual;
    },
  };
}

/**
 * At most `limit` tasks at once, in arrival order. `halve` lowers the limit
 * (floor 1) for every task not yet started.
 *
 * @param {number} limit
 */
function createLimiter(limit) {
  const waiting = [];
  let width = limit;
  let active = 0;
  const pump = () => {
    while (active < width && waiting.length > 0) {
      active += 1;
      waiting.shift()();
    }
  };
  return {
    halve() {
      width = Math.max(1, Math.floor(width / 2));
    },
    async run(task) {
      await new Promise((start) => {
        waiting.push(start);
        pump();
      });
      try {
        return await task();
      } finally {
        active -= 1;
        pump();
      }
    },
  };
}

/** What the reply reports, else the estimate of what went in and came out. */
function tokensSpent(reply, estimate) {
  const reported = reply.usage.input + reply.usage.output;
  return reported > 0 ? reported : estimate + estimateTokens(reply.text);
}

/**
 * The `send` of a multi-call run. A stored reply is returned marked `cached`,
 * with no request and no budget spent; otherwise the call waits for its provider's lane, is
 * refused (`null`) when it would cross the budget, and is stored on success.
 * A 429 halves that provider's lane; the retry itself is `call`'s.
 *
 * @param {{ dir: string, budgetTokens: number, concurrency: number,
 *   effort?: string|null, fetchImpl: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>, call?: typeof callProvider }} args
 */
export function createSender({
  dir,
  budgetTokens,
  concurrency,
  effort = null,
  fetchImpl,
  sleep,
  call = callProvider,
}) {
  const cache = createRunCache(dir);
  const budget = createBudget(budgetTokens);
  const calls = { made: 0, cached: 0 };
  const lanes = new Map();
  const laneOf = ({ name }) => {
    if (!lanes.has(name)) {
      const limiter = createLimiter(concurrency);
      lanes.set(name, {
        limiter,
        fetchImpl: async (url, init) => {
          const response = await fetchImpl(url, init);
          if (response.status === RATE_LIMITED) limiter.halve();
          return response;
        },
      });
    }
    return lanes.get(name);
  };

  async function send({ provider, apiKey, messages, schema }) {
    const request = {
      provider: provider.name,
      model: provider.model,
      wire: provider.wire,
      body: { messages, schema, effort },
    };
    const stored = cache.read(request);
    if (stored) {
      calls.cached += 1;
      return {
        ...stored,
        usage: { input: 0, output: 0 },
        cached: true,
        file: cache.fileOf(request),
      };
    }
    const lane = laneOf(provider);
    return lane.limiter.run(async () => {
      const estimate = estimateTokens(
        messages.map((message) => message.content).join('\n'),
      );
      if (!budget.admit(estimate)) return null;
      let spent = estimate;
      try {
        const reply = await call({
          provider,
          apiKey,
          messages,
          schema,
          effort,
          fetchImpl: lane.fetchImpl,
          sleep,
        });
        spent = tokensSpent(reply, estimate);
        calls.made += 1;
        cache.write(request, reply);
        return { ...reply, file: cache.fileOf(request) };
      } finally {
        budget.settle(estimate, spent);
      }
    });
  }

  return { send, calls, budget: budget.state };
}
