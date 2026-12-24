/**
 * gh-rate-limit.js — GitHub's two limits told apart. A primary limit has
 * nothing left until a fixed reset, so no backoff helps; a secondary limit is
 * a throttle that clears on its own. Dependency-free: every CLI loads it.
 */

/** Exit code of a one-shot command that met a used-up GitHub limit. */
export const RATE_LIMIT_EXIT_CODE = 79;

const SECONDARY = /secondary rate limit|abuse detection/i;
// REST says `exceeded`; GraphQL says `already exceeded`.
const PRIMARY = /rate limit (?:already )?exceeded/i;

/** The sentence {@link describePrimaryLimit} writes, found again inside a wrapper's message. */
const DESCRIBED = /GitHub API rate limit exceeded[^\n]*/;

/** Wrappers nest at most a few deep; the bound stops a cyclic cause. */
const CAUSE_DEPTH = 5;

/**
 * GitHub's own words: `gh` prints them on stderr. A `Gh*` error without
 * stderr has only Mandrel's message, which is no evidence of either limit.
 */
function githubText(failure) {
  if (typeof failure === 'string') return failure;
  const stderr = String(failure?.stderr ?? '');
  if (stderr.trim()) return stderr;
  if (String(failure?.name ?? '').startsWith('Gh')) return '';
  return String(failure?.message ?? '');
}

/**
 * @param {unknown} failure an error, or `gh`'s stderr.
 * @returns {'primary'|'secondary'|null} `null`: not a limit, or not said which.
 */
export function rateLimitKind(failure) {
  if (failure?.kind === 'primary' || failure?.kind === 'secondary') {
    return failure.kind;
  }
  const text = githubText(failure);
  if (SECONDARY.test(text)) return 'secondary';
  return PRIMARY.test(text) ? 'primary' : null;
}

/** The primary-limit error in `err`'s cause chain, or `null`. */
export function findPrimaryLimit(err) {
  let current = err;
  for (let depth = 0; current && depth < CAUSE_DEPTH; depth += 1) {
    if (rateLimitKind(current) === 'primary') return current;
    current = current.cause;
  }
  return null;
}

/** For a catch block that degrades: a used-up limit is for the caller to wait out. */
export function rethrowPrimaryLimit(err) {
  const limit = findPrimaryLimit(err);
  if (limit) throw limit;
}

/**
 * For a command that collects its failures: throws the last used-up limit
 * among the messages, which is the one likeliest to name the reset.
 *
 * @param {string[]} messages
 */
export function throwIfRateLimited(messages) {
  const limited = messages.findLast((m) => rateLimitKind(m) === 'primary');
  if (limited) throw new Error(limited);
}

/** @type {{ resource: string, resetAtMs: number|null }|null} */
let refusedLimit = null;

/** Their waits belong to the search budget, whose callers have a fallback. */
const SEARCH_RESOURCES = new Set(['search', 'code_search']);

/**
 * Remember that this process was refused by a used-up limit, so its exit can
 * say so even when the code that asked swallowed the refusal.
 *
 * @param {{ resource: string, resetAtMs: number|null }} limit
 */
export function noteRefusedLimit(limit) {
  if (SEARCH_RESOURCES.has(limit.resource)) return;
  if (refusedLimit && limit.resetAtMs === null) return;
  refusedLimit = limit;
}

/** The remembered limit as an error, or `null`. Reading it clears it. */
export function takeRefusedLimit() {
  if (!refusedLimit) return null;
  const message = describePrimaryLimit(refusedLimit);
  refusedLimit = null;
  return Object.assign(new Error(message), { kind: 'primary' });
}

/** `Retry-After` in milliseconds, or 0 when the failure does not carry it. */
export function retryAfterMsOf(failure) {
  if (Number.isFinite(failure?.retryAfterMs)) return failure.retryAfterMs;
  const text = [failure?.stderr, failure?.stdout, failure?.message]
    .filter(Boolean)
    .join('\n');
  const seconds = /^retry-after:\s*(\d+)/im.exec(text)?.[1];
  return seconds ? Number(seconds) * 1000 : 0;
}

/** `x-ratelimit-reset` in epoch milliseconds, or `null` when not carried. */
export function headerResetMsOf(failure) {
  if (Number.isFinite(failure?.resetAtMs)) return failure.resetAtMs;
  const text = [failure?.stderr, failure?.stdout, failure?.message]
    .filter(Boolean)
    .join('\n');
  const seconds = /x-ratelimit-reset:\s*(\d{10})\b/i.exec(text)?.[1];
  return seconds ? Number(seconds) * 1000 : null;
}

function localTime(ms) {
  return new Date(ms).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
}

/** @param {{ resource: string, resetAtMs: number|null }} limit */
export function describePrimaryLimit({ resource, resetAtMs }) {
  const reset =
    resetAtMs === null
      ? 'its reset time could not be read'
      : `it resets at ${localTime(resetAtMs)}`;
  return `GitHub API rate limit exceeded (${resource}): ${reset}`;
}

/**
 * One line for the terminal when `err` is a used-up limit, else `null`.
 */
export function primaryLimitLine(err) {
  const limit = findPrimaryLimit(err);
  if (!limit) return null;
  const text = `${limit.message ?? ''}\n${githubText(limit)}`;
  const line = DESCRIBED.exec(text)?.[0];
  return (
    line ??
    text
      .split('\n')
      .find((l) => PRIMARY.test(l))
      .trim()
  );
}

const REST_PORCELAIN = new Set(['run', 'workflow', 'release', 'cache']);
const REST_SUBCOMMANDS = new Set([
  'label create',
  'label edit',
  'label delete',
  'repo edit',
]);
const UNMETERED = new Set(['auth', 'config', 'extension', 'version']);

/** @returns {string|null} `null` for a path no limit covers. */
function resourceOfPath(path) {
  const clean = path.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, '');
  if (/^rate_limit\b/.test(clean)) return null;
  if (/^graphql\b/.test(clean)) return 'graphql';
  if (/^search\/code\b/.test(clean)) return 'code_search';
  if (/^search\//.test(clean)) return 'search';
  return 'core';
}

/**
 * The limit a `gh` argv draws on, as `GET /rate_limit` names it; `null` when
 * it draws on none. A porcelain command may use both APIs, so this names the
 * one it reads with.
 *
 * @param {string[]} args
 */
export function resourceOfArgs(args) {
  const [command = '', sub = ''] = args;
  if (command === 'api') {
    const path = args.find((arg) =>
      /^\/?(?:graphql$|search\/|rate_limit$)/.test(String(arg)),
    );
    return path === undefined ? 'core' : resourceOfPath(String(path));
  }
  if (UNMETERED.has(command) || command.startsWith('-')) return null;
  if (command === 'search') return sub === 'code' ? 'code_search' : 'search';
  const isRest =
    REST_PORCELAIN.has(command) || REST_SUBCOMMANDS.has(`${command} ${sub}`);
  return isRest ? 'core' : 'graphql';
}

/** The limit a refusal names, by its URL or GraphQL's wording, else its argv's. */
export function resourceOfRefusal(args, stderr) {
  const url = /https:\/\/api\.[^\s)]+/.exec(stderr)?.[0];
  if (url) return resourceOfPath(url) ?? 'core';
  if (/rate limit already exceeded/i.test(stderr)) return 'graphql';
  return resourceOfArgs(args ?? []) ?? 'core';
}
