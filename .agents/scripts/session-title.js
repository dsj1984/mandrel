#!/usr/bin/env node

/**
 * The one place a session title is built. Workflows cite it with an event and
 * apply the printed title through the host (runbooks/session-titles.md); they
 * never compose a title inline.
 *
 * Shape: `<glyph>[ <status>][ <ids>:][ <summary>]`, at most 60 characters. An
 * id event's summary is the first ticket's title, looked up here; a failed
 * lookup leaves the id-only title.
 *
 * Exit codes: 0 a title (or `apply: false` when disabled), 2 a usage error.
 */

import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { getDeliveryRouting } from './lib/config/delivery-routing.js';
import { resolveConfig } from './lib/config-resolver.js';
import { createProvider } from './lib/provider-factory.js';

const MAX_TITLE = 60;
const LOOKUP_TIMEOUT_MS = 3000;

/**
 * event → glyph, status noun (null: the glyph alone names the stage), and the
 * one input it takes (null: none). The ticket lifecycle fills the circle:
 * ○ ◔ ◑ ◕ ●, with ⊗ for blocked.
 */
const EVENTS = Object.freeze({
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

const INPUTS = ['ids', 'summary', 'lens'];

const HELP = `Usage: node .agents/scripts/session-title.js --event <name> [--ids <id,id,...> | --summary "<text>" | --lens <name>] [--json]

Builds the host session title for a workflow event and prints one JSON object:
{"title": "<string>", "apply": true}, or {"title": null, "apply": false,
"reason": "disabled"} when delivery.routing.sessionTitles is false. How a
title is applied: .agents/docs/runbooks/session-titles.md.

Shape: <glyph> [<status>] [<ids>:] <summary>, at most ${MAX_TITLE} characters; only
the summary is shortened. An --ids event looks up the first ticket's title as
its summary; when the lookup fails the title carries the ids alone. The
ticket lifecycle carries no status word: the glyph is the stage (○ planning,
◔ planned, ◑ delivering, ◕ landing, ● delivered, ⊗ blocked).

Events (input → title):
${Object.entries(EVENTS)
  .map(
    ([name, { glyph, status, input }]) =>
      `  ${name.padEnd(15)}${(input ? `--${input}` : '(none)').padEnd(11)}${[glyph, status, input === 'ids' ? '<ids>: <ticket title>' : input && `<${input}>`].filter(Boolean).join(' ')}`,
  )
  .join('\n')}

Flags:
  --event    The workflow event (required).
  --ids      Comma-separated ids; a leading # is dropped.
  --summary  Free text; control characters stripped, whitespace collapsed.
  --lens     The audit lens name.
  --json     Accepted for symmetry; output is always JSON.
  --help     Show this message.
`;

class UsageError extends Error {}

/**
 * @param {string} raw
 * @returns {string[]}
 */
function parseIds(raw) {
  const ids = raw
    .split(',')
    .map((id) => id.trim().replace(/^#/, ''))
    .filter((id) => id !== '');
  if (ids.length === 0) throw new UsageError('--ids needs at least one id');
  const bad = ids.find((id) => !/^\d+$/.test(id));
  if (bad !== undefined) throw new UsageError(`non-numeric id: ${bad}`);
  return ids;
}

/**
 * @param {string[]} ids
 * @returns {string}
 */
function formatIds(ids) {
  if (ids.length <= 3) return ids.map((id) => `#${id}`).join(' ');
  const nums = ids.map(Number);
  return `#${Math.min(...nums)}–#${Math.max(...nums)} (${ids.length})`;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function collapse(raw) {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ +/g, ' ')
    .trim();
}

/**
 * Reduce a ticket title to its subject: no Conventional-Commit prefix and no
 * trailing issue reference.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normaliseTicketTitle(raw) {
  if (typeof raw !== 'string') return '';
  return collapse(raw)
    .replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '')
    .replace(/\s*\((refs\s+)?#\d+\)$/i, '')
    .trim();
}

/**
 * Cut text to the budget at a word boundary with `…`; '' when not one word
 * fits.
 *
 * @param {string} text
 * @param {number} budget characters
 * @returns {string}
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
 *
 * @param {{ head: string, idGroup: string }} parsed
 * @param {string} summary
 * @returns {string}
 */
function fit({ head, idGroup }, summary) {
  const lead = [head, idGroup].filter(Boolean).join(' ');
  const colon = idGroup ? ':' : '';
  const text = trimToWords(
    summary,
    MAX_TITLE - [...lead].length - colon.length - 1,
  );
  return text ? `${lead}${colon} ${text}` : lead;
}

/**
 * @param {{ event?: string, ids?: string, summary?: string, lens?: string }} values
 * @returns {{ head: string, ids: string[] | null, idGroup: string, text: string }}
 */
function parseEvent(values) {
  const spec = Object.hasOwn(EVENTS, values.event ?? '')
    ? EVENTS[values.event]
    : null;
  if (!spec) {
    throw new UsageError(
      values.event ? `unknown event: ${values.event}` : '--event is required',
    );
  }
  const given = INPUTS.filter((name) => values[name] !== undefined);
  const expected = spec.input ? [spec.input] : [];
  if (given.join() !== expected.join()) {
    throw new UsageError(
      `${values.event} takes ${spec.input ? `--${spec.input}` : 'no input'}`,
    );
  }
  const head = [spec.glyph, spec.status].filter(Boolean).join(' ');
  if (spec.input === 'ids') {
    const ids = parseIds(values.ids);
    return { head, ids, idGroup: formatIds(ids), text: '' };
  }
  if (!spec.input) return { head, ids: null, idGroup: '', text: '' };
  const text = collapse(values[spec.input]);
  if (text === '') throw new UsageError(`--${spec.input} is empty`);
  return { head, ids: null, idGroup: '', text };
}

/**
 * @param {string} id
 * @param {object} config resolved config
 * @returns {Promise<string|null>}
 */
async function lookupTicketTitle(id, config) {
  const ticket = await createProvider(config).getTicket(Number(id));
  return ticket?.title ?? null;
}

/**
 * Bound a lookup: any failure or a timeout yields null.
 *
 * @param {() => Promise<string|null>} lookup
 * @param {number} timeoutMs
 * @returns {Promise<string|null>}
 */
async function boundedLookup(lookup, timeoutMs) {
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
 * The title object for one event: `{ title, apply: true }`, or
 * `{ title: null, apply: false, reason: 'disabled' }` when titles are off.
 * `lookupTitle` returns an id event's raw ticket title; it decides what a
 * failed lookup means, so the CLI bounds it and the resolve envelope lets it
 * throw.
 *
 * @param {{ event?: string, ids?: string, summary?: string, lens?: string }} values
 * @param {{ config: object, lookupTitle: (id: string) => Promise<string|null> }} deps
 * @returns {Promise<{ title: string|null, apply: boolean, reason?: string }>}
 * @throws {Error} a usage error for an unknown event or a wrong input
 */
async function buildSessionTitle(values, { config, lookupTitle }) {
  const parsed = parseEvent(values);
  if (!getDeliveryRouting(config).sessionTitles) {
    return { title: null, apply: false, reason: 'disabled' };
  }
  const summary = parsed.ids
    ? normaliseTicketTitle(await lookupTitle(parsed.ids[0]))
    : parsed.text;
  return { title: fit(parsed, summary), apply: true };
}

/**
 * The `deliver` title for a resolved id set, or null when it cannot be built.
 *
 * @param {number[]} ids
 * @param {object} config resolved config
 * @param {(id: string) => Promise<string|null>} lookupTitle
 * @returns {Promise<object|null>}
 */
export function openingTitle(ids, config, lookupTitle) {
  return buildSessionTitle(
    { event: 'deliver', ids: ids.join(',') },
    { config, lookupTitle },
  ).catch(() => null);
}

/**
 * @param {{ argv?: string[] }} [args]
 * @param {{
 *   resolveConfigImpl?: typeof resolveConfig,
 *   lookupTitleImpl?: typeof lookupTicketTitle,
 *   lookupTimeoutMs?: number,
 *   stdout?: { write: (s: string) => unknown },
 *   stderr?: { write: (s: string) => unknown },
 * }} [deps]
 * @returns {Promise<number>} exit code
 */
export async function runSessionTitle(
  { argv = process.argv.slice(2) } = {},
  {
    resolveConfigImpl = resolveConfig,
    lookupTitleImpl = lookupTicketTitle,
    lookupTimeoutMs = LOOKUP_TIMEOUT_MS,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        event: { type: 'string' },
        ids: { type: 'string' },
        summary: { type: 'string' },
        lens: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
    parseEvent(values);
  } catch (err) {
    stderr.write(`[session-title] ${err.message}\n\n${HELP}`);
    return 2;
  }
  const config = resolveConfigImpl();
  const result = await buildSessionTitle(values, {
    config,
    lookupTitle: (id) =>
      boundedLookup(() => lookupTitleImpl(id, config), lookupTimeoutMs),
  });
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

runAsCli(import.meta.url, () => runSessionTitle(), {
  source: 'session-title',
  usage: HELP,
  propagateExitCode: true,
});
