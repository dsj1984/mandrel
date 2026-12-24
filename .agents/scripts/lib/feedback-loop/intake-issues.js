/**
 * The GitHub requests behind CI-gap filing and planning's feedback read, sent
 * through `gh-exec.js`. Nothing here throws: a failed request is an `error`.
 * `spawnImpl` and `limiter` are test seams.
 */

import { describeGhFailure, exec, GhExecTimeoutError } from '../gh-exec.js';
import { LABEL_COLORS } from '../label-constants.js';

const REQUEST_TIMEOUT_MS = 30_000;

const FRICTION_LABEL_PREFIX = 'friction::';

/** A timeout's own message repeats the whole argv, issue body included. */
function describeFailure(err) {
  if (err instanceof GhExecTimeoutError) {
    return `no answer within ${err.timeoutMs}ms`;
  }
  return describeGhFailure(err);
}

/**
 * @param {string[]} args
 * @param {{ spawnImpl?: Function, limiter?: object }} [seams]
 * @returns {Promise<{ output: unknown, error: string|null, stderr: string }>}
 *   `output` is `exec`'s: parsed JSON for a `--json` call, else its envelope.
 */
export async function requestGh(args, { spawnImpl, limiter } = {}) {
  const request = { args, timeoutMs: REQUEST_TIMEOUT_MS, spawnImpl, limiter };
  try {
    return { output: await exec(request), error: null, stderr: '' };
  } catch (err) {
    const stderr = String(err.stderr ?? '');
    return { output: null, error: describeFailure(err), stderr };
  }
}

/** @returns {Promise<{ url: string|null, error: string|null }>} one is `null`. */
async function writeIssue(verb, args, seams) {
  const { output, error } = await requestGh(['issue', verb, ...args], seams);
  if (error) return { url: null, error: `gh issue ${verb} failed: ${error}` };
  return { url: output.stdout.trim(), error: null };
}

/**
 * `gh issue create` fails outright on an unknown label, so mint them first
 * with {@link ensureIssueLabels}.
 */
export function createIssue({ owner, repo, title, body, labels, ...seams }) {
  const args = ['--repo', `${owner}/${repo}`, '--title', title, '--body', body];
  for (const label of labels) args.push('--label', label);
  return writeIssue('create', args, seams);
}

/** Replaces the body only: labels, title and state are the operator's. */
export function updateIssue({ owner, repo, number, body, ...seams }) {
  const args = [String(number), '--repo', `${owner}/${repo}`, '--body', body];
  return writeIssue('edit', args, seams);
}

/** Only `meta::*` and `friction::<class>` labels reach this path. */
function describeMintedLabel(name) {
  if (name.startsWith(FRICTION_LABEL_PREFIX)) {
    return {
      color: LABEL_COLORS.FRICTION,
      description: `Recurring friction category "${name.slice(FRICTION_LABEL_PREFIX.length)}" (minted by the feedback loop)`,
    };
  }
  return {
    color: LABEL_COLORS.META,
    description: 'Feedback-loop routing axis (minted by the feedback loop)',
  };
}

async function mintLabel(name, slug, seams) {
  const { color, description } = describeMintedLabel(name);
  const { error, stderr } = await requestGh(
    [
      'label',
      'create',
      name,
      '--repo',
      slug,
      '--color',
      color.replace(/^#/, ''),
      '--description',
      description,
    ],
    seams,
  );
  // A concurrent mint between list and create is success.
  if (!error || /label\b[\s\S]*?already exists/i.test(stderr)) return null;
  return `gh label create "${name}" in ${slug} failed: ${error}`;
}

/**
 * Create the labels the repository does not have. An unreadable label list
 * mints nothing, and the caller still attempts the filing.
 *
 * @returns {Promise<string[]>} One message per failed request.
 */
export async function ensureIssueLabels({ owner, repo, labels, ...seams }) {
  const slug = `${owner}/${repo}`;
  const { output, error } = await requestGh(
    ['label', 'list', '--repo', slug, '--limit', '500', '--json', 'name'],
    seams,
  );
  if (!Array.isArray(output)) {
    return [`gh label list ${slug} failed: ${error ?? 'not a list'}`];
  }
  const known = new Set(output.map((row) => row?.name));
  const failures = [];
  for (const name of labels.filter((label) => !known.has(label))) {
    const failure = await mintLabel(name, slug, seams);
    if (failure) failures.push(failure);
  }
  return failures;
}

/** @param {string} url @returns {number|null} */
export function issueNumberFromUrl(url) {
  const match = /(\d+)\s*$/.exec(url);
  return match ? Number(match[1]) : null;
}
