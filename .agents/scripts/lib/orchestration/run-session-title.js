/**
 * The session-title command a deliver-run beat hands back, emitted on a stage
 * transition only: delivered and blocked repeat while they hold; landing (a
 * one-Story run handing back its close) and deliver (the first beat after a
 * block clears) are emitted once, so an unchanged stage renames nothing.
 *
 * The last emitted event lives beside the run ledger; a missing or unreadable
 * file reads as no prior title.
 */

import fs from 'node:fs';
import path from 'node:path';

const STATE_FILE = 'session-title.json';
const REPEATING = new Set(['delivered', 'blocked']);

/**
 * @param {string} statePath
 * @param {(p: string, enc: string) => string} readFileFn
 * @returns {string | null}
 */
function readLastTitle(statePath, readFileFn) {
  try {
    const { lastTitle } = JSON.parse(readFileFn(statePath, 'utf8'));
    return typeof lastTitle === 'string' ? lastTitle : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ epilogueDue?: boolean, blocked?: number[] }} tick
 * @param {{ ids: number[], handoffIds: number[], lastTitle: string | null }} run
 * @returns {string | null}
 */
function pickEvent(tick, { ids, handoffIds, lastTitle }) {
  if (tick.epilogueDue === true) return 'delivered';
  if ((tick.blocked ?? []).length > 0) return 'blocked';
  if (ids.length === 1 && handoffIds.length > 0) return 'landing';
  return lastTitle === 'blocked' ? 'deliver' : null;
}

/**
 * @param {{ runTempDir: string, tick: { epilogueDue?: boolean, blocked?: number[] }, ids: number[], handoffIds: number[] }} run
 * @param {{ readFileFn?: (p: string, enc: string) => string, writeFileFn?: (p: string, c: string, enc: string) => void }} [deps]
 * @returns {string | null} the session-title.js command, or null when the stage is unchanged
 */
export function nextRunTitle(
  { runTempDir, tick, ids, handoffIds },
  { readFileFn = fs.readFileSync, writeFileFn = fs.writeFileSync } = {},
) {
  const statePath = path.join(runTempDir, STATE_FILE);
  const lastTitle = readLastTitle(statePath, readFileFn);
  const event = pickEvent(tick, { ids, handoffIds, lastTitle });
  if (!event || (event === lastTitle && !REPEATING.has(event))) return null;
  writeFileFn(statePath, `${JSON.stringify({ lastTitle: event })}\n`, 'utf8');
  const titleIds = event === 'blocked' ? tick.blocked : ids;
  return `node .agents/scripts/session-title.js --event ${event} --ids ${titleIds.join(',')}`;
}
