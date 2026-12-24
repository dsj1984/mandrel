/**
 * lib/orchestration/ticketing/state.js — Ticket state-mutation facade:
 * re-exports of `./transition.js` and the `./comments.js` writer. Importing it
 * registers the default blocked-Story notifier.
 */

import { postStructuredComment, upsertStructuredComment } from './comments.js';
import {
  _resetColumnSyncCache,
  registerDefaultNotifier,
  transitionTicketState,
} from './transition.js';

export {
  _resetColumnSyncCache,
  postStructuredComment,
  transitionTicketState,
  upsertStructuredComment,
};

// Lazy: importing this facade stays network- and config-free.
registerDefaultNotifier(async (...args) => {
  const { notify } = await import('../../../notify.js');
  return notify(...args);
});
