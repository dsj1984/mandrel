/**
 * gh-exec.js — `gh` CLI wrapper. `args` is always an array spawned without a
 * shell, so argument injection is impossible by construction.
 */

import { spawn as defaultSpawn } from 'node:child_process';
import { spawnChild } from './child-exec.js';
import { ghEnv, tryGhEnv } from './gh-env.js';
import { createRestPr } from './gh-pr-rest.js';
import {
  describePrimaryLimit,
  rateLimitKind,
  resourceOfArgs,
  resourceOfRefusal,
  retryAfterMsOf,
} from './gh-rate-limit.js';
import { createRateLimiter } from './gh-rate-limiter.js';
import {
  isTransportFailure,
  sandboxDenialCode,
  TRANSPORT_FAILURE_PATTERN,
  TRANSPORT_REMEDY,
} from './gh-transport.js';

let _spawnCount = 0;

/** Process-wide: every request learns from any other's refusal. */
const rateLimiter = createRateLimiter();

/** The free read of every limit's remaining count and reset. */
const LIMITS_READ = Object.freeze({
  args: Object.freeze(['api', 'rate_limit']),
  timeoutMs: 15_000,
});

function parseRateLimits(result) {
  try {
    return JSON.parse(String(result?.stdout ?? result));
  } catch {
    return null;
  }
}

/**
 * `gh` through `spawnChild` (an injected runner is its `run` seam), with the
 * gh env ensured. A gh-env config error never throws: it returns a failed
 * `spawnSync`-shaped result carrying it as `error`, and so does a request
 * held back by a used-up rate limit.
 *
 * @param {{ limiter?: typeof rateLimiter }} [opts] `limiter`: test seam.
 */
export function runGh(args, opts = {}, runner) {
  const { limiter = rateLimiter, ...spawnOpts } = opts;
  const { env, failure } = tryGhEnv(spawnOpts.env);
  if (failure) return failure;
  const send = (argv, extra) =>
    spawnChild('gh', argv, { ...spawnOpts, ...extra, env, run: runner });
  const resource = resourceOfArgs(args);
  if (!resource) return send(args);
  return runWithinLimit({ args, resource, limiter, send });
}

/** {@link sendWithinLimit} for a synchronous spawn, in its result shape. */
function runWithinLimit({ args, resource, limiter, send }) {
  const readLimits = () => readRateLimitsSync(send);
  const held = limiter.admitSync(resource, readLimits);
  if (held) return heldResult(held, args);
  const refusalHold = ({ stderr }) => {
    const text = String(stderr ?? '');
    if (rateLimitKind(text) !== 'primary') return null;
    const refused = resourceOfRefusal(args, text);
    return limiter.refusedSync(refused, { stderr: text }, readLimits);
  };
  return sendNotingRefusal(() => send(args), refusalHold);
}

function readRateLimitsSync(send) {
  const { args, timeoutMs: timeout } = LIMITS_READ;
  try {
    return parseRateLimits(send(args, { input: undefined, timeout }));
  } catch {
    return null;
  }
}

/** A throwing runner's refusal is recorded, and its error rethrown as is. */
function sendNotingRefusal(send, refusalHold) {
  try {
    const result = send();
    return result?.status ? withReset(result, refusalHold(result)) : result;
  } catch (err) {
    refusalHold(err ?? {});
    throw err;
  }
}

/** A refused result also says when the limit resets. */
function withReset(result, hold) {
  if (!hold) return result;
  const stderr = `${result.stderr}\n${describePrimaryLimit(hold)}`;
  return { ...result, stderr };
}

/** A request never sent, in `spawnSync`'s result shape. */
function heldResult(hold, args) {
  const error = primaryLimitError(hold, { args });
  return { status: 1, stdout: '', stderr: error.message, error };
}

/** `runGh` for a throwing runner (`execFileSync`): a config error throws too. */
export function runGhOrThrow(args, opts, runner) {
  const out = runGh(args, opts, runner);
  if (out?.error) throw out.error;
  return out;
}

export function getSpawnCount() {
  return _spawnCount;
}

export function resetSpawnCount() {
  _spawnCount = 0;
}

/** `code` is null when the process never produced one. */
export class GhExecError extends Error {
  constructor(message, { args, stdout = '', stderr = '', code = null } = {}) {
    super(message);
    this.name = 'GhExecError';
    this.args = args;
    this.stdout = stdout;
    this.stderr = stderr;
    this.code = code;
  }
}

