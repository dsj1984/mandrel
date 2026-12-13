/**
 * What may leave the machine: tracked files minus the always-excluded set,
 * the scoped source selection, the secret scan and the size estimate.
 */

import fs from 'node:fs';
import path from 'node:path';

import { spawnChild } from '../child-exec.js';
import { parseRelativeImports } from '../import-graph.js';
import { globMatcher } from '../util/glob-match.js';

const MAX_FILE_BYTES = 256 * 1024;
const LOCKFILE_RE =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum)$/;

/** Share of the context window the payload may fill. */
const CONTEXT_SHARE = 0.6;

const SECRET_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
]);

/** Characters divided by four. */
export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

function git(root, args, spawn) {
  const result = spawn('git', args, { cwd: root });
  if (result.status !== 0) {
    throw new Error(
      `git ${args[0]} failed: ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result.stdout;
}

/**
 * @param {string} root
 * @param {{ spawn?: typeof spawnChild }} [opts]
 * @returns {string[]} tracked paths, sorted; nothing gitignored is among them
 */
export function listTrackedFiles(root, { spawn = spawnChild } = {}) {
  return git(root, ['ls-files', '-z'], spawn)
    .split('\0')
    .filter(Boolean)
    .sort();
}

function exclusionReason(file, isExcluded) {
  const base = path.posix.basename(file);
  if (base.startsWith('.env')) return 'env file';
  if (LOCKFILE_RE.test(base)) return 'lockfile';
  return isExcluded(file) ? '--exclude' : null;
}

function readCandidate(root, file) {
  let buffer;
  try {
    buffer = fs.readFileSync(path.join(root, file));
  } catch {
    return { reason: 'unreadable' };
  }
  if (buffer.length > MAX_FILE_BYTES) return { reason: 'over 256 KiB' };
  if (buffer.includes(0)) return { reason: 'binary (NUL byte)' };
  return { text: buffer.toString('utf8'), bytes: buffer.length };
}

/** @returns {(file: string) => boolean} whether `--exclude` covers a path */
export function excludeMatcher(exclude = []) {
  return exclude.length > 0 ? globMatcher(exclude, { dot: true }) : () => false;
}

/**
 * @param {{ root: string, tracked: string[], exclude?: string[] }} args
 * @returns {{ files: Array<{ path: string, text: string, bytes: number }>,
 *   excluded: Array<{ path: string, reason: string }> }}
 */
export function selectPayload({ root, tracked, exclude = [] }) {
  const isExcluded = excludeMatcher(exclude);
  const files = [];
  const excluded = [];
  for (const file of tracked) {
    const candidate = { reason: exclusionReason(file, isExcluded) };
    if (!candidate.reason) Object.assign(candidate, readCandidate(root, file));
    if (candidate.reason)
      excluded.push({ path: file, reason: candidate.reason });
    else
      files.push({ path: file, text: candidate.text, bytes: candidate.bytes });
  }
  return { files, excluded };
}

export const stem = (file) => path.posix.basename(file).split('.')[0];
export const isTestName = (file) => /\.(?:test|spec)\.[^./]+$/.test(file);

function importsFile(test, target) {
  const dir = path.posix.dirname(test.path);
  return parseRelativeImports(test.text).some(
    (spec) => path.posix.join(dir, spec) === target,
  );
}

function isPairedTest(candidate, target) {
  if (isTestName(candidate.path)) return stem(candidate.path) === stem(target);
  return (
    candidate.path.split('/').includes('__tests__') &&
    importsFile(candidate, target)
  );
}

// `--relative` keeps these paths relative to `root`, as `ls-files` prints
// them; without it a run below the repository top level would match nothing.
function changedSince(root, ref, spawn) {
  if (ref.startsWith('-')) throw new Error(`--since is not a git ref: ${ref}`);
  return git(
    root,
    ['diff', '--name-only', '--relative', '-z', ref, '--'],
    spawn,
  )
    .split('\0')
    .filter(Boolean);
}

/**
 * The files sent in full: those matching `--scope <glob>` or changed since
 * `--since <ref>`, plus each one's paired tests. `full` with no ref selects
 * none.
 *
 * @param {{ root: string, files: Array<{ path: string, text: string }>,
 *   scope: string, since?: string|null, spawn?: typeof spawnChild }} args
 * @returns {Array<{ path: string, text: string }>}
 */
export function selectSource({
  root,
  files,
  scope,
  since,
  spawn = spawnChild,
}) {
  const chosen = new Set();
  if (scope !== 'full') {
    const inScope = globMatcher(scope, { dot: true });
    for (const file of files) if (inScope(file.path)) chosen.add(file.path);
  }
  if (since) {
    const changed = new Set(changedSince(root, since, spawn));
    for (const file of files) if (changed.has(file.path)) chosen.add(file.path);
  }
  const targets = [...chosen];
  for (const file of files) {
    if (targets.some((target) => isPairedTest(file, target))) {
      chosen.add(file.path);
    }
  }
  return files.filter((file) => chosen.has(file.path));
}

/**
 * Scans exactly the text that would be sent. A hit names where it is, never
 * what matched.
 *
 * @param {Array<{ path: string, line: number, text: string }>} segments
 *   `line` is the source line the segment's first line came from.
 * @returns {string[]} `path:line` of each hit
 */
export function findSecrets(segments) {
  const hits = new Set();
  for (const segment of segments) {
    for (const [offset, line] of segment.text.split('\n').entries()) {
      if (SECRET_PATTERNS.some((pattern) => pattern.test(line))) {
        hits.add(`${segment.path}:${segment.line + offset}`);
      }
    }
  }
  return [...hits];
}

/** The refusal for `hits`: where each matched, never what matched. */
export function secretRefusal(hits) {
  return new Error(
    `refusing to send: a secret pattern matched at ${hits.join(', ')}. Remove the secret or --exclude the file.`,
  );
}

/** Throws when the scan finds anything; there is no override. */
export function assertNoSecrets(segments) {
  const hits = findSecrets(segments);
  if (hits.length > 0) throw secretRefusal(hits);
}

/** The most tokens one request may carry into a `contextTokens` window. */
export function contextLimit(contextTokens) {
  return Math.floor(contextTokens * CONTEXT_SHARE);
}

/** Throws, stating both numbers, when the payload passes its share. */
export function assertWithinContext(tokenEstimate, contextTokens) {
  const limit = contextLimit(contextTokens);
  if (tokenEstimate <= limit) return;
  throw new Error(
    `refusing to send: the payload is about ${tokenEstimate} tokens, over the ${limit}-token limit (60% of a ${contextTokens}-token context). Narrow --scope or add --exclude.`,
  );
}
