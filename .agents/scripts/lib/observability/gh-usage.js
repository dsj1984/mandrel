/**
 * How many times this process called GitHub, and for what: counted where each
 * request is sent, appended at exit as one NDJSON line. Always best-effort: a
 * count or a write that fails changes nothing for the command.
 *
 * A line holds the shapes of {@link describeGhCall} and numbers only: never a
 * title, body, token, login, owner, repository, branch, label or URL.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { parseTicketId } from '../cli-args.js';
import { resolveRuntime } from '../config/runtime.js';
import { resolvedTempRoot } from '../config/temp-paths.js';
import { headerBlockOf, isNotModified } from '../gh-conditional-read.js';
import { readEffectiveAgentrc } from '../gh-env.js';
import { rateLimitKind } from '../gh-rate-limit.js';
import { describeGhCall } from './gh-request-shape.js';
import { MAX_LEDGER_BYTES } from './metrics-ledger.js';

const LEDGER_BASENAME = 'gh-usage.ndjson';

const SCRIPTS_DIR = fileURLToPath(new URL('../../', import.meta.url));

/** The names GitHub gives its limits; any other is not recorded. */
const LIMIT_NAMES = new Set(['core', 'graphql', 'search', 'code_search']);

/**
 * @typedef {{ method: string|null, shape: string,
 *   api: 'rest'|'graphql'|'none', multi: boolean, ok: number,
 *   notModified: number, refused: number, error: number }} CallCount
 */

/** @type {Map<string, CallCount>} */
const counts = new Map();

/** The last figures seen of each limit. */
const limits = {};

let ledgerFile = null;

export function ghUsageLedgerPath(config) {
  return path.join(resolvedTempRoot(config), LEDGER_BASENAME);
}

/** Resolved on the first call: at exit the working directory may be gone. */
function openLedger() {
  // Ahead of the handlers that remove a test's scratch temp root.
  process.prependOnceListener('exit', () => appendUsageLine());
  try {
    ledgerFile = ghUsageLedgerPath(readEffectiveAgentrc().effective);
  } catch {
    ledgerFile = null;
  }
}

/**
 * Count one call as it is sent. It stands as an error until the returned
 * function is told how it ended, so a call cut short is still counted.
 *
 * @param {unknown[]} args the `gh` argv.
 * @returns {(outcome: unknown) => void} takes a `spawnSync` result, a close's
 *   `{ code, stdout, stderr }`, a throwing runner's error, or its output.
 */
export function countGhCall(args) {
  if (counts.size === 0) openLedger();
  const call = describeGhCall(args);
  const key = JSON.stringify(call);
  const count = counts.get(key) ?? {
    ...call,
    ok: 0,
    notModified: 0,
    refused: 0,
    error: 0,
  };
  counts.set(key, count);
  count.error += 1;
  return (outcome) => {
    count.error -= 1;
    count[resultOf(outcome)] += 1;
    noteLimits(call.shape, outcome);
  };
}

/**
 * {@link countGhCall} around a runner, whose result, promise or throw passes
 * through untouched.
 *
 * @template T
 * @param {unknown[]} args
 * @param {() => T} run
 * @returns {T}
 */
export function countGhRun(args, run) {
  const settle = countGhCall(args);
  let result;
  try {
    result = run();
  } catch (err) {
    settle(asFailure(err));
    throw err;
  }
  if (typeof result?.then === 'function') {
    result.then(settle, (err) => settle(asFailure(err)));
  } else {
    settle(result);
  }
  return result;
}

function asFailure(err) {
  const { stdout, stderr } = err ?? {};
  return { code: null, stdout, stderr };
}

function failed({ status, code, error, spawnError }) {
  const exit = status === undefined ? code : status;
  return Boolean(error || spawnError || exit) || exit === null;
}

/** @returns {'ok'|'notModified'|'refused'|'error'} */
function resultOf(outcome) {
  if (!failed(outcome ?? {})) return 'ok';
  if (isNotModified(outcome)) return 'notModified';
  return rateLimitKind(String(outcome.stderr ?? '')) ? 'refused' : 'error';
}

/**
 * Remember the limit an answer reports.
 *
 * @param {(header: string) => string|null|undefined} header reads one.
 */
export function noteLimitHeaders(header) {
  noteLimit(header('x-ratelimit-resource'), {
    limit: header('x-ratelimit-limit') ?? Number.NaN,
    remaining: header('x-ratelimit-remaining') ?? Number.NaN,
  });
}