export class GhExecTimeoutError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhExecTimeoutError';
    this.timeoutMs = details.timeoutMs ?? null;
  }
}

export class GhNotInstalledError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhNotInstalledError';
  }
}

export class GhAuthError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhAuthError';
  }
}

/**
 * Sandbox or network fault: `gh` never reached GitHub (or its own config), so
 * credentials were not assessed and re-authenticating will not help.
 */
class GhTransportError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhTransportError';
  }
}

const UNREAD_LIMIT = Object.freeze({
  kind: null,
  resource: null,
  resetAtMs: null,
  retryAtMs: null,
  retryAfterMs: null,
});

/**
 * A GitHub rate limit, never an auth fault. `kind` says what helps: a
 * `secondary` limit clears on a backoff of at least `retryAfterMs`; a
 * `primary` one only at `resetAtMs` (`null` when unread), so ask `resource`
 * again no sooner than `retryAtMs`. `details.limit` carries these fields.
 */
export class GhRateLimitError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhRateLimitError';
    Object.assign(this, UNREAD_LIMIT, details.limit);
  }
}

/**
 * @param {import('./gh-rate-limiter.js').Hold} hold
 * @param {object} details the refusal's `args` and output.
 */
function primaryLimitError(hold, details) {
  const limit = { ...hold, kind: 'primary' };
  return new GhRateLimitError(describePrimaryLimit(hold), {
    ...details,
    limit,
  });
}

function classifyRateLimit(details) {
  if (rateLimitKind(details.stderr) === 'primary') {
    const resource = resourceOfRefusal(details.args, details.stderr);
    return primaryLimitError({ resource, resetAtMs: null }, details);
  }
  const limit = { kind: 'secondary', retryAfterMs: retryAfterMsOf(details) };
  const message = 'gh-exec: gh hit a secondary rate limit';
  return new GhRateLimitError(message, { ...details, limit });
}

export class GhNotFoundError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhNotFoundError';
  }
}

export class GhScopeError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhScopeError';
  }
}

export class GhGraphqlError extends GhExecError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GhGraphqlError';
  }
}

/**
 * Message plus the last stderr line — where `gh` prints the actionable
 * reason, which the classified message omits.
 */
