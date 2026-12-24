/**
 * What persist says about the paths a plan names, answered from one listing of
 * the base branch: a removal of an absent file is refused, a missing reference
 * or a missing path in the prose is a warning, and the declared paths that are
 * new at base are listed so that a typo is visible.
 */

import { gitSpawn } from '../git-utils.js';
import { DELETES } from '../story-body/body-format-lints.js';
import {
  parse as parseStoryBody,
  StoryBodyParseError,
} from '../story-body/story-body.js';
import { globMatcher } from '../util/glob-match.js';
import { isGlobPath } from '../wave-runner/footprint.js';
import { externalDependencyId } from './plan-persist/external-deps.js';
import { extractProsePaths } from './prose-paths.js';
import { computeStoryReachability } from './story-reachability.js';

const PROSE_FIELDS = ['goal', 'spec', 'context', 'acceptance', 'verify'];

/**
 * @typedef {object} BaseTree
 * @property {string} ref The ref that was read.
 * @property {(path: string) => boolean} has A file, a directory holding one,
 *   or a glob matching one.
 * @property {(path: string) => boolean} endsAny Whether a path at base ends
 *   with this one (`lib/x.js` for `src/lib/x.js`).
 */

export function normalizePath(path) {
  return path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/**
 * A bracket in a declared path is a route segment, so `app/[slug]/**` is also
 * tried with its brackets taken literally.
 */
function matchesGlob(glob) {
  return globMatcher([glob, glob.replace(/[[\]]/g, '\\$&')], { dot: true });
}

function parentDirs(files) {
  const dirs = new Set();
  for (const file of files) {
    for (let at = file.lastIndexOf('/'); at > 0; ) {
      const dir = file.slice(0, at);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      at = dir.lastIndexOf('/');
    }
  }
  return dirs;
}

/**
 * @param {{ ref: string, files: string[] }} listing
 * @returns {BaseTree}
 */
export function makeBaseTree({ ref, files }) {
  const paths = new Set([...files, ...parentDirs(files)]);
  const has = (raw) => {
    const path = normalizePath(raw);
    if (paths.has(path)) return true;
    return isGlobPath(path) && files.some(matchesGlob(path));
  };
  const endsAny = (raw) => {
    const suffix = `/${normalizePath(raw)}`;
    return [...paths].some((path) => path.endsWith(suffix));
  };
  return { ref, has, endsAny };
}

/**
 * The local branch, else `origin/<branch>` (a CI checkout has no local one).
 * A local branch that is only behind its remote gives way to it: on a stale
 * checkout an existing file would otherwise look new.
 */
function resolveBaseRef(baseBranch, git) {
  const resolves = (ref) =>
    git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).status === 0;
  const remote = `origin/${baseBranch}`;
  if (!resolves(remote)) return resolves(baseBranch) ? baseBranch : null;
  if (!resolves(baseBranch)) return remote;
  const behind =
    git('merge-base', '--is-ancestor', baseBranch, remote).status === 0;
  return behind ? remote : baseBranch;
}

/**
 * @param {{ baseBranch: string, cwd: string }} args
 * @returns {BaseTree|null} `null` when the base branch cannot be read.
 */
export function readBaseTree({ baseBranch, cwd }) {
  const git = (...args) => gitSpawn(cwd, ...args);
  const ref = resolveBaseRef(baseBranch, git);
  if (ref === null) return null;
  const listing = git('ls-tree', '-r', '--full-tree', '--name-only', '-z', ref);
  if (listing.status !== 0) return null;
  return makeBaseTree({
    ref,
    files: listing.stdout.split('\0').filter(Boolean),
  });
}

/**
 * Whether a declared path takes in another: itself, a directory above it, or a
 * glob matching it.
 */
function covers(declared, path) {
  if (declared === path || path.startsWith(`${declared}/`)) return true;
  return isGlobPath(declared) && matchesGlob(declared)(path);
}

/**
 * @param {string[]} declaredPaths
 */
export function isDeclaredIn(declaredPaths, path) {
  const target = normalizePath(path);
  return declaredPaths
    .map(normalizePath)
    .some((declared) => covers(declared, target) || covers(target, declared));
}

