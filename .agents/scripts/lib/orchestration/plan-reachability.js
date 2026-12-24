/**
 * plan-reachability.js — the navigation check: a Story that adds a route file
 * must say who owns its menu entry. It passes by naming a `navRegistry` file
 * anywhere in its text, or when another Story in the plan names both the
 * registry and the page. Runs on the assembled Stories, before any provider
 * call. Pure, no I/O.
 */

import { DELETES } from '../story-body/body-format-lints.js';
import { serialize } from '../story-body/story-body.js';
import { globMatcher } from '../util/glob-match.js';
import { isGlobPath } from '../wave-runner/footprint.js';
import { resolveNavConfig } from './plan-navigation.js';
import { isDeclaredIn, normalizePath } from './plan-paths.js';

/** Used when `navRegistry` is unconfigured but `routeGlobs` is. */
const FALLBACK_REGISTRY_TOKENS = ['nav registry', 'navigation'];

/**
 * @typedef {Object} ReachabilityOrphan
 * @property {string} story The offending Story's slug.
 * @property {string[]} paths New route files with no navigation owner.
 */

/**
 * @typedef {Object} DraftReachabilityResult
 * @property {'skipped'|'ok'|'orphans'} status
 * @property {string[]} reasons
 * @property {ReachabilityOrphan[]} orphans
 * @property {string[]} registry The configured registry files.
 * @property {number} scanned Stories scanned (0 when skipped).
 */

function skipped(reason, registry) {
  return {
    status: 'skipped',
    reasons: [reason],
    orphans: [],
    registry,
    scanned: 0,
  };
}

/**
 * Whether text names a path as a whole: `src/nav.ts` is not named by
 * `src/nav.tsx`. A token that is not path-shaped matches as a substring.
 *
 * @param {string} text Lower-cased.
 */
function names(text, token) {
  const wanted = token.toLowerCase();
  if (!/[./]/.test(wanted)) return text.includes(wanted);
  for (let at = text.indexOf(wanted); at !== -1; ) {
    const around = `${text[at - 1] ?? ' '}${text[at + wanted.length] ?? ' '}`;
    if (!/[\w-]/.test(around)) return true;
    at = text.indexOf(wanted, at + 1);
  }
  return false;
}

/**
 * @param {{ title: string, bodyObject: object }} story
 */
function scanStory(story, { isRoute, base, registryTokens }) {
  const { changes, references } = story.bodyObject;
  const text = [story.title, serialize(story.bodyObject)]
    .join('\n')
    .toLowerCase();
  return {
    slug: story.slug,
    text,
    declared: [...changes, ...references].map((entry) => entry.path),
    newRoutes: changes
      .filter((entry) => entry.assumption !== DELETES)
      .map((entry) => normalizePath(entry.path))
      .filter((path) => !isGlobPath(path) && isRoute(path) && !base.has(path)),
    ownsNavigation: registryTokens.some((token) => names(text, token)),
  };
}

/**
 * @param {{
 *   stories: Array<{ slug: string, title: string, bodyObject: object }>,
 *   config: object,
 *   base: import('./plan-paths.js').BaseTree|null,
 * }} input The assembled Stories, and the base branch's files.
 * @returns {DraftReachabilityResult}
 */
export function evaluateDraftReachability({ stories, config, base }) {
  const { routeGlobs, navRegistry } = resolveNavConfig(config);
  if (routeGlobs.length === 0) {
    return skipped(
      'No planning.navigation.routeGlobs configured — skipped.',
      navRegistry,
    );
  }
  if (base === null) {
    return skipped('The base branch cannot be read — skipped.', navRegistry);
  }

  // `dot: true`: route trees carry dot-prefixed segments that `*` must cross.
  const isRoute = globMatcher(routeGlobs, { dot: true });
  const registryTokens =
    navRegistry.length > 0 ? navRegistry : FALLBACK_REGISTRY_TOKENS;
  const scanned = stories.map((story) =>
    scanStory(story, { isRoute, base, registryTokens }),
  );
  const owners = scanned.filter((story) => story.ownsNavigation);
  const isOwned = (page) =>
    owners.some(
      (owner) => names(owner.text, page) || isDeclaredIn(owner.declared, page),
    );

  const orphans = scanned
    .filter((story) => !story.ownsNavigation)
    .map(({ slug, newRoutes }) => ({
      story: slug,
      paths: newRoutes.filter((page) => !isOwned(page)),
    }))
    .filter((orphan) => orphan.paths.length > 0);

  return {
    status: orphans.length > 0 ? 'orphans' : 'ok',
    reasons: [
      orphans.length > 0
        ? `${orphans.length} Story(ies) add a page that no Story gives a navigation owner.`
        : `${stories.length} Story(ies) scanned — every new page has a navigation owner.`,
    ],
    orphans,
    registry: navRegistry,
    scanned: stories.length,
  };
}

/**
 * @param {DraftReachabilityResult} result A `status: 'orphans'` result.
 */
export function renderReachabilityOrphans({ orphans, registry }) {
  const owner =
    registry.length > 0 ? registry.join(' or ') : 'the navigation registry';
  return [
    '[plan-persist] SOFT FAILURE — reachability orphans (a new page with no navigation entry):',
    ...orphans.map((o) => `  - ${o.story}: ${o.paths.join(', ')}`),
    '',
    `Nothing was written to GitHub. In stories.json, make the Story that adds`,
    `the page name ${owner} and the entry it adds there, or`,
    'let one other Story in the plan name both that file and the page. A page',
    'that needs no menu entry passes too: say so in its Story, and name',
    `${owner} there. Then re-run the persist.`,
  ].join('\n');
}
