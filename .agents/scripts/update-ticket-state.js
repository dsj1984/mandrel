import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { getDeliveryRouting } from './lib/config/delivery-routing.js';
import { resolveConfig } from './lib/config-resolver.js';
import { takeRefusedLimit } from './lib/gh-rate-limit.js';
import { Logger } from './lib/Logger.js';
import {
  boundedLookup,
  stateTitle,
} from './lib/orchestration/run-session-title.js';
import { transitionTicketState } from './lib/orchestration/ticketing.js';
import { createProvider } from './lib/provider-factory.js';

const USAGE = {
  invocation:
    'node .agents/scripts/update-ticket-state.js --ticket <id> [--state <state> | --remove-label <label>]',
  summary:
    'The one sanctioned surface for an agent::* label transition on a ticket.',
  flags: [
    ['--ticket <id>', 'GitHub issue number to transition (required).'],
    [
      '--state <state>',
      'Target agent state (e.g. agent::ready, agent::executing, agent::done).',
    ],
    [
      '--remove-label <label>',
      'Drop a single label without flipping the agent state.',
    ],
    [
      '--reason <text>',
      'With --state agent::blocked: why, carried in the operator alert.',
    ],
  ],
  notes: [
    'Exactly one of --state or --remove-label is required.',
    'Ends with one JSON line on stdout: { ticketId, state, removedLabel, sessionTitle }. sessionTitle is the title for the new state, { title, apply: true }, or null with delivery.routing.sessionTitles false. Apply it (runbooks/session-titles.md), so the session leaves the blocked title when the ticket leaves agent::blocked.',
  ],
};

function parseTicketStateArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ticket: { type: 'string' },
      state: { type: 'string' },
      'remove-label': { type: 'string' },
      reason: { type: 'string' },
    },
    strict: false,
  });
  const ticketId = Number.parseInt(values.ticket, 10);
  const state = values.state;
  const removeLabel = values['remove-label'];
  if (Number.isNaN(ticketId) || (!state && !removeLabel)) {
    throw new Error(
      'Usage: node update-ticket-state.js ' +
        '--ticket <id> ' +
        '[--state <state> | --remove-label <label>]',
    );
  }
  return { ticketId, state, removeLabel, reason: values.reason };
}

/** `--reason` describes a block; any other transition ignores it. */
function transitionOpts(config, state, reason) {
  if (state !== 'agent::blocked' || typeof reason !== 'string')
    return { config };
  return { config, block: { reason } };
}

/**
 * The title for the state just set. The transition has succeeded, so a read
 * that fails, a used-up limit included, leaves the id alone.
 */
async function readStateTitle({ ticketing, config, ticketId, state }) {
  if (!getDeliveryRouting(config).sessionTitles) return null;
  // One the transition itself swallowed still ends the command.
  const limit = takeRefusedLimit();
  if (limit) throw limit;
  const ticket = await boundedLookup(async () => ticketing.getTicket(ticketId));
  takeRefusedLimit();
  return stateTitle(config, state, {
    id: ticketId,
    ticketTitle: ticket?.title,
  });
}

/**
 * @param {{ argv?: string[], provider?: object, transition?: typeof transitionTicketState, config?: object }} [opts]
 */
export async function runUpdateTicketState({
  argv = process.argv.slice(2),
  provider,
  transition = transitionTicketState,
  config = resolveConfig(),
} = {}) {
  const { ticketId, state, removeLabel, reason } = parseTicketStateArgs(argv);
  const ticketing = provider ?? createProvider(config);

  if (removeLabel && !state) {
    Logger.info(
      `[State-Sync] Removing label \`${removeLabel}\` from ticket #${ticketId}...`,
    );
    await ticketing.updateTicket(ticketId, {
      labels: { remove: [removeLabel] },
    });
    Logger.info('[State-Sync] ✅ Success');
    return { ticketId, state: null, removedLabel: removeLabel };
  }

  Logger.info(`[State-Sync] Transitioning ticket #${ticketId} to ${state}...`);
  await transition(
    ticketing,
    ticketId,
    state,
    transitionOpts(config, state, reason),
  );

  // Optional secondary label removal alongside the state transition
  // (e.g. clear `status::blocked` when transitioning back to ready).
  if (removeLabel) {
    await ticketing.updateTicket(ticketId, {
      labels: { remove: [removeLabel] },
    });
  }

  const sessionTitle = await readStateTitle({
    ticketing,
    config,
    ticketId,
    state,
  });
  Logger.info('[State-Sync] ✅ Success');
  return { ticketId, state, removedLabel: removeLabel ?? null, sessionTitle };
}

async function main() {
  const result = await runUpdateTicketState();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

runAsCli(import.meta.url, main, {
  source: 'update-ticket-state',
  usage: USAGE,
});
