/**
 * The one builder of the session-title.js commands entry envelopes carry:
 * `stageTitle` for an entry script's own stage, `nextRunTitle` for a
 * deliver-run beat. Both are null when `delivery.routing.sessionTitles` is
 * false.
 *
 * A deliver-run beat hands back a command only on a stage change:
 * delivered and blocked while they hold, landing on the beat a one-Story run
 * hands back its close, and deliver on the first beat after a block clears.
 * Every other beat renames nothing.
 *
 * The last emitted event lives beside the run ledger, read only to spot the
 * block clearing; a missing or unreadable file reads as no prior title.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDeliveryRouting } from '../config/delivery-routing.js';

const STATE_FILE = 'session-title.json';
const SUMMARY_WORDS = 6;

/**
 * Only letters, digits, spaces and `_.-` survive, so the summary is inert
 * inside the double quotes the agent's shell sees; no word may open with
 * punctuation, so the summary never parses as a flag.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function shellSafeSummary(raw) {
  return String(raw ?? '')
    .replace(/[^\p{L}\p{N} _.-]+/gu, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/^[-_.]+/, ''))
    .filter(Boolean)
    .slice(0, SUMMARY_WORDS)
    .join(' ');
}

/**
 * @param {string} event
 * @param {{ ids?: Array<number|string>, summary?: string }} [input]
 * @returns {string | null} null when a summary event has no usable words
 */
function titleCommand(event, { ids, summary } = {}) {
  const base = `node .agents/scripts/session-title.js --event ${event}`;
  if (ids) return `${base} --ids ${ids.join(',')}`;
  if (summary === undefined) return base;
  const words = shellSafeSummary(summary);
  return words ? `${base} --summary "${words}"` : null;
}

/**
 * The session-title.js command an entry envelope carries for its stage.
 *
 * @param {object | null | undefined} config resolved config
 * @param {string} event
 * @param {{ ids?: Array<number|string>, summary?: string }} [input]
 * @returns {string | null} null when `delivery.routing.sessionTitles` is false
 */
export function stageTitle(config, event, input) {
  if (!getDeliveryRouting(config).sessionTitles) return null;
  return titleCommand(event, input);
}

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
 * @param {{ config?: object | null, runTempDir: string, tick: { epilogueDue?: boolean, blocked?: number[] }, ids: number[], handoffIds: number[] }} run
 * @param {{ readFileFn?: (p: string, enc: string) => string, writeFileFn?: (p: string, c: string, enc: string) => void }} [deps]
 * @returns {string | null} the session-title.js command, or null when the stage is unchanged or titles are off
 */
export function nextRunTitle(
  { config, runTempDir, tick, ids, handoffIds },
  { readFileFn = fs.readFileSync, writeFileFn = fs.writeFileSync } = {},
) {
  const statePath = path.join(runTempDir, STATE_FILE);
  const lastTitle = readLastTitle(statePath, readFileFn);
  const event =
    getDeliveryRouting(config).sessionTitles &&
    pickEvent(tick, { ids, handoffIds, lastTitle });
  if (!event) return null;
  writeFileFn(statePath, `${JSON.stringify({ lastTitle: event })}\n`, 'utf8');
  return titleCommand(event, {
    ids: event === 'blocked' ? tick.blocked : ids,
  });
}
