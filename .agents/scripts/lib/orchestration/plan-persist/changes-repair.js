/**
 * Repair-before-judging for the path lists: a note written beside a path in
 * `changes[]` / `references[]` (`src/app.js (new)`, `src/app.js — adds a route`)
 * is dropped and reported. Works on the structured arrays and on a serialized
 * body's sections. A plain path is not a repair, and an unknown label or prose
 * is left for the validator to refuse.
 */

import {
  DELETES,
  matchBarePathToken,
  readPathLabel,
} from '../../story-body/body-format-lints.js';
import { parsePathEntry } from '../../story-body/story-body.js';

const FIELD_BY_HEADING = [
  { heading: /^#{2,3}\s+Changes\s*$/i, field: 'changes' },
  { heading: /^#{2,3}\s+References\s*$/i, field: 'references' },
];

const ANY_HEADING_RE = /^#{1,6}\s+\S/;

const LIST_MARKER_RE = /^(\s*[-*]\s+)/;

/** The space is required: `app/(group)` is a route segment, not a note. */
const TRAILING_PARENTHETICAL_RE = /\s+\([^)]*\)\s*$/;

/**
 * @typedef {import('../../story-body/story-body.js').PathEntry} PathEntry
 */

function stripParenthetical(raw) {
  return raw.replace(TRAILING_PARENTHETICAL_RE, '').trim();
}

/**
 * The label in the text after the dash. A sentence is a note, unless it opens
 * with `deletes`: the note goes, the removal stays.
 *
 * @returns {'deletes'|null|undefined} `undefined` for an unknown single word.
 */
function labelFromTail(tail) {
  if (tail === '') return null;
  const [first, ...rest] = tail.split(/\s+/);
  const label = readPathLabel(first.replace(/[^\w-]+$/, ''));
  return rest.length > 0 ? (label ?? null) : label;
}

/**
 * @param {string} raw
 * @returns {PathEntry|null}
 */
function salvageString(raw) {
  const [head, ...tail] = raw.trim().replace(LIST_MARKER_RE, '').split('—');
  // Twice: the note sits inside or outside the quotes.
  const quoted = stripParenthetical(head.trim());
  const path = matchBarePathToken(
    stripParenthetical(quoted.replace(/^[`'"]+/, '').replace(/[`'"]+$/, '')),
  );
  const assumption = labelFromTail(tail.join('—').trim());
  return path === null || assumption === undefined
    ? null
    : { path, assumption };
}

/**
 * @returns {PathEntry|null}
 */
function salvageObject(item) {
  if (typeof item?.path !== 'string') return null;
  const path = stripParenthetical(item.path);
  const assumption = readPathLabel(item.assumption);
  return path === '' || assumption === undefined ? null : { path, assumption };
}

function tryParse(item) {
  try {
    return parsePathEntry(item);
  } catch {
    return null;
  }
}

/** An entry may be an object written as inline JSON. */
function readInlineJson(item) {
  if (typeof item !== 'string' || !item.trim().startsWith('{')) return item;
  try {
    return JSON.parse(item);
  } catch {
    return null;
  }
}

/**
 * `null` when the item already reads as what it would be repaired to, or
 * cannot be repaired.
 *
 * @param {unknown} raw
 * @returns {PathEntry|null}
 */
function repairItem(raw) {
  const item = readInlineJson(raw);
  const salvaged =
    typeof item === 'string' ? salvageString(item) : salvageObject(item);
  if (salvaged === null) return null;
  const parsed = tryParse(item);
  const clean =
    parsed?.path === salvaged.path && parsed.assumption === salvaged.assumption;
  return clean ? null : salvaged;
}

function renderEntry({ path, assumption }) {
  return assumption === DELETES ? `\`${path}\` — ${DELETES}` : `\`${path}\``;
}

/**
 * @returns {{ line: string, from: string, entry: PathEntry }|null}
 */
function repairLine(line) {
  const marker = line.match(LIST_MARKER_RE)?.[1];
  if (!marker) return null;
  const content = line.slice(marker.length).trim();
  const entry = repairItem(content);
  if (entry === null) return null;
  return { line: `${marker}${renderEntry(entry)}`, from: content, entry };
}

/**
 * Touches only the two path sections; the rest stays byte-identical.
 *
 * @returns {{ body: string, repairs: object[] }}
 */
function repairSerializedBody(body) {
  const lines = body.split('\n');
  const repairs = [];
  let field = null;
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    if (ANY_HEADING_RE.test(text) || text.startsWith('---')) {
      field = FIELD_BY_HEADING.find((f) => f.heading.test(text))?.field ?? null;
      continue;
    }
    const repaired = field === null ? null : repairLine(line);
    if (repaired === null) continue;
    lines[i] = repaired.line;
    repairs.push({ field, from: repaired.from, ...repaired.entry });
  }
  return { body: lines.join('\n'), repairs };
}

/**
 * The body's own array when it has one, else the top-level field.
 *
 * @param {'changes'|'references'} field
 */
function structuredList(ticket, field) {
  const own = ticket.body?.[field];
  if (Array.isArray(own)) return own;
  return Array.isArray(ticket[field]) ? ticket[field] : [];
}

function repairList(list, field) {
  const repairs = [];
  for (const [i, item] of list.entries()) {
    const entry = repairItem(item);
    if (entry === null) continue;
    list[i] = entry;
    const from = typeof item === 'string' ? item : item.path;
    repairs.push({ field, from, ...entry });
  }
  return repairs;
}

function repairTicket(ticket) {
  if (typeof ticket.body === 'string') {
    const { body, repairs } = repairSerializedBody(ticket.body);
    if (repairs.length > 0) ticket.body = body;
    return repairs;
  }
  return FIELD_BY_HEADING.flatMap(({ field }) =>
    repairList(structuredList(ticket, field), field),
  );
}

/**
 * @param {{ slug: string, field: string, from: string } & PathEntry} repair
 */
export function renderChangeRepair({ slug, field, from, ...entry }) {
  return `Story "${slug}": ${field}[] entry "${from}" repaired to ${renderEntry(entry)} — write the path alone, with no note beside it.`;
}

/**
 * Mutates `tickets` in place — persist threads this same array on to
 * assembly.
 *
 * @returns {Array<{ slug: string, field: string, from: string } & PathEntry>}
 */
export function repairChangeEntries(tickets) {
  const repairs = [];
  for (const ticket of Array.isArray(tickets) ? tickets : []) {
    if (!ticket || ticket.type !== 'story') continue;
    const slug = ticket.slug ?? ticket.title ?? '<unknown>';
    for (const repair of repairTicket(ticket))
      repairs.push({ slug, ...repair });
  }
  return repairs;
}