export function describeGhFailure(err) {
  const message = String(err?.message ?? err ?? 'unknown error');
  const lines = String(err?.stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const detail = lines.at(-1);
  return detail ? `${message}: ${detail}` : message;
}

/**
 * First match wins.
 *
 * @type {Array<{
 *   test: (h: string) => boolean,
 *   build: (details: object) => Error,
 * }>}
 */
const CLASSIFY_RULES = [
  {
    pattern:
      /command not found|is not recognized|no such file or directory.*gh/,
    build: (d) =>
      new GhNotInstalledError(
        'gh-exec: gh CLI is not installed or not on PATH',
        d,
      ),
  },
  {
    pattern: TRANSPORT_FAILURE_PATTERN,
    build: (d) =>
      new GhTransportError(
        `gh-exec: gh could not reach GitHub or its config — ${TRANSPORT_REMEDY}`,
        d,
      ),
  },
  {
    pattern:
      /requires authentication|not logged into|authentication required|http 401|bad credentials/,
    build: (d) =>
      new GhAuthError(
        'gh-exec: gh is not authenticated — run `gh auth login`',
        d,
      ),
  },
  {
    pattern: /secondary rate limit|rate limit (?:already )?exceeded/,
    build: classifyRateLimit,
  },
  {
    pattern:
      /missing.*scope|requires the .* scope|your token has not been granted the required scopes/,
    build: (d) =>
      new GhScopeError(
        'gh-exec: gh token is missing a required OAuth scope',
        d,
      ),
  },
  {
    pattern: /http 404|could not resolve to a|not found/,
    build: (d) => new GhNotFoundError('gh-exec: resource not found', d),
  },
  {
    pattern: /^graphql:|graphql error|graphql.*errors/,
    build: (d) => new GhGraphqlError('gh-exec: GraphQL error from gh api', d),
  },
];

function classifySpawnError(spawnError, details) {
  if (spawnError && spawnError.code === 'ENOENT') {
    return new GhNotInstalledError(
      `gh-exec: gh CLI is not installed or not on PATH: ${spawnError.message}`,
      details,
    );
  }
  return classifySandboxDenial(spawnError, details);
}

function classifySandboxDenial(spawnError, details) {
  const denied = sandboxDenialCode(spawnError);
  if (!denied) return null;
  return new GhTransportError(
    `gh-exec: spawning gh was denied (${denied}) — ${TRANSPORT_REMEDY}`,
    details,
  );
}

export function classify({
  stderr = '',
  code = null,
  args,
  stdout = '',
  spawnError,
} = {}) {
  const details = { args, stdout, stderr, code };
  const spawnVerdict = classifySpawnError(spawnError, details);
  if (spawnVerdict) return spawnVerdict;
  const haystack = `${stderr}`.toLowerCase();
  // With a spawnError, skip the not-installed text rule.
  const startIdx = spawnError ? 1 : 0;
  for (let i = startIdx; i < CLASSIFY_RULES.length; i += 1) {
    if (CLASSIFY_RULES[i].pattern.test(haystack))
      return CLASSIFY_RULES[i].build(details);
  }
  return new GhExecError(`gh-exec: gh exited with code ${code}`, details);
}

/** Windows (libuv) reports a broken pipe on a pending write as `EOF`. */
const BROKEN_PIPE_CODES = new Set(['EPIPE', 'EOF']);

/**
 * Send one request on `resource`, unless its primary limit is known to be
 * used up; a refusal is recorded, so the next one is not sent.
 *
 * @template T
 * @param {{
 *   resource: string,
 *   send: () => Promise<T>,
 *   readLimits: () => Promise<object|null>,
 *   args?: string[],
 *   limiter?: typeof rateLimiter,
 * }} request
 * @returns {Promise<T>} Rejects with a `primary` `GhRateLimitError`.
 */
export async function sendWithinLimit({
  resource,
  send,
  readLimits,
  args,
  limiter = rateLimiter,
}) {
  const admission = limiter.admit(resource, readLimits);
  // Awaited only when it has something to say, so a clear request spawns now.
  const held = admission && (await admission);
  if (held) throw primaryLimitError(held, { args });
  try {
    return await send();
  } catch (err) {
    if (rateLimitKind(err) !== 'primary') throw err;
    throw await recordRefusal(err, { resource, readLimits, args, limiter });
  }
}

/** @returns {Promise<GhRateLimitError>} the refusal, naming its reset. */
async function recordRefusal(err, { resource, readLimits, args, limiter }) {
  const { stdout, stderr, code } = err;
  const refused = err.resource ?? resource;
  const hold = await limiter.refused(refused, err, readLimits);
  return primaryLimitError(hold, { args, stdout, stderr, code });
}

/**
 * Record the primary refusal in a failed result of `gh` spawned outside this
 * wrapper, so the next request is held and the command's exit names the reset.
 *
 * @param {string[]} args
 * @param {{ stderr?: string }} result
 * @param {Function} [spawnImpl]
 */
export async function noteGhRefusal(args, result, spawnImpl = defaultSpawn) {
  const stderr = String(result.stderr ?? '');
  if (rateLimitKind(stderr) !== 'primary') return;
  const resource = resourceOfRefusal(args, stderr);
  await rateLimiter.refused(resource, { stderr }, () =>
    readRateLimits(spawnImpl),
  );
}

/** One free read at a time per spawner: a refused burst asks once. */
const limitReads = new WeakMap();

function readRateLimits(spawnImpl) {
  const pending =
    limitReads.get(spawnImpl) ??
    spawnGh({ ...LIMITS_READ, spawnImpl })
      .then(parseRateLimits, () => null)
      .finally(() => limitReads.delete(spawnImpl));
  limitReads.set(spawnImpl, pending);
  return pending;
}

/**
 * @param {{ args: string[], input?: string, timeoutMs?: number,
 *   spawnImpl?: Function, limiter?: typeof rateLimiter }} request `spawnImpl`
 *   and `limiter` are test seams.
 * @returns {Promise<object|{stdout:string,stderr:string,code:number}>}
 *   Parsed JSON when `args` contains `--json`, else the raw envelope.
 */
export function exec(request = {}) {
  const { args, spawnImpl = defaultSpawn, limiter } = request;
  if (!Array.isArray(args)) {
    return Promise.reject(argsShapeError(args));
  }
  const send = () => spawnGh({ ...request, spawnImpl });
  const resource = resourceOfArgs(args);
  if (!resource) return send();
  const readLimits = () => readRateLimits(spawnImpl);
  return sendWithinLimit({ resource, send, readLimits, args, limiter });
}

function argsShapeError(args) {
  return new GhExecError('gh-exec: `args` must be an array', { args });
}

function timeoutError(timeoutMs, details) {
  return new GhExecTimeoutError(
    `gh-exec: gh ${details.args.join(' ')} exceeded ${timeoutMs}ms`,
    { ...details, timeoutMs },
  );
}

function spawnOptions(env, timeoutMs) {
  const options = { stdio: ['pipe', 'pipe', 'pipe'], shell: false, env };
  const bounded = typeof timeoutMs === 'number' && timeoutMs > 0;
  return bounded ? { ...options, timeout: timeoutMs } : options;
}

function closeStdin(stdin, input) {
  if (typeof input === 'string') stdin?.end(input);
  else stdin?.end();
}

/** @returns {Error|null} */
function exitFailure(details, stdinError) {
  if (details.code !== 0) return classify(details);
  // A clean exit after a failed stdin write may have run on truncated input.
  return stdinError ? stdinWriteError(stdinError, details) : null;
}

/** The parsed output of a `--json` call, else the raw envelope. */
function parseOutput(details) {
  const { args, stdout, stderr, code } = details;
  if (!args.includes('--json')) return { stdout, stderr, code };
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw invalidJsonError(err, details);
  }
}

