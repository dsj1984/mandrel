/**
 * One pull request as GitHub serves it over REST, for a merge wait on a fake
 * clock. `at(minute)` states what is true at that minute; each answer carries
 * an ETag of its body, and a matching `If-None-Match` answers 304 in `gh`'s
 * own way: exit 1, the headers on stdout only.
 */

import { createHash } from 'node:crypto';

import { makeClock, makeLimitedSpawn, makeProcess } from './limited-gh.js';

const MIN_MS = 60_000;

const RUN_STATES = {
  running: { status: 'in_progress', conclusion: null },
  green: { status: 'completed', conclusion: 'success' },
  red: { status: 'completed', conclusion: 'failure' },
};

function pullOf({ now, head, createdAt }) {
  return {
    number: 99,
    state: now.state ?? 'open',
    merged_at: now.merged ? createdAt : null,
    created_at: createdAt,
    node_id: 'PR_99',
    mergeable_state: now.mergeable ?? 'blocked',
    auto_merge: now.armed === false ? null : { merge_method: 'squash' },
    head: { sha: now.head ?? head, ref: 'story-4428' },
    base: { ref: 'main' },
  };
}

function headersOf(etag, status) {
  const lines = [`HTTP/2.0 ${status}`, 'Content-Type: application/json\r'];
  if (etag) lines.push(`Etag: ${etag}\r`);
  return `${lines.join('\n')}\n\r\n`;
}

/**
 * @param {{ head: string, at: (minute: number) => object, queue?: boolean,
 *   etags?: boolean, usedUp?: Record<string, number> }} pr `head` must be
 *   unique to the test: a head's commit time is cached per process.
 */
export function makeRestPullRequest({
  head,
  at,
  queue = true,
  etags = true,
  usedUp,
}) {
  const clock = makeClock();
  const startMs = clock.nowMs;
  const createdAt = new Date(startMs).toISOString();
  const spawned = [];
  let merged = false;

  function bodyOf(endpoint) {
    const minute = (clock.nowMs - startMs) / MIN_MS;
    const now = { ...at(minute), ...(merged ? { merged } : {}) };
    if (endpoint.includes('/check-runs')) {
      const run = RUN_STATES[now.checks ?? 'green'];
      return { check_runs: [{ name: 'ci', ...run, completed_at: now.stamp }] };
    }
    if (endpoint.endsWith('/status')) return { statuses: [] };
    if (endpoint.includes('/protection/')) return { contexts: ['ci'] };
    if (endpoint.includes('/rules/')) {
      return queue ? [{ type: 'merge_queue' }] : [];
    }
    if (endpoint.includes('/commits/')) {
      return { commit: { committer: { date: createdAt } } };
    }
    return pullOf({ now, head, createdAt });
  }

  function answer(args) {
    const [, , method, endpoint] = args;
    spawned.push({ method, endpoint, atMs: clock.nowMs - startMs });
    if (method !== 'GET') {
      if (endpoint.endsWith('/merge')) merged = true;
      return JSON.stringify({ merged });
    }
    const body = JSON.stringify(bodyOf(endpoint));
    if (!args.includes('--include')) return body;
    const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
    if (etags && args.includes(`If-None-Match: ${etag}`)) {
      return {
        code: 1,
        stdout: headersOf(etag, '304 Not Modified'),
        stderr: 'gh: HTTP 304\n',
      };
    }
    return headersOf(etags ? etag : null, '200 OK') + body;
  }

  const github = makeLimitedSpawn({ now: clock.now, answer, usedUp });
  const { gh } = makeProcess({ github, clock });
  const reads = (part) => spawned.filter((s) => s.endpoint.includes(part));
  return { gh, clock, spawned, reads, charged: github.charged };
}
