/**
 * The GitHub resources a cold-start bootstrap provisions: the repo, the
 * Projects V2 board and the link between them. Every runner is injected so
 * the entry script owns the `gh` binding.
 */

import { GhNotFoundError } from '../gh-exec.js';
import { Logger } from '../Logger.js';

/** Log a `GhExecError` with its gh stderr/stdout/args so it is diagnosable. */
export function logGhError(label, err) {
  Logger.error(`[Bootstrap] ${label} failed: ${err.message}`);
  if (err.stderr)
    Logger.error(`[Bootstrap]   gh stderr: ${String(err.stderr).trim()}`);
  if (err.stdout)
    Logger.error(`[Bootstrap]   gh stdout: ${String(err.stdout).trim()}`);
  if (Array.isArray(err.args)) {
    Logger.error(`[Bootstrap]   gh args: ${err.args.join(' ')}`);
  }
}

/**
 * `gh repo view` probe: false only on not-found, so a transient error never
 * triggers a spurious create. (A repo-list check mis-fires on empty accounts.)
 */
export async function repoExists(owner, repo, execImpl) {
  try {
    await execImpl({
      args: ['repo', 'view', `${owner}/${repo}`, '--json', 'name'],
    });
    return true;
  } catch (err) {
    if (err instanceof GhNotFoundError) return false;
    return true;
  }
}

/** `gh project link` the repo to the board; non-fatal and re-run-safe. */
export async function ensureProjectLinked(state, execImpl) {
  const { owner, repo } = state.answers;
  const pn = String(state.answers.projectNumber ?? '');
  if (!/^\d+$/.test(pn) || !repo) return;
  try {
    await execImpl({
      args: ['project', 'link', pn, '--owner', owner, '--repo', repo],
    });
    Logger.info(
      `[Bootstrap] Linked repo ${owner}/${repo} to Project V2 #${pn}.`,
    );
  } catch (err) {
    Logger.warn(
      `[Bootstrap] Could not link repo ${owner}/${repo} to Project V2 #${pn} (continuing): ${err.message}`,
    );
  }
}

/** Visibilities `gh repo create` accepts; each maps to a `--<v>` flag. */
export const REPO_VISIBILITIES = Object.freeze([
  'private',
  'public',
  'internal',
]);

/** `--visibility` (default `private`); `null` for an unknown value. */
export function resolveRepoVisibility(flags = {}) {
  const raw = flags.visibility;
  if (typeof raw !== 'string' || raw.length === 0) return 'private';
  const value = raw.trim().toLowerCase();
  return REPO_VISIBILITIES.includes(value) ? value : null;
}

/** Create, link as `origin`, and push the repo. Throws GhExecError. */
export async function createGithubRepo(state, execImpl) {
  const { owner, repo } = state.answers;
  const slug = `${owner}/${repo}`;
  const visibility = resolveRepoVisibility(state.flags);
  await execImpl({
    args: [
      'repo',
      'create',
      slug,
      `--${visibility}`,
      '--source',
      state.projectRoot,
      '--remote',
      'origin',
      '--push',
    ],
  });
  Logger.info(
    `[Bootstrap] Created GitHub repo ${slug} (${visibility}) and pushed.`,
  );
}

/**
 * The number of the owner's board titled `title` (case-insensitive), or
 * `null` — including on any list failure, which must not block creation.
 *
 * @param {string} owner
 * @param {string} title
 * @param {Function} execImpl the `gh-exec` runner.
 * @returns {Promise<number|null>}
 */
async function findExistingProjectNumber(owner, title, execImpl) {
  const wanted = title.trim().toLowerCase();
  if (wanted.length === 0) return null;
  let res;
  try {
    res = await execImpl({
      args: ['project', 'list', '--owner', owner, '--format', 'json'],
    });
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(res?.stdout ?? '');
  } catch {
    return null;
  }
  const projects = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.projects)
      ? parsed.projects
      : [];
  for (const item of projects) {
    if (!item || typeof item !== 'object') continue;
    if (!Number.isInteger(item.number)) continue;
    const itemTitle =
      typeof item.title === 'string' ? item.title.trim().toLowerCase() : '';
    if (itemTitle === wanted) return item.number;
  }
  return null;
}

/**
 * Resolve the typed board name to a number (adopting a same-titled board so a
 * re-run never duplicates it) and write it onto `answers.projectNumber`.
 */
export async function createGithubProject(state, execImpl) {
  const { owner } = state.answers;
  const title = String(state.answers.projectNumber);
  const existing = await findExistingProjectNumber(owner, title, execImpl);
  if (Number.isInteger(existing)) {
    state.answers.projectNumber = String(existing);
    Logger.info(
      `[Bootstrap] Reusing existing GitHub Project V2 "${title}" (#${existing}) — no duplicate created.`,
    );
    return existing;
  }
  // `--format json` (not `--json`): exec returns raw stdout to parse.
  const res = await execImpl({
    args: [
      'project',
      'create',
      '--owner',
      owner,
      '--title',
      title,
      '--format',
      'json',
    ],
  });
  let number = null;
  try {
    number = JSON.parse(res.stdout)?.number ?? null;
  } catch {
    /* fall through to the guard below */
  }
  if (!Number.isInteger(number)) {
    throw new Error(
      `gh project create returned no numeric project number (stdout: ${res.stdout?.trim() ?? ''})`,
    );
  }
  state.answers.projectNumber = String(number);
  Logger.info(`[Bootstrap] Created GitHub Project V2 "${title}" (#${number}).`);
  return number;
}
