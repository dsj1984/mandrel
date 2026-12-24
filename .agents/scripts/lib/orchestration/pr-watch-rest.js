/**
 * pr-watch-rest.js — the watcher's three `gh` ports over repo-scoped REST, for
 * a session whose GitHub proxy refuses GraphQL. Each answers in the shape its
 * `gh pr` counterpart does, so the poll loop is the same on both transports.
 */

import { describeGhFailure, GhExecError } from '../gh-exec.js';
import { createRestPr } from '../gh-pr-rest.js';
import { classifyRollupEntry } from './check-state.js';
import { readRunName } from './merge-poll.js';
import { readBaseRequiredNames } from './required-checks.js';

const REPO_PLACEHOLDER = 'repos/{owner}/{repo}';

/**
 * REST computes `mergeable_state` on demand: the read that asks for it answers
 * `unknown`, and a later one has it.
 */
const MERGE_STATE_READS = 5;
const MERGE_STATE_RETRY_MS = 2000;

/** `api` with the checkout's repo placeholder replaced by an explicit repo. */
function scopeApi(api, repo) {
  const trimmed = String(repo ?? '').trim();
  if (trimmed.length === 0) return api;
  return (request) =>
    api({
      ...request,
      endpoint: request.endpoint.replace(REPO_PLACEHOLDER, `repos/${trimmed}`),
    });
}

/** A run with no start time has not begun, so nothing on the head is newer. */
function startOrder(node) {
  const at = Date.parse(node?.startedAt ?? '');
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

/** The newest run or status per name: a head keeps its superseded ones. */
function newestByName(rollup) {
  const newest = new Map();
  for (const node of rollup) {
    const name = readRunName(node);
    const held = newest.get(name);
    if (!held || startOrder(node) > startOrder(held)) newest.set(name, node);
  }
  return newest;
}

/**
 * `gh pr checks --required` rows. A required context with no run yet reads
 * `pending` once any other has attached; none attached is an empty set.
 */
function requiredRows(rollup, requiredNames) {
  const newest = newestByName(rollup);
  const names = [...requiredNames];
  if (!names.some((name) => newest.has(name))) return [];
  return names.map((name) => {
    const node = newest.get(name);
    return {
      name,
      state: node ? classifyRollupEntry(node) : 'pending',
      link: node?.detailsUrl || node?.targetUrl || '',
    };
  });
}

function answered(payload) {
  return { status: 0, stdout: JSON.stringify(payload), stderr: '' };
}

/** `readFailed` marks a read that got no answer, unlike an empty one. */
async function settle(read) {
  try {
    return await read();
  } catch (err) {
    return {
      status: 1,
      stdout: '',
      stderr: describeGhFailure(err),
      readFailed: true,
    };
  }
}

/**
 * @param {{ api: Function, sleepFn: (ms: number) => Promise<unknown> }} deps
 *   `api` is a `createGh().api`.
 * @returns {{ checks: Function, view: Function, updateBranch: Function }}
 *   each takes `{ prUrl, repo }` and resolves to `{ status, stdout, stderr }`.
 */
export function createRestWatchPorts({ api, sleepFn }) {
  const clients = new Map();
  const requiredNames = new Map();

  function clientOf(repo) {
    const key = String(repo ?? '');
    if (!clients.has(key)) {
      const scoped = scopeApi(api, repo);
      const pr = createRestPr({ api: scoped, GhExecError });
      clients.set(key, { key, api: scoped, pr });
    }
    return clients.get(key);
  }

  /** Read once per base; an empty set is asked again. */
  async function requiredNamesOf(client, base) {
    const key = `${client.key}:${base}`;
    const known = requiredNames.get(key);
    if (known) return known;
    const names = await readBaseRequiredNames({ api: client.api, base });
    if (names.size > 0) requiredNames.set(key, names);
    return names;
  }

  async function readChecks({ prUrl, repo }) {
    const client = clientOf(repo);
    const view = await client.pr.view(prUrl, [
      'baseRefName',
      'statusCheckRollup',
    ]);
    const names = await requiredNamesOf(client, view.baseRefName);
    const rows = requiredRows(view.statusCheckRollup, names);
    if (rows.length > 0) return answered(rows);
    const stderr = 'no required check has attached to the head commit';
    return { status: 1, stdout: '', stderr };
  }

  async function readView({ prUrl, repo }) {
    const { pr } = clientOf(repo);
    let view;
    for (let read = 1; read <= MERGE_STATE_READS; read += 1) {
      view = await pr.view(prUrl, ['state', 'mergeStateStatus']);
      if (view.state !== 'OPEN' || view.mergeStateStatus !== 'UNKNOWN') break;
      if (read < MERGE_STATE_READS) await sleepFn(MERGE_STATE_RETRY_MS);
    }
    return answered({ mergeStateStatus: view.mergeStateStatus });
  }

  async function sendUpdate({ prUrl, repo }) {
    await clientOf(repo).pr.updateBranch(prUrl);
    return { status: 0, stdout: '', stderr: '' };
  }

  return {
    checks: (port) => settle(() => readChecks(port)),
    view: (port) => settle(() => readView(port)),
    updateBranch: (port) => settle(() => sendUpdate(port)),
  };
}