function invalidJsonError(err, details) {
  return new GhExecError(
    `gh-exec: --json was requested but stdout was not valid JSON: ${err.message}`,
    details,
  );
}

function stdinWriteError(err, details) {
  return new GhExecError(
    `gh-exec: writing gh stdin failed: ${err.message}`,
    details,
  );
}

function spawnGh({ args, input, timeoutMs, spawnImpl }) {
  let env;
  try {
    env = ghEnv();
  } catch (err) {
    return Promise.reject(err);
  }
  const spawnOpts = spawnOptions(env, timeoutMs);

  return new Promise((resolve, reject) => {
    let child;
    try {
      // Counted before the call so an immediate-throw spawn still counts.
      _spawnCount += 1;
      child = spawnImpl('gh', args, spawnOpts);
    } catch (err) {
      reject(classify({ spawnError: err, args }));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let stdinError = null;

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(classify({ spawnError: err, args, stdout, stderr, code: null }));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;

      const details = { args, stdout, stderr, code };
      // Node sets `signal` to `SIGTERM` when the spawn `timeout` fires.
      const timedOut =
        spawnOpts.timeout !== undefined &&
        (signal === 'SIGTERM' || code === null);
      const failure = timedOut
        ? timeoutError(spawnOpts.timeout, details)
        : exitFailure(details, stdinError);
      if (failure) {
        reject(failure);
        return;
      }
      try {
        resolve(parseOutput(details));
      } catch (err) {
        reject(err);
      }
    });

    // A gh that exits before reading stdin breaks the pipe; its exit still
    // settles the call. Any other write error rejects at 'close', never throws.
    child.stdin?.on?.('error', (err) => {
      if (!BROKEN_PIPE_CODES.has(err.code)) stdinError = err;
    });
    closeStdin(child.stdin, input);
  });
}

/**
 * The process-wide GraphQL-availability verdict, produced once — by close's
 * preflight (`setGraphqlAvailability`) or the facade's first PR-surface use —
 * and read by every facade. Only `unavailable` (the proxy 403) selects REST:
 * `auth-failed` would fail REST the same way, and an inconclusive probe keeps
 * the GraphQL path it was already on.
 */
let graphqlLatch = null;
let graphqlLatchPending = null;

function transportForVerdict(verdict) {
  return verdict?.verdict === 'unavailable' ? 'rest' : 'graphql';
}

/**
 * Seed (or, with `null`, clear) the latch.
 *
 * @param {{ verdict: string }|null} verdict A `probeGraphqlAvailability` result.
 */
export function setGraphqlAvailability(verdict) {
  graphqlLatch = verdict ?? null;
  graphqlLatchPending = null;
}

/**
 * Synchronous read for callers that cannot await: true only once the latch
 * has settled on `unavailable`.
 */
export function prSurfaceUsesRest() {
  return transportForVerdict(graphqlLatch) === 'rest';
}

/**
 * The PR transport a facade will use; a facade without one (a test double)
 * is on GraphQL.
 *
 * @param {{ prTransport?: () => Promise<string> }|null|undefined} facade
 * @returns {Promise<'rest'|'graphql'>}
 */
export async function prTransportOf(facade) {
  if (typeof facade?.prTransport !== 'function') return 'graphql';
  return (await facade.prTransport()) === 'rest' ? 'rest' : 'graphql';
}

