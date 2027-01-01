/**
 * The one builder of session titles: the event table, the rules for ids,
 * summary and length, and the `{ title, apply: true }` object every entry
 * envelope carries. `session-title.js` prints the same object for the runs
 * that have no entry script. How a title is applied:
 * runbooks/session-titles.md.
 *
 * Shape: `<glyph>[ <status>][ <ids>:][ <summary>]`. An id event's summary is
 * its first ticket's title, which the caller passes in; without one the title
 * carries the ids alone. A single Epic's id reads `Epic #<id>`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDeliveryRouting } from '../config/delivery-routing.js';
import { AGENT_LABELS } from '../label-constants.js';

export const MAX_TITLE = 60;
/** The stage each `agent::*` state is titled as. */
const STATE_EVENTS = Object.freeze({
  [AGENT_LABELS.REVIEW_SPEC]: 'plan-ticket',
  [AGENT_LABELS.READY]: 'planned',
  [AGENT_LABELS.EXECUTING]: 'deliver',
  [AGENT_LABELS.CLOSING]: 'landing',
  [AGENT_LABELS.DONE]: 'delivered',
  [AGENT_LABELS.BLOCKED]: 'blocked',
});
const LOOKUP_TIMEOUT_MS = 3000;
const STATE_FILE = 'session-title.json';

/**
 * event → glyph, status noun (null: the glyph alone names the stage), and the
 * one input it takes (null: none). The ticket lifecycle fills the circle:
 * ○ ◔ ◑ ◕ ●, with ⊗ for blocked.
 */
export const TITLE_EVENTS = Object.freeze({
  'plan-seed': { glyph: '○', status: null, input: 'summary' },
  'plan-ticket': { glyph: '○', status: null, input: 'ids' },
  planned: { glyph: '◔', status: null, input: 'ids' },
  deliver: { glyph: '◑', status: null, input: 'ids' },
  'deliver-prompt': { glyph: '◑', status: null, input: 'summary' },
  landing: { glyph: '◕', status: null, input: 'ids' },
  delivered: { glyph: '●', status: null, input: 'ids' },
  blocked: { glyph: '⊗', status: null, input: 'ids' },
  orchestrate: { glyph: '◑', status: 'Orchestrating', input: null },
  audit: { glyph: '◑', status: 'Audit', input: 'lens' },
  audited: { glyph: '●', status: 'Audit', input: 'lens' },
  qa: { glyph: '◑', status: 'QA', input: 'summary' },
  'qa-done': { glyph: '●', status: 'QA', input: 'summary' },
});

function formatIds(ids, epic) {
  if (epic && ids.length === 1) return `Epic #${ids[0]}`;
  if (ids.length <= 3) return ids.map((id) => `#${id}`).join(' ');
  const nums = ids.map(Number);
  return `#${Math.min(...nums)}–#${Math.max(...nums)} (${ids.length})`;
}

/** One line of text: control characters stripped, whitespace collapsed. */
export function collapseText(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ +/g, ' ')
    .trim();
}

/**
 * Reduce a ticket title to its subject: no Conventional-Commit prefix and no
 * trailing issue reference.
 */
