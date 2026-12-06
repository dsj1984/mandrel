/**
 * Append one `merge.unlanded` record to the Story's lifecycle ledger when a
 * delivery run gives up without a confirmed merge. Callers must catch a failed
 * append and still drive the blocked-state transition. The schema forbids
 * extra properties, so the signature is narrow; `blockClass` must be a
 * `merge-block-class.js` value.
 */

import {
  isValidBlockClass,
  MERGE_UNLANDED_BLOCK_CLASSES,
} from '../merge-block-class.js';
import {
  appendLedgerEvent,
  assertMergeTerminalFields,
} from './emit-ledger-event.js';

/**
 * @param {'story'} opts.scope
 * @returns {{ ledgerPath: string, record: object }}
 */
export function emitMergeUnlanded(opts) {
  const {
    scope,
    ticketId,
    prNumber,
    blockClass,
    reason,
    elapsedSeconds,
    timestamp = new Date().toISOString(),
    config,
    ledgerPath: ledgerPathOverride,
  } = opts ?? {};

  assertMergeTerminalFields('emitMergeUnlanded', {
    scope,
    ticketId,
    prNumber,
    reason,
    elapsedSeconds,
  });
  if (!isValidBlockClass(blockClass)) {
    throw new Error(
      `emitMergeUnlanded: blockClass "${blockClass}" must be one of: ${MERGE_UNLANDED_BLOCK_CLASSES.join(', ')}`,
    );
  }

  return appendLedgerEvent({
    emitter: 'emitMergeUnlanded',
    schemaFile: 'merge.unlanded.schema.json',
    payload: {
      event: 'merge.unlanded',
      scope,
      ticketId,
      prNumber,
      blockClass,
      reason,
      elapsedSeconds,
      timestamp,
    },
    ticketId,
    timestamp,
    config,
    ledgerPath: ledgerPathOverride,
  });
}
