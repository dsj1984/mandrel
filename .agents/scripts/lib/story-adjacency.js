/**
 * The single Story-records → `Map<storyId, number[]>` adjacency builder for
 * the `lib/Graph.js` kernel.
 *
 * @module lib/story-adjacency
 */

import { parseBlockedBy } from './dependency-parser.js';

/**
 * Self-edges and non-integer ids are dropped. An edge to an id absent from the
 * input is kept: it reads as not yet done and withholds the dependent.
 *
 * @param {Array<{id?: number|string, number?: number, body?: string,
 *   dependencies?: Array<number|string>, dependsOn?: Array<number|string>}>} stories
 * @returns {Map<number, number[]>}
 */
export function buildStoryAdjacency(stories) {
  const records = Array.isArray(stories) ? stories : [];
  const adjacency = new Map();
  for (const s of records) {
    const id = Number(s?.id ?? s?.number);
    const fromBody = parseBlockedBy(s?.body ?? '');
    const fromField = Array.isArray(s?.dependencies)
      ? s.dependencies.map(Number)
      : Array.isArray(s?.dependsOn)
        ? s.dependsOn.map(Number)
        : [];
    const merged = [...new Set([...fromBody, ...fromField])]
      .map(Number)
      .filter((dep) => Number.isInteger(dep) && dep !== id);
    adjacency.set(id, merged);
  }
  return adjacency;
}
