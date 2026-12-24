#!/usr/bin/env node
/* node:coverage ignore file -- CLI entrypoint convention, see docs/decisions.md */

/**
 * resync-status-column.js — the manual repair for a wrong Projects v2 Status:
 * one write of the column the ticket's current labels call for. Idempotent.
 *
 * Usage:
 *   node .agents/scripts/resync-status-column.js --ticket <id>
 *   node .agents/scripts/resync-status-column.js --story <id>   # alias
 *
 * Exit codes:
 *   0 — written, or skipped for a documented reason (`no-project`, `no-meta`,
 *       `not-on-project`, `no-matching-label`).
 *   1 — provider error, GraphQL error, or invalid input.
 *   2 — usage error (missing required args).
 *
 * The CLI prints a single-line JSON envelope to stdout:
 *   `{ ticketId, status, column?, reason? }`
 */

import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { Logger } from './lib/Logger.js';
import { ColumnSync } from './lib/orchestration/column-sync.js';
import { createProvider } from './lib/provider-factory.js';

const HELP = `Usage: node .agents/scripts/resync-status-column.js \\
  --ticket <id> | --story <id>

Sets the Projects v2 Status column of the ticket from its current agent::*
labels, with one write. A ticket with no board, or not on it, is skipped.

Flags:
  --ticket           GitHub issue number (required, or pass --story).
  --story            Alias for --ticket.
  --help             Show this message.
`;

export function parseArgv(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ticket: { type: 'string' },
      story: { type: 'string' },
      help: { type: 'boolean' },
    },
    strict: false,
  });
  return values;
}

/**
 * `errors` is empty on success.
 *
 * @param {Record<string, unknown>} values
 */
export function validateRequiredArgs(values) {
  const raw = values.ticket ?? values.story ?? '';
  const ticketId = Number.parseInt(raw, 10);
  const errors = [];
  if (!Number.isFinite(ticketId) || ticketId <= 0) {
    errors.push('--ticket <id> (or --story <id>) is required.');
  }
  return { ticketId, errors };
}

export function writeUsageErrors(errors, stderr = process.stderr) {
  for (const e of errors) {
    stderr.write(`[resync-status-column] ${e}\n`);
  }
  stderr.write(HELP);
}

/**
 * @param {string[]} [argv]
 * @param {{ config?: object, provider?: object, stdout?: { write: Function } }} [deps]
 */
export async function main(
  argv = process.argv.slice(2),
  { config, provider, stdout = process.stdout } = {},
) {
  const values = parseArgv(argv);
  if (values.help) {
    stdout.write(HELP);
    return;
  }
  const { ticketId, errors } = validateRequiredArgs(values);
  if (errors.length) {
    writeUsageErrors(errors);
    process.exit(2);
  }

  const resolved = config ?? resolveConfig();
  const ticketing = provider ?? createProvider(resolved);
  const ticket = await ticketing.getTicket(ticketId);
  // The config places the board-metadata cache under the project's tempRoot.
  const sync = new ColumnSync({
    provider: ticketing,
    logger: Logger,
    config: resolved,
  });
  const result = await sync.sync(ticketId, ticket.labels);
  stdout.write(`${JSON.stringify({ ticketId, ...result })}\n`);
}

runAsCli(import.meta.url, () => main(), {
  source: 'resync-status-column',
  usage: HELP,
});