function noteLimit(name, row) {
  const limit = Number(row?.limit);
  const remaining = Number(row?.remaining);
  if (!LIMIT_NAMES.has(name)) return;
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
  limits[name] = { limit, remaining };
}

/** From the headers of `--include`, or the body of `gh api rate_limit`. */
function noteLimits(shape, outcome) {
  const output = typeof outcome === 'string' ? outcome : outcome?.stdout;
  const text = String(output ?? '');
  const headers = headerBlockOf(text);
  if (headers) {
    noteLimitHeaders(
      (name) =>
        new RegExp(`^${name}:[ \\t]*(\\S+)`, 'im').exec(headers)?.[1] ?? null,
    );
  }
  if (shape === 'rate_limit') noteLimitsBody(text.slice(headers.length));
}

function noteLimitsBody(text) {
  try {
    const { resources } = JSON.parse(text);
    for (const name of LIMIT_NAMES) noteLimit(name, resources[name]);
  } catch {
    // An unread answer reports no limit.
  }
}

/** GitHub charges no limit for `rate_limit`, and `gh auth token` asks nothing. */
const isFree = ({ api, shape }) => api === 'none' || shape === 'rate_limit';

const sum = (calls, value) => calls.reduce((n, call) => n + value(call), 0);
const charged = (call) => call.ok + call.error;

/**
 * What the calls spent at least. A refused request got nothing and a 304 is
 * charged to no limit, so `requests` leaves both out.
 *
 * @param {CallCount[]} calls
 */
export function tallyCalls(calls) {
  const metered = calls.filter((call) => !isFree(call));
  const graphql = metered.filter((call) => call.api === 'graphql');
  const requests = sum(metered, charged);
  return {
    requests,
    rest: requests - sum(graphql, charged),
    graphql: sum(graphql, charged),
    refused: sum(metered, (call) => call.refused),
    notModified: sum(metered, (call) => call.notModified),
    multi: metered.some((call) => call.multi),
  };
}

/**
 * Close's own total, for a cloud session whose ledger is lost with it. On
 * stderr: stdout carries the envelope.
 */
export function printOwnUsage() {
  const own = tallyCalls([...counts.values()]);
  process.stderr.write(
    `[single-story-close] GitHub requests: at least ${own.requests} ` +
      `(${own.rest} REST, ${own.graphql} GraphQL); ` +
      `${own.refused} refused by a limit, ${own.notModified} not modified\n`,
  );
}

/** A Mandrel script or subcommand; anything else could be a user's own name. */
function commandName([, entry = '', sub]) {
  try {
    const file = fs.realpathSync(entry);
    const inScripts = path.relative(fs.realpathSync(SCRIPTS_DIR), file);
    if (/^[\w-]+\.js$/.test(inScripts)) return path.basename(file, '.js');
    // The dispatcher refuses an unknown subcommand before it loads anything.
    const bin = path.join('..', '..', 'bin', 'mandrel.js');
    return inScripts === bin ? `mandrel ${sub}` : 'other';
  } catch {
    return 'other';
  }
}

const STORY_FLAGS = new Set(['--story', '-s', '--ticket']);

function storyIdOf(argv) {
  const at = argv.findIndex((arg) => STORY_FLAGS.has(arg.split('=')[0]));
  if (at === -1) return null;
  const [, inline] = argv[at].split('=');
  return parseTicketId(inline ?? argv[at + 1]);
}

/** This process so far, as one ledger record. */
function usageRecord() {
  return {
    v: 1,
    ts: new Date(performance.timeOrigin).toISOString(),
    script: commandName(process.argv),
    storyId: storyIdOf(process.argv.slice(2)),
    host: resolveRuntime().isRemote ? 'cloud' : 'local',
    durationMs: Math.round(performance.now()),
    calls: [...counts.values()],
    limits,
  };
}

/** `rotateIfNeeded`, for a process that is exiting. */
function rotateSync(file, incomingBytes) {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size + incomingBytes > MAX_LEDGER_BYTES) fs.renameSync(file, `${file}.1`);
}

/** Synchronous: nothing else runs once a process is exiting. */
function appendUsageLine() {
  try {
    const line = `${JSON.stringify(usageRecord())}\n`;
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    rotateSync(ledgerFile, Buffer.byteLength(line));
    fs.appendFileSync(ledgerFile, line);
  } catch {
    // Best-effort by contract: the command's output and exit code stand.
  }
}
