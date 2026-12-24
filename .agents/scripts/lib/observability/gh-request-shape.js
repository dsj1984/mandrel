/**
 * What a `gh` argv asks for, in words that identify nobody. A shape holds only
 * words this file lists, each in the position where GitHub's route or `gh`'s
 * own grammar fixes it; anything else in the argv becomes a placeholder.
 */

import { resourceOfArgs } from '../gh-rate-limit.js';

/** The rest of a path that no listed route covers. */
const UNLISTED = '{other}';

/** Under `repos/{owner}/{repo}/`; a `{…}` segment stands for any value. */
const REPO_ROUTES = [
  'actions/jobs/{id}/logs',
  'actions/runs/{id}/jobs',
  'actions/runs/{id}/rerun',
  'actions/runs/{id}/rerun-failed-jobs',
  'actions/workflows/{id}/runs',
  'activity',
  'branches/{branch}/protection/required_status_checks',
  'commits/{ref}/check-runs',
  'commits/{ref}/status',
  'compare/{range}',
  'contents/{path}',
  'git/ref/heads/{branch}',
  'git/refs/heads/{branch}',
  'issues/comments/{id}',
  'issues/{number}/assignees',
  'issues/{number}/comments',
  'issues/{number}/dependencies/blocked_by',
  'issues/{number}/events',
  'issues/{number}/labels/{label}',
  'issues/{number}/sub_issues',
  'issues/{number}/timeline',
  'labels/{label}',
  'milestones/{number}',
  'pulls/{number}/ccr/auto_merge',
  'pulls/{number}/comments',
  'pulls/{number}/files',
  'pulls/{number}/merge',
  'pulls/{number}/reviews',
  'pulls/{number}/update-branch',
  'releases/{id}',
  'rules/branches/{branch}',
  'rulesets/{id}',
];

const ROUTES = [
  'graphql',
  'rate_limit',
  'search/code',
  'search/issues',
  'user',
  'users/{login}',
  'orgs/{org}',
  ...REPO_ROUTES.map((route) => `repos/{owner}/{repo}/${route}`),
].map((route) => route.split('/'));

const PORCELAIN = {
  auth: ['login', 'logout', 'refresh', 'setup-git', 'status', 'token'],
  cache: ['delete', 'list'],
  config: ['get', 'list', 'set'],
  extension: ['install', 'list', 'remove', 'upgrade'],
  issue: ['close', 'comment', 'create', 'edit', 'list', 'reopen', 'view'],
  label: ['clone', 'create', 'delete', 'edit', 'list'],
  pr: [
    'checks',
    'close',
    'comment',
    'create',
    'diff',
    'edit',
    'list',
    'merge',
    'ready',
    'reopen',
    'review',
    'update-branch',
    'view',
  ],
  project: ['create', 'field-list', 'item-add', 'item-list', 'list', 'view'],
  release: ['create', 'delete', 'edit', 'list', 'upload', 'view'],
  repo: ['clone', 'create', 'edit', 'list', 'view'],
  run: ['cancel', 'list', 'rerun', 'view', 'watch'],
  search: ['code', 'commits', 'issues', 'prs', 'repos'],
  version: [],
  workflow: ['disable', 'enable', 'list', 'run', 'view'],
};

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** `gh api` flags that take a value; every other one is a switch. */
const LONG_VALUE_FLAGS = new Set([
  'cache',
  'field',
  'header',
  'hostname',
  'input',
  'jq',
  'method',
  'preview',
  'raw-field',
  'template',
]);
const SHORT_VALUE_FLAGS = {
  F: 'field',
  H: 'header',
  X: 'method',
  f: 'raw-field',
  p: 'preview',
  q: 'jq',
  t: 'template',
};

/** With one of these and no method, `gh` sends a POST. */
const BODY_FLAGS = ['field', 'raw-field', 'input'];

/**
 * One flag argument as `gh` reads it: `value` undefined when it is the next
 * argument, null for a switch.
 */
function readFlag(arg) {
  if (arg.startsWith('--')) {
    const [name, ...rest] = arg.slice(2).split('=');
    if (rest.length > 0) return { name, value: rest.join('=') };
    return { name, value: LONG_VALUE_FLAGS.has(name) ? undefined : null };
  }
  const at = [...arg].findIndex((letter) =>
    Object.hasOwn(SHORT_VALUE_FLAGS, letter),
  );
  if (at === -1) return { name: arg, value: null };
  const attached = arg.slice(at + 1).replace(/^=/, '');
  return { name: SHORT_VALUE_FLAGS[arg[at]], value: attached || undefined };
}

/** @returns {{ endpoint: string|null, flags: Map<string, string|null> }} */
function readApiArgs(args) {
  const flags = new Map();
  let endpoint = null;
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('-')) {
      endpoint ??= args[i];
      continue;
    }
    const { name, value } = readFlag(args[i]);
    if (value === undefined) i += 1;
    flags.set(name, value === undefined ? (args[i] ?? '') : value);
  }
  return { endpoint, flags };
}

function methodOf(flags) {
  const named = flags.get('method');
  if (named) {
    const method = named.toUpperCase();
    return METHODS.has(method) ? method : 'OTHER';
  }
  return BODY_FLAGS.some((flag) => flags.has(flag)) ? 'POST' : 'GET';
}

/** How many leading segments of `path` the route covers. */
function coverage(route, path) {
  const miss = path.findIndex(
    (segment, i) => !route[i]?.startsWith('{') && route[i] !== segment,
  );
  return miss === -1 ? path.length : miss;
}

function shapeOfEndpoint(endpoint) {
  const path = endpoint
    .replace(/^https?:\/\/[^/]+(?:\/api(?:\/v3)?(?=\/))?/i, '')
    .replace(/[?#][\s\S]*$/, '')
    .split('/')
    .filter(Boolean);
  let best = [];
  for (const route of ROUTES) {
    const covered = coverage(route, path);
    if (covered > best.length) best = route.slice(0, covered);
  }
  const rest = path.length > best.length ? [UNLISTED] : [];
  return [...best, ...rest].join('/') || UNLISTED;
}

function describeApi(args) {
  const { endpoint, flags } = readApiArgs(args);
  const shape = shapeOfEndpoint(endpoint ?? '');
  return {
    method: methodOf(flags),
    shape,
    api: shape === 'graphql' ? 'graphql' : 'rest',
    multi: flags.has('paginate'),
  };
}

function shapeOfPorcelain([command, sub]) {
  if (command === '--version') return 'version';
  if (!Object.hasOwn(PORCELAIN, command)) return '{command}';
  if (sub === undefined || PORCELAIN[command].length === 0) return command;
  const known = PORCELAIN[command].includes(sub);
  return `${command} ${known ? sub : '{subcommand}'}`;
}

/** The APIs behind `gh`'s own commands; a local one asks GitHub nothing. */
function apiOfPorcelain(args) {
  const resource = resourceOfArgs(args);
  if (resource === null) return 'none';
  return resource === 'graphql' ? 'graphql' : 'rest';
}

/**
 * `method` is null for a command that is not `gh api`. `multi`: the one call
 * may send several requests.
 *
 * @param {unknown[]} argv
 * @returns {{ method: string|null, shape: string,
 *   api: 'rest'|'graphql'|'none', multi: boolean }}
 */
export function describeGhCall(argv) {
  const args = argv.map(String);
  if (args[0] === 'api') return describeApi(args.slice(1));
  const api = apiOfPorcelain(args);
  const shape = shapeOfPorcelain(args);
  return { method: null, shape, api, multi: api !== 'none' };
}