/**
 * Typed `gh` facade over an `exec` implementation (tests inject a fake).
 *
 * @param {object} [defaultExecOpts] — per-call options win.
 * @param {{ lazyProbe?: boolean }} [transportOpts] `lazyProbe`: probe GraphQL
 *   on first PR-surface use when nothing seeded the latch. Defaults on for the
 *   real spawner only, so an injected exec's call log stays its own.
 */
export function createGh(
  execImpl = exec,
  defaultExecOpts = {},
  { lazyProbe = execImpl === exec } = {},
) {
  const execWithDefaults = (opts) => execImpl({ ...defaultExecOpts, ...opts });
  function api({
    method = 'GET',
    endpoint,
    body,
    fields,
    paginate = false,
    execOpts = {},
  } = {}) {
    if (typeof endpoint !== 'string' || endpoint.length === 0) {
      return Promise.reject(
        new GhExecError('gh.api: `endpoint` is required', { args: [] }),
      );
    }
    const args = ['api', '-X', method, endpoint];
    if (paginate) args.push('--paginate');
    if (Array.isArray(fields) && fields.length > 0) {
      args.push('--jq', fields.map((f) => `.${f}`).join(','));
    }
    let input;
    if (body !== undefined && body !== null) {
      args.push('--input', '-');
      input = JSON.stringify(body);
    }
    return execWithDefaults({ args, input, ...execOpts });
  }

  function jsonFlag(fields) {
    if (!Array.isArray(fields) || fields.length === 0) return [];
    return ['--json', fields.join(',')];
  }

  function idStr(id) {
    return typeof id === 'number' ? String(id) : id;
  }

  const issue = {
    view: (id, fields) =>
      execWithDefaults({
        args: ['issue', 'view', idStr(id), ...jsonFlag(fields)],
      }),
    edit: (id, flags = []) =>
      execWithDefaults({ args: ['issue', 'edit', idStr(id), ...flags] }),
    comment: (id, bodyText) =>
      execWithDefaults({
        args: ['issue', 'comment', idStr(id), '--body-file', '-'],
        input: bodyText,
      }),
    list: (flags = [], fields) =>
      execWithDefaults({
        args: ['issue', 'list', ...flags, ...jsonFlag(fields)],
      }),
  };

  const graphqlPr = {
    view: (id, fields) =>
      execWithDefaults({
        args: ['pr', 'view', idStr(id), ...jsonFlag(fields)],
      }),
    create: (flags = []) =>
      execWithDefaults({ args: ['pr', 'create', ...flags] }),
    edit: (id, flags = []) =>
      execWithDefaults({ args: ['pr', 'edit', idStr(id), ...flags] }),
    merge: (id, flags = []) =>
      execWithDefaults({ args: ['pr', 'merge', idStr(id), ...flags] }),
    /** Bring a `mergeStateStatus: BEHIND` PR up to date with its base. */
    updateBranch: (id, flags = []) =>
      execWithDefaults({ args: ['pr', 'update-branch', idStr(id), ...flags] }),
    list: (flags = [], fields) =>
      execWithDefaults({
        args: ['pr', 'list', ...flags, ...jsonFlag(fields)],
      }),
  };
  const restPr = createRestPr({ api, GhExecError });

  /** @returns {'rest'|'graphql'|null} null until a lazy probe settles it. */
  function settledPrTransport() {
    if (graphqlLatch) return transportForVerdict(graphqlLatch);
    return lazyProbe ? null : 'graphql';
  }

  /** @returns {Promise<'rest'|'graphql'>} */
  async function prTransport() {
    const settled = settledPrTransport();
    if (settled) return settled;
    graphqlLatchPending ??= probeGraphqlAvailability({
      ghFacade: { api },
    }).then((verdict) => {
      graphqlLatch ??= verdict;
      return graphqlLatch;
    });
    return transportForVerdict(await graphqlLatchPending);
  }

  /** Synchronous when the transport is already known, so argv order is unchanged. */
  function routed(name) {
    return (...args) => {
      const settled = settledPrTransport();
      if (settled)
        return (settled === 'rest' ? restPr : graphqlPr)[name](...args);
      return prTransport().then((transport) =>
        (transport === 'rest' ? restPr : graphqlPr)[name](...args),
      );
    };
  }

  const pr = Object.fromEntries(
    Object.keys(graphqlPr).map((name) => [name, routed(name)]),
  );

  const label = {
    create: (name, flags = []) =>
      execWithDefaults({ args: ['label', 'create', name, ...flags] }),
    edit: (name, flags = []) =>
      execWithDefaults({ args: ['label', 'edit', name, ...flags] }),
    list: (flags = [], fields) =>
      execWithDefaults({
        args: ['label', 'list', ...flags, ...jsonFlag(fields)],
      }),
  };

  const repo = {
    view: (target, fields) => {
      const args = ['repo', 'view'];
      if (target) args.push(target);
      args.push(...jsonFlag(fields));
      return execWithDefaults({ args });
    },
    edit: (target, flags = []) => {
      const args = ['repo', 'edit'];
      if (target) args.push(target);
      args.push(...flags);
      return execWithDefaults({ args });
    },
  };

  const defaults = Object.freeze({ ...defaultExecOpts });
  return { api, issue, pr, label, repo, defaults, prTransport };
}

