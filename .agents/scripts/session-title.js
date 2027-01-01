#!/usr/bin/env node

/**
 * Prints the session title for one workflow event. Audit and QA runs, and
 * instructions outside the shipped workflows, call it; every other run reads
 * the same title off its entry envelope. Both come from the one builder,
 * `lib/orchestration/run-session-title.js`.
 *
 * An id event's summary is the first ticket's title, looked up here; a failed
 * lookup leaves the id-only title.
 *
 * Exit codes: 0 a title (or `apply: false` when disabled), 2 a usage error.
 */

import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { getDeliveryRouting } from './lib/config/delivery-routing.js';
import { resolveConfig } from './lib/config-resolver.js';
import { isEpicTicket } from './lib/orchestration/epic-container.js';
import {
  boundedLookup,
  collapseText,
  MAX_TITLE,
  stageTitle,
  TITLE_EVENTS,
} from './lib/orchestration/run-session-title.js';
import { createProvider } from './lib/provider-factory.js';

const INPUTS = ['ids', 'summary', 'lens'];

const DISABLED = Object.freeze({
  title: null,
  apply: false,
  reason: 'disabled',
});

const HELP = `Usage: node .agents/scripts/session-title.js --event <name> [--ids <id,id,...> | --summary "<text>" | --lens <name>] [--json]

Builds the host session title for a workflow event and prints one JSON object:
{"title": "<string>", "apply": true}, or {"title": null, "apply": false,
"reason": "disabled"} when delivery.routing.sessionTitles is false. How a
title is applied: .agents/docs/runbooks/session-titles.md.

Shape: <glyph> [<status>] [<ids>:] <summary>, at most ${MAX_TITLE} characters; only
the summary is shortened. An --ids event looks up the first ticket's title as
its summary; when the lookup fails the title carries the ids alone. A single
id that is an Epic reads "Epic #<id>". The
ticket lifecycle carries no status word: the glyph is the stage (○ planning,
◔ planned, ◑ delivering, ◕ landing, ● delivered, ⊗ blocked).

Events (input → title):
${Object.entries(TITLE_EVENTS)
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
 * Validate the flags of one event into the builder's input.
 *
 * @param {{ event?: string, ids?: string, summary?: string, lens?: string }} values
 * @returns {{ ids?: string[], text?: string }}
 */
function parseEvent(values) {
  const spec = Object.hasOwn(TITLE_EVENTS, values.event ?? '')
    ? TITLE_EVENTS[values.event]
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
  if (!spec.input) return {};
  if (spec.input === 'ids') return { ids: parseIds(values.ids) };
  const text = collapseText(values[spec.input]);
  if (text === '') throw new UsageError(`--${spec.input} is empty`);
  return { text };
}

async function lookupTicket(id, config) {
  return createProvider(config).getTicket(Number(id));
}

/**
 * @param {{ argv?: string[] }} [args]
 * @param {{
 *   resolveConfigImpl?: typeof resolveConfig,
 *   lookupTicketImpl?: typeof lookupTicket,
 *   lookupTimeoutMs?: number,
 *   stdout?: { write: (s: string) => unknown },
 *   stderr?: { write: (s: string) => unknown },
 * }} [deps]
 */
export async function runSessionTitle(
  { argv = process.argv.slice(2) } = {},
  {
    resolveConfigImpl = resolveConfig,
    lookupTicketImpl = lookupTicket,
    lookupTimeoutMs,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  let values;
  let input;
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
    input = parseEvent(values);
  } catch (err) {
    stderr.write(`[session-title] ${err.message}\n\n${HELP}`);
    return 2;
  }
  const config = resolveConfigImpl();
  if (!getDeliveryRouting(config).sessionTitles) {
    stdout.write(`${JSON.stringify(DISABLED)}\n`);
    return 0;
  }
  const ticket =
    input.ids &&
    (await boundedLookup(
      () => lookupTicketImpl(input.ids[0], config),
      lookupTimeoutMs,
    ));
  const result = stageTitle(config, values.event, {
    ...input,
    ticketTitle: ticket?.title,
    epic: isEpicTicket(ticket),
  });
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

runAsCli(import.meta.url, () => runSessionTitle(), {
  source: 'session-title',
  ownsRateLimit: true,
  usage: HELP,
  propagateExitCode: true,
});
