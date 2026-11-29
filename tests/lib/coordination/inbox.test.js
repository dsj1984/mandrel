/**
 * The inbox's bounds: a timed-out read stops paging, and a degraded read
 * arms the throttle like an advancing one.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  POLL_TIMEOUT,
  readInbox,
} from '../../../.agents/scripts/lib/coordination/inbox.js';
import { paginateRest } from '../../../.agents/scripts/providers/github/request-helpers.js';
import {
  makeChannelConfig,
  makeChannelProvider,
} from '../../helpers/coordination-channel.js';

const INBOX = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../.agents/scripts/lib/coordination/inbox.js',
);
const NOW = Date.parse('2026-11-20T10:00:00Z');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A provider whose repo-comment read pages through 20 slow full pages. */
function slowPagingProvider({ pageMs = 20, pages = 20 } = {}) {
  const requested = [];
  const gh = {
    async api({ endpoint }) {
      requested.push(endpoint);
      await sleep(pageMs);
      const page = Number(/[?&]page=(\d+)/.exec(endpoint)[1]);
      const size = page < pages ? 100 : 0;
      return {
        stdout: JSON.stringify(Array.from({ length: size }, () => ({}))),
      };
    },
  };
  const provider = makeChannelProvider();
  provider.getRepoCommentsSince = (since, { signal } = {}) =>
    paginateRest(gh, `/repos/octo/demo/issues/comments?since=${since}`, {
      pageCap: pages + 1,
      signal,
    });
  return { provider, requested };
}

describe('readInbox — bounded reads', () => {
  it('abandons a slow read at the timeout and requests no page after it', async () => {
    const { provider, requested } = slowPagingProvider();
    const result = await readInbox({
      config: makeChannelConfig(),
      provider,
      env: {},
      timeoutMs: 50,
      now: () => new Date(NOW),
    });
    assert.equal(result.degraded, POLL_TIMEOUT);
    const atTimeout = requested.length;
    assert.ok(atTimeout < 20, `paged ${atTimeout} of 20 before the timeout`);
    await sleep(100);
    assert.equal(requested.length, atTimeout, 'no page after the abort');
  });

  it('skips a throttle read within 120 seconds of a degraded read', async () => {
    const config = makeChannelConfig();
    const broken = makeChannelProvider();
    broken.getRepoCommentsSince = async () => {
      throw new Error('HTTP 502');
    };
    const first = await readInbox({
      config,
      provider: broken,
      env: {},
      now: () => new Date(NOW),
    });
    assert.match(first.degraded, /HTTP 502/);

    const healthy = makeChannelProvider();
    const second = await readInbox({
      config,
      provider: healthy,
      env: {},
      throttle: true,
      now: () => new Date(NOW + 60_000),
    });
    assert.deepEqual(second, { reader: 'all', skipped: 'throttled' });
    assert.deepEqual(healthy.calls, []);
  });

  it('a degraded peek leaves the throttle unarmed', async () => {
    const config = makeChannelConfig();
    const broken = makeChannelProvider();
    broken.getRepoCommentsSince = async () => {
      throw new Error('HTTP 502');
    };
    await readInbox({
      config,
      provider: broken,
      env: {},
      peek: true,
      now: () => new Date(NOW),
    });
    const next = await readInbox({
      config,
      provider: makeChannelProvider(),
      env: {},
      throttle: true,
      now: () => new Date(NOW + 60_000),
    });
    assert.deepEqual(next.events, []);
    assert.equal(next.skipped, undefined);
  });

  it('defines no timeout helper of its own', () => {
    assert.doesNotMatch(readFileSync(INBOX, 'utf8'), /function withTimeout/);
  });
});