export const gh = createGh();

/** Cheapest authenticated GraphQL read: no repo, no extra scope. */
const GRAPHQL_PROBE_QUERY = 'query{viewer{login}}';

const GRAPHQL_PROBE_TIMEOUT_MS = 15_000;

/**
 * Fail-open: an ambiguous error reports `available`. A rate limit also
 * arrives as a 403 but says nothing about reachability, so it is matched
 * before the bare 403.
 *
 * @returns {{ verdict: 'available'|'unavailable'|'auth-failed', reason: string }}
 */
function classifyGraphqlProbeFailure(err) {
  // Transport first: a sandbox/network fault never earns the re-auth copy.
  if (isTransportFailure(err))
    return { verdict: 'available', reason: 'transport-inconclusive' };
  return classifyReachableProbeFailure(err);
}

const AUTH_WORDING =
  /http 401|bad credentials|requires authentication|not logged into|gh auth login/;

function isAuthFailure(err, haystack) {
  if (err instanceof GhAuthError || err instanceof GhScopeError) return true;
  return AUTH_WORDING.test(haystack);
}

function classifyReachableProbeFailure(err) {
  const haystack = `${err?.stderr ?? ''}\n${err?.message ?? ''}`.toLowerCase();
  if (isAuthFailure(err, haystack))
    return { verdict: 'auth-failed', reason: 'auth' };
  const rateLimited =
    err instanceof GhRateLimitError || /rate[ -]?limit/.test(haystack);
  if (rateLimited)
    return { verdict: 'available', reason: 'rate-limited-inconclusive' };
  if (/http 403|403 forbidden/.test(haystack))
    return { verdict: 'unavailable', reason: 'http-403' };
  return { verdict: 'available', reason: 'probe-inconclusive' };
}

/**
 * Is GraphQL reachable from this session? `unavailable` is the web-session
 * 403 shape; `auth-failed` has a different remedy and is kept distinct.
 * Never throws.
 *
 * @param {{ ghFacade?: { api: Function } }} [opts]
 * @returns {Promise<{ verdict: string, available: boolean, reason: string,
 *   detail: string|null }>}
 */
export async function probeGraphqlAvailability({ ghFacade = gh } = {}) {
  try {
    await ghFacade.api({
      method: 'POST',
      endpoint: 'graphql',
      body: { query: GRAPHQL_PROBE_QUERY },
      execOpts: { timeoutMs: GRAPHQL_PROBE_TIMEOUT_MS },
    });
    return {
      verdict: 'available',
      available: true,
      reason: 'ok',
      detail: null,
    };
  } catch (err) {
    const { verdict, reason } = classifyGraphqlProbeFailure(err);
    return {
      verdict,
      available: verdict === 'available',
      reason,
      detail: describeGhFailure(err),
    };
  }
}

/**
 * @param {{ verdict?: string, detail?: string|null }} probe
 */
export function describeGraphqlPreflight({ verdict, detail } = {}) {
  const suffix = detail ? ` (gh said: ${detail})` : '';
  if (verdict === 'auth-failed') {
    return (
      'GitHub authentication failed: `gh` has no usable token (missing, expired, or missing a ' +
      'required scope), so no GitHub call this close makes can succeed. This is NOT the ' +
      'GraphQL-unavailable condition and moving sessions will not fix it — re-authenticate ' +
      '(`gh auth login`, or export a valid token) and re-run close where you are.' +
      suffix
    );
  }
  return `GitHub GraphQL preflight did not refuse this session (verdict=${verdict ?? 'unknown'}).${suffix}`;
}

export default exec;
