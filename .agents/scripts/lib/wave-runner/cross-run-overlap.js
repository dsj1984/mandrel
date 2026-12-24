/**
 * Advisory report of probed Stories whose declared footprint shares a
 * concrete path with a Story another session has in flight. Never feeds
 * selection, ordering or the exit code.
 *
 * @module lib/wave-runner/cross-run-overlap
 */

import { storyFootprintPaths } from '../orchestration/resolve-stories.js';
import { currentOwner } from '../orchestration/ticket-lease.js';
import { detectCollision } from './footprint.js';
import { classifyStory, storyIdOf } from './ready-set.js';

/**
 * @param {Set<number>} inSetIds
 * @returns {Array<{id: number, files: string[], holder: string|null}>}
 */
function outsideInFlight(tickets, inSetIds) {
  const outside = [];
  for (const ticket of tickets) {
    const id = storyIdOf(ticket);
    if (id === null || inSetIds.has(id)) continue;
    if (classifyStory(ticket) !== 'executing') continue;
    outside.push({
      id,
      files: storyFootprintPaths(ticket.body, id),
      holder: currentOwner(ticket.assignees),
    });
  }
  return outside;
}

/**
 * The reservation guard's `concreteOnly` rule, so advisory and guard never
 * disagree: a glob or the UNKNOWN sentinel reports nothing.
 *
 * @param {Array<{id: number}>} probed
 * @param {Array<{id: number, holder: string|null}>} outside
 * @returns {object[]}
 */
function findCrossRunOverlaps(probed, outside) {
  const overlaps = [];
  for (const rec of probed) {
    for (const other of outside) {
      const hit = detectCollision(rec, other, { concreteOnly: true });
      if (!hit) continue;
      overlaps.push({
        id: rec.id,
        otherId: other.id,
        holder: other.holder,
        paths: hit.paths,
      });
    }
  }
  return overlaps;
}

/**
 * A failed listing reports "unavailable", never an empty list. Probed-set
 * Stories are excluded: their overlap is the ready-set guard's job.
 *
 * @param {{ tickets: object[], error?: string }} listing Every open Story.
 * @param {object[]} nodes The probed set.
 * @returns {object}
 */
export function reportCrossRunOverlaps(listing, nodes) {
  if (listing.error) {
    return {
      crossRunOverlapProbe: 'unavailable',
      crossRunOverlapProbeReason: `Could not list in-flight Stories outside this run: ${listing.error}`,
    };
  }
  const candidates = nodes.filter((node) => {
    const cls = classifyStory(node);
    return cls === 'ready' || cls === 'executing';
  });
  return {
    crossRunOverlaps: findCrossRunOverlaps(
      candidates,
      outsideInFlight(listing.tickets, new Set(nodes.map((n) => n.id))),
    ),
  };
}
