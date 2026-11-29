/**
 * Plan-persist rendering: the posted Story body and the `created[]` receipts
 * for dry-run and adopted Stories.
 */

import { carryProvenanceFooters } from '../../findings/route-finding.js';
import { serialize as serializeStoryBody } from '../../story-body/story-body.js';
import { isExternalDependencyRef } from './external-deps.js';
import { planFingerprintMarker } from './story-identity.js';

/**
 * The posted body: sibling slugs resolved to issue ids, plus the fingerprint
 * marker.
 *
 * @param {object} story
 * @param {Map<string, number>} idBySlug
 * @returns {string}
 */
export function renderStoryBodyForCreate(story, idBySlug) {
  const dependencyRefs = story.depends_on.map((slug) =>
    isExternalDependencyRef(slug) ? slug.trim() : `#${idBySlug.get(slug)}`,
  );
  let base = story.body;
  if (dependencyRefs.length > 0) {
    // `bodyObject` never held the provenance footers (they were appended to
    // the body string), so re-serializing drops them unless re-carried.
    // `from: story.body`, not the seed, keeps this Story's attributed
    // identities; the carry is idempotent.
    const reserialized = serializeStoryBody(
      { ...story.bodyObject, depends_on: dependencyRefs },
      { includeFooter: true },
    );
    base = carryProvenanceFooters({
      from: story.body,
      into: reserialized,
    }).body;
  }
  return `${base}\n\n${planFingerprintMarker(story.fingerprint)}`;
}

/**
 * Dry-run receipts: placeholder ids, or the source's id for a rewrite.
 *
 * @param {object[]} list
 * @param {{ id: number }|null} rewriting
 * @returns {object[]}
 */
export function dryRunEntries(list, rewriting) {
  if (rewriting) {
    return list.map((s) => ({
      slug: s.slug,
      id: rewriting.id,
      title: s.title,
      url: undefined,
      adopted: false,
      rewritten: true,
    }));
  }
  return list.map((s, i) => ({
    slug: s.slug,
    id: -(i + 1),
    title: s.title,
    url: undefined,
    adopted: false,
  }));
}

/**
 * A resumed Story; when it is the rewrite target, the source already carries
 * this Story, so it stays `rewritten`.
 *
 * @param {{ slug: string, title: string }} story
 * @param {{ id: number, url?: string }} already
 * @param {{ id: number }|null} rewriting
 * @returns {object}
 */
export function adoptedEntry(story, already, rewriting) {
  const entry = {
    slug: story.slug,
    id: already.id,
    title: story.title,
    url: already.url,
    adopted: true,
  };
  if (already.id === rewriting?.id) entry.rewritten = true;
  return entry;
}