function normaliseTicketTitle(raw) {
  if (typeof raw !== 'string') return '';
  return collapseText(raw)
    .replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '')
    .replace(/\s*\((refs\s+)?#\d+\)$/i, '')
    .trim();
}

/**
 * Cut text to the budget at a word boundary with `…`; '' when not one word
 * fits.
 */
function trimToWords(text, budget) {
  if ([...text].length <= budget) return text;
  const words = text.split(' ');
  while (words.length > 1) {
    words.pop();
    const candidate = `${words.join(' ')}…`;
    if ([...candidate].length <= budget) return candidate;
  }
  return '';
}

/**
 * Fit the summary into what the head and id group leave of MAX_TITLE. The id
 * group leads so a sidebar cutting the title on the right keeps it; its colon
 * appears only when a summary follows.
 */
function fit(head, idGroup, summary) {
  const lead = [head, idGroup].filter(Boolean).join(' ');
  const colon = idGroup ? ':' : '';
  const text = trimToWords(
    summary,
    MAX_TITLE - [...lead].length - colon.length - 1,
  );
  return text ? `${lead}${colon} ${text}` : lead;
}

/** An id event keeps its ids whatever its summary holds. */
function idsTitle(head, { ids, ticketTitle, epic }) {
  return fit(head, formatIds(ids, epic), normaliseTicketTitle(ticketTitle));
}

/** A summary or lens event with no words has nothing to say. */
function textTitle(head, { text }) {
  const summary = collapseText(text);
  return summary ? fit(head, '', summary) : null;
}

function buildTitle(event, given) {
  const { glyph, status, input } = TITLE_EVENTS[event];
  const head = [glyph, status].filter(Boolean).join(' ');
  if (!input) return head;
  return input === 'ids' ? idsTitle(head, given) : textTitle(head, given);
}

/**
 * The title object for one stage. `text` is a summary or lens event's words,
 * `ticketTitle` the raw title of the first id's ticket, `epic` whether that
 * ticket is an Epic.
 *
 * @param {object|null|undefined} config
 * @param {keyof typeof TITLE_EVENTS} event
 * @param {{ ids?: Array<number|string>, ticketTitle?: string|null, epic?: boolean, text?: string }} [given]
 * @returns {{ title: string, apply: true } | null} null when
 *   `delivery.routing.sessionTitles` is false, or a text event has no text
 */
export function stageTitle(config, event, given = {}) {
  if (!getDeliveryRouting(config).sessionTitles) return null;
  const title = buildTitle(event, given);
  return title && { title, apply: true };
}

/**
 * The title of a ticket that just moved to `state`.
 *
 * @param {string} state an `agent::*` label; any other has no title
 * @param {{ id: number, ticketTitle?: string|null }} ticket
 */
export function stateTitle(config, state, { id, ticketTitle }) {
  const event = STATE_EVENTS[state];
  return event ? stageTitle(config, event, { ids: [id], ticketTitle }) : null;
}

/**
 * Bound a ticket read: any failure or a timeout yields null, so the
 * title falls back to the ids alone and never holds up its script.
 *
 * @template T
 * @param {() => Promise<T>} lookup
 * @returns {Promise<T|null>}
 */
export async function boundedLookup(lookup, timeoutMs = LOOKUP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([lookup().catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {(p: string, enc: string) => string} readFileFn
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
 * @param {{ ids: number[], handoffIds: number[], paused: boolean, lastTitle: string | null }} run
 */
function pickEvent(tick, { ids, handoffIds, paused, lastTitle }) {
  if (tick.epilogueDue === true) return 'delivered';
  if (paused && (tick.blocked ?? []).length > 0) return 'blocked';
  if (ids.length === 1 && handoffIds.length > 0) return 'landing';
  return lastTitle === 'blocked' ? 'deliver' : null;
}

/**
 * The title a deliver-run beat carries, only on a stage change: delivered while
 * it holds, blocked while the whole run is paused on a block, landing on the beat a one-Story run hands back its
 * close, and deliver on the first beat after that pause. Every other beat
 * renames nothing.
 *
 * The last emitted event lives beside the run ledger, read only to spot the
 * block clearing; a missing or unreadable file reads as no prior title.
 *
 * A run started from one Epic passes it as `epic`, and every title names it.
 *
 * @param {{ config?: object | null, runTempDir: string, tick: { epilogueDue?: boolean, blocked?: number[] }, ids: number[], handoffIds: number[], paused: boolean, titleById: Map<number, string>, epic?: { id: number, title: string|null }|null }} run
 * @param {{ readFileFn?: (p: string, enc: string) => string, writeFileFn?: (p: string, c: string, enc: string) => void }} [deps]
 * @returns {{ title: string, apply: true } | null} null when the stage is unchanged or titles are off
 */
export function nextRunTitle(
  { config, runTempDir, tick, ids, handoffIds, paused, titleById, epic },
  { readFileFn = fs.readFileSync, writeFileFn = fs.writeFileSync } = {},
) {
  const statePath = path.join(runTempDir, STATE_FILE);
  const lastTitle = readLastTitle(statePath, readFileFn);
  const event =
    getDeliveryRouting(config).sessionTitles &&
    pickEvent(tick, { ids, handoffIds, paused, lastTitle });
  if (!event) return null;
  writeFileFn(statePath, `${JSON.stringify({ lastTitle: event })}\n`, 'utf8');
  if (epic) {
    return stageTitle(config, event, {
      ids: [epic.id],
      ticketTitle: epic.title,
      epic: true,
    });
  }
  const titled = event === 'blocked' ? tick.blocked : ids;
  return stageTitle(config, event, {
    ids: titled,
    ticketTitle: titleById.get(titled[0]),
  });
}