function isShortFor(declaredPaths, path) {
  return declaredPaths.some((declared) =>
    normalizePath(declared).endsWith(`/${path}`),
  );
}

/** The `changes[]` paths of a blocker Story from an earlier plan. */
function blockerPaths(ticket) {
  try {
    return parseStoryBody(ticket.body).body.changes.map((entry) => entry.path);
  } catch (err) {
    if (err instanceof StoryBodyParseError) return [];
    throw err;
  }
}

/**
 * The `changes[]` paths of every Story each Story waits for: siblings in the
 * plan, transitively, and the `#<id>` blockers any of them names.
 *
 * @param {Map<number, object>} blockers
 * @returns {(story: object) => string[]}
 */
function predecessorPaths(stories, blockers) {
  const reach = computeStoryReachability(stories);
  const bySlug = new Map(stories.map((story) => [story.slug, story]));
  return (story) => {
    const earlier = [...reach.get(story.slug)].map((slug) => bySlug.get(slug));
    const external = [story, ...earlier]
      .flatMap((s) => s.depends_on)
      .map((entry) => blockers.get(externalDependencyId(entry)))
      .filter(Boolean);
    return [
      ...earlier.flatMap((s) => s.bodyObject.changes.map((c) => c.path)),
      ...external.flatMap(blockerPaths),
    ];
  };
}

function refusedDeletes(stories, base, blockers) {
  const listedBefore = predecessorPaths(stories, blockers);
  return stories.flatMap((story) =>
    story.bodyObject.changes
      .filter(
        ({ path, assumption }) =>
          assumption === DELETES &&
          !base.has(path) &&
          !isDeclaredIn(listedBefore(story), path),
      )
      .map(
        ({ path }) =>
          `Story "${story.slug}": changes[] deletes ${path}, which is absent at ${base.ref} — fix the path, drop the entry, or depend on the Story that adds the file.`,
      ),
  );
}

function missingReferences(stories, base, changed) {
  return stories.flatMap((story) =>
    story.bodyObject.references
      .filter(({ path }) => !base.has(path) && !isDeclaredIn(changed, path))
      .map(
        ({ path }) =>
          `Story "${story.slug}": references[] names ${path}, which is absent at ${base.ref} — fix the path or drop the entry.`,
      ),
  );
}

function prosePathsOf({ bodyObject }) {
  return extractProsePaths(
    PROSE_FIELDS.flatMap((field) => bodyObject[field] ?? []).join('\n'),
  );
}

function missingProsePaths(stories, base, declared) {
  const known = (path) =>
    base.has(path) ||
    isDeclaredIn(declared, path) ||
    base.endsAny(path) ||
    isShortFor(declared, path);
  return stories.flatMap((story) =>
    prosePathsOf(story)
      .filter((path) => !known(path))
      .map(
        (path) =>
          `Story "${story.slug}" names ${path}, which is absent at ${base.ref} and which no Story in the plan changes — fix the path, or list it in changes[] if the work adds it.`,
      ),
  );
}

/**
 * @param {{
 *   stories: Array<{ slug: string, depends_on: string[], bodyObject: object }>,
 *   base: BaseTree,
 *   blockers?: Map<number, object>,
 * }} args `stories` are assembled, so every body shape reads the same;
 *   `blockers` are the open Stories the plan's `#<id>` entries name.
 * @returns {{ errors: string[], warnings: string[], newPaths: string[] }}
 */
export function checkPlanPaths({ stories, base, blockers = new Map() }) {
  const changes = stories.flatMap((story) => story.bodyObject.changes);
  const references = stories.flatMap((story) => story.bodyObject.references);
  const changed = changes.map((entry) => entry.path);
  const declared = [...changed, ...references.map((entry) => entry.path)];
  const added = changes
    .filter(({ path, assumption }) => assumption !== DELETES && !base.has(path))
    .map((entry) => entry.path);
  return {
    errors: refusedDeletes(stories, base, blockers),
    warnings: [
      ...missingReferences(stories, base, changed),
      ...missingProsePaths(stories, base, declared),
    ],
    newPaths: [...new Set(added)],
  };
}
