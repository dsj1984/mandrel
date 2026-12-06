/**
 * bootstrap/gh-list — `gh`-backed list providers for live pickers.
 *
 * Both providers degrade to an **empty array on any non-zero exit** (or spawn
 * error), so a missing scope, an unauthenticated host, or a `gh` that is
 * too old never throws here — the caller (the `resolveFromPicker` resolver
 * in `prompt.js`) treats an empty list as "no picker available" and falls
 * through to manual entry.
 */

import { runGh } from '../gh-exec.js';

/**
 * @returns {{ status: number|null, stdout: string, stderr: string,
 *             error?: NodeJS.ErrnoException }}
 */
function defaultGhRunner(args) {
  const result = runGh(args, { encoding: 'utf8' });
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error,
  };
}

/**
 * @param {(item: unknown) => unknown} mapItem
 */
function parseJsonList(stdout, mapItem) {
  const trimmed = (stdout || '').trim();
  if (trimmed.length === 0) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map(mapItem)
    .filter((value) => typeof value === 'string' && value.length > 0);
}

/**
 * @param {{ owner?: string, runner?: (args: string[]) => {
 *   status: number|null, stdout: string, stderr: string,
 *   error?: NodeJS.ErrnoException
 * } }} [opts]
 */
export function listRepos(opts = {}) {
  const { owner, runner = defaultGhRunner } = opts;
  if (typeof owner !== 'string' || owner.length === 0) return [];
  const result = runner([
    'repo',
    'list',
    owner,
    '--json',
    'nameWithOwner',
    '--limit',
    '100',
  ]);
  if (result.error || result.status !== 0) return [];
  return parseJsonList(result.stdout, (item) =>
    item && typeof item === 'object' ? item.nameWithOwner : undefined,
  );
}

/**
 * @param {{ owner?: string, runner?: (args: string[]) => {
 *   status: number|null, stdout: string, stderr: string,
 *   error?: NodeJS.ErrnoException
 * } }} [opts]
 * @returns {{ label: string, value: string }[]}
 */
export function listProjects(opts = {}) {
  const { owner, runner = defaultGhRunner } = opts;
  if (typeof owner !== 'string' || owner.length === 0) return [];
  const result = runner([
    'project',
    'list',
    '--owner',
    owner,
    '--format',
    'json',
  ]);
  if (result.error || result.status !== 0) return [];
  // `gh project list --format json` emits `{ "projects": [...] }`, not a
  // bare array. Unwrap the envelope before mapping titles.
  const trimmed = (result.stdout || '').trim();
  if (trimmed.length === 0) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const projects = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.projects)
      ? parsed.projects
      : [];
  // Return `{ label, value }` choices: the menu shows the human-readable
  // title, but the resolved value is the numeric Projects V2 number that
  // the `projectNumber` question's validator (and the downstream GitHub
  // provider) require. Mapping the title into the numeric field would store
  // a non-numeric string and break project resolution.
  return projects
    .map((item) => {
      if (!item || typeof item !== 'object') return undefined;
      const number = item.number;
      if (typeof number !== 'number' || !Number.isInteger(number)) {
        return undefined;
      }
      const title =
        typeof item.title === 'string' && item.title.length > 0
          ? item.title
          : String(number);
      return { label: `${title} (#${number})`, value: String(number) };
    })
    .filter((choice) => choice !== undefined);
}
