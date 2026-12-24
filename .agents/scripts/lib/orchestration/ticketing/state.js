/**
 * lib/orchestration/ticketing/state.js — Ticket state-mutation facade:
 * the direct Story transition, and re-exports of `./transition.js` and the
 * `./comments.js` writer. Importing this module wires `bulk.js`'s cascade into
 * `transition.js`, so the real cascade is armed before any transition runs.
 */

import { cascadeParentState, logCascadePartialFailures } from './bulk.js';
import { postStructuredComment, upsertStructuredComment } from './comments.js';
import {
  _resetColumnSyncCache,
  registerCascadeRunner,
  registerDefaultNotifier,
  toggleTasklistCheckbox,
  transitionTicketState,
} from './transition.js';

export {
  _resetColumnSyncCache,
  postStructuredComment,
  toggleTasklistCheckbox,
  transitionTicketState,
  upsertStructuredComment,
};

registerCascadeRunner(async (provider, ticketId, opts) => {
  const cascade = await cascadeParentState(provider, ticketId, {
    notify: opts.notify,
  });
  logCascadePartialFailures(ticketId, cascade);
});

// Lazy: importing this facade stays network- and config-free.
registerDefaultNotifier(async (...args) => {
  const { notify } = await import('../../../notify.js');
  return notify(...args);
});

/**
 * `transitionTicketState` with `cascade` defaulting to `true`, so the parent
 * Epic still receives derived-state updates; every other opt passes through.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {{ notify?: Function, cascade?: boolean, ticketSnapshot?: object }} [opts]
 */
export async function transitionStoryDirect(
  provider,
  storyId,
  newState,
  opts = {},
) {
  const merged = { cascade: true, ...opts };
  await transitionTicketState(provider, storyId, newState, merged);
}
