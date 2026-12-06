import { assignLayers, detectCycle } from '../Graph.js';

/**
 * @param {Iterable<number|string>} storyIds
 * @param {Map<number|string, Array<number|string>>} [explicitDeps] storyId →
 *   blocker ids; an edge to itself or outside `storyIds` is dropped.
 * @returns {Map<number|string, number>} Map of storyId → wave index.
 */
export function computeStoryWaves(storyIds, explicitDeps) {
  const ids = new Set(storyIds);
  const storyAdjacency = new Map();
  for (const storyId of ids) {
    const blockers = (explicitDeps?.get(storyId) ?? []).filter(
      (dep) => dep !== storyId && ids.has(dep),
    );
    storyAdjacency.set(storyId, [...new Set(blockers)]);
  }

  const cycle = detectCycle(storyAdjacency);
  if (cycle) {
    throw new Error(
      `[Graph] Story-level dependency cycle detected: ${cycle.join(' → ')}. ` +
        'This usually means `depends_on` edges form a circular chain.',
    );
  }

  return assignLayers(storyAdjacency);
}
