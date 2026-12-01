// Generated files reach the reviewer as a stub; their own --check gates hold them.

import nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { getPaths, getQuality, resolveConfig } from '../../config-resolver.js';
import { clip } from './claude-verdict.js';

const PACKAGE_NAME = 'mandrel';
const LOCAL_ZONE_DIR = 'local';
const LOCAL_OVERRIDE_RE = /\.local\.[^.]+$/;
const ROOT_BASELINE_RE = /^baselines\/[^/]+\.json$/;
const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
]);

export function diffSections(diff) {
  return diff.split(/(?=^diff --git )/m);
}

export function sectionPath(section) {
  return /^diff --git a\/.+? b\/(.+)$/m.exec(section)?.[1] ?? null;
}

export function generatedPaths(paths, { cwd, gitSpawnFn }) {
  const generated = new Set();
  if (paths.length === 0) return generated;
  const result = gitSpawnFn(
    cwd,
    'check-attr',
    '-z',
    'linguist-generated',
    '--',
    ...paths,
  );
  if (result?.status !== 0) return generated;
  const fields = String(result.stdout ?? '').split('\0');
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'true' || fields[i + 2] === 'set') {
      generated.add(fields[i]);
    }
  }
  return generated;
}

const relPath = (p) => path.posix.normalize(p.replace(/\\/g, '/'));

function attempt(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** `null` when not installed, or when it is the project itself (a link). */
function installedPayloadDir(root) {
  const requireFrom = createRequire(path.join(root, 'noop.js'));
  const pkgRoot = path.dirname(
    requireFrom.resolve(`${PACKAGE_NAME}/package.json`),
  );
  const real = (p) => nodeFs.realpathSync.native(p);
  if (real(pkgRoot) === real(root)) return null;
  return path.join(pkgRoot, '.agents');
}

/** Each lookup fails on its own, leaving only its own class reviewed whole. */
function stubContext(cwd) {
  const root = path.resolve(cwd);
  const config = attempt(() => resolveConfig({ cwd: root }), null);
  const baselinePaths = attempt(
    () =>
      new Set(
        Object.values(getQuality(config).gates ?? {})
          .map((gate) => gate?.baselinePath)
          .filter((p) => typeof p === 'string' && p.length > 0)
          .map(relPath),
      ),
    new Set(),
  );
  const agentRoot = attempt(
    () => relPath(getPaths(config).agentRoot).replace(/\/$/, ''),
    null,
  );
  return {
    baselinePaths,
    agentRoot,
    payloadDir: () => attempt(() => installedPayloadDir(root), null),
  };
}

function isDerivedFile(file, { baselinePaths }) {
  const base = path.posix.basename(file);
  return (
    ROOT_BASELINE_RE.test(file) ||
    baselinePaths.has(relPath(file)) ||
    LOCKFILES.has(base) ||
    base.endsWith('.lock')
  );
}

/** The payload-relative path, or `null` for a consumer-authored file. */
function payloadRelative(file, agentRoot) {
  if (!agentRoot || !file.startsWith(`${agentRoot}/`)) return null;
  const rel = file.slice(agentRoot.length + 1);
  if (rel.split('/')[0] === LOCAL_ZONE_DIR) return null;
  if (LOCAL_OVERRIDE_RE.test(path.posix.basename(rel))) return null;
  return rel;
}

function headBlobs(files, { cwd, gitSpawnFn, headRef }) {
  const args = ['ls-tree', '--full-tree', '-z', headRef, '--', ...files];
  const tree = gitSpawnFn(cwd, ...args);
  if (tree?.status !== 0) return null;
  const blobs = new Map();
  for (const entry of String(tree.stdout ?? '').split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (m) blobs.set(m[2], m[1]);
  }
  return blobs;
}

const isFile = (p) => attempt(() => nodeFs.statSync(p).isFile(), false);

/** Files whose head blob equals their payload source's. */
function sameBlobs(pairs, blobs, { cwd, gitSpawnFn }) {
  if (pairs.length === 0) return [];
  const sources = pairs.map(([, source]) => source);
  const hashed = gitSpawnFn(
    cwd,
    'hash-object',
    '--no-filters',
    '--',
    ...sources,
  );
  if (hashed?.status !== 0) return [];
  const shas = String(hashed.stdout ?? '')
    .trim()
    .split('\n');
  return pairs
    .filter(([file], i) => shas[i] === blobs.get(file))
    .map(([f]) => f);
}

/**
 * Proof by blob identity at `headRef`, never the working tree: equal to the
 * installed payload file, or deleted at head and absent from the payload.
 */
function payloadCopies(files, context, deps) {
  const candidates = files
    .map((file) => [file, payloadRelative(file, context.agentRoot)])
    .filter(([, rel]) => rel !== null);
  const payloadDir =
    candidates.length > 0 && deps.headRef && context.payloadDir();
  if (!payloadDir) return [];
  const blobs = headBlobs(
    candidates.map(([file]) => file),
    deps,
  );
  if (!blobs) return [];
  const shipped = candidates
    .map(([file, rel]) => [file, path.join(payloadDir, rel)])
    .filter(([, source]) => isFile(source));
  const shippedFiles = new Set(shipped.map(([file]) => file));
  const deleted = candidates
    .map(([file]) => file)
    .filter((file) => !blobs.has(file) && !shippedFiles.has(file));
  const present = shipped.filter(([file]) => blobs.has(file));
  return [...deleted, ...sameBlobs(present, blobs, deps)];
}

/**
 * The one stub predicate the reviewer's diff and the review identity share:
 * `linguist-generated`, baselines, lockfiles, and unmodified agentRoot
 * payload files.
 *
 * @param {string[]} paths
 * @param {{ cwd: string, gitSpawnFn: Function, headRef?: string,
 *   readContext?: typeof stubContext }} deps
 * @returns {Set<string>}
 */
export function stubbedPaths(paths, deps) {
  const stubbed = generatedPaths(paths, deps);
  if (paths.length === 0) return stubbed;
  const context = (deps.readContext ?? stubContext)(deps.cwd);
  for (const file of paths) {
    if (isDerivedFile(file, context)) stubbed.add(file);
  }
  const rest = paths.filter((file) => !stubbed.has(file));
  for (const file of attempt(() => payloadCopies(rest, context, deps), [])) {
    stubbed.add(file);
  }
  return stubbed;
}

/** A failed lookup leaves that class's files whole. */
function omitGeneratedFiles(diff, deps) {
  const sections = diffSections(diff);
  const generated = stubbedPaths(
    sections.map(sectionPath).filter(Boolean),
    deps,
  );
  if (generated.size === 0) return { text: diff, omitted: [] };
  const omitted = [];
  const text = sections
    .map((section) => {
      const file = sectionPath(section);
      if (!file || !generated.has(file)) return section;
      omitted.push(file);
      return `diff --git a/${file} b/${file}\n[generated file: changed, content omitted from review]\n`;
    })
    .join('');
  return { text, omitted };
}

/**
 * @returns {{ reason: string } | { text: string }}
 */
export function readDiff(gitSpawnFn, { baseRef, headRef }, cwd) {
  const range = `${baseRef}...${headRef}`;
  const diff = gitSpawnFn(cwd, 'diff', '--no-color', range);
  if (diff.status === 0)
    return omitGeneratedFiles(diff.stdout, { cwd, gitSpawnFn, headRef });
  return {
    reason: `git diff ${range} failed: ${clip(diff.stderr) || '<no output>'}`,
  };
}
