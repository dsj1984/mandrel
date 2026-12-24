/**
 * block-class-recovery.js — who clears each terminal block class: the
 * delivering session (`agent`) or a human (`operator`).
 */

import { CHECKS_FAILED_CLASS, CI_RERUN_REFUSED_CLASS } from './merge-poll.js';

/**
 * Classes a close or confirm phase raises outside the merge-wait classifier
 * (review cap, review no-verdict, base sync, any other handoff block, GraphQL
 * auth, CI ratchet). Each is raised only beside the `agent::blocked` flip, so
 * each is `operator`.
 */
const CLOSE_PHASE_BLOCK_CLASSES = Object.freeze([
  'review-cap',
  'review-no-verdict',
  'base-sync-refused',
  'handoff-blocked',
  'graphql-auth',
  'ci-ratchet-red',
]);

/**
 * Who clears each block: `agent` classes have a remedy the delivering session
 * executes itself (fix + push, rerun, re-confirm), so they are not the HITL
 * pause; `operator` classes need a setting, approval or decision the agent
 * cannot make.
 */
export const BLOCK_CLASS_RECOVERY = Object.freeze({
  [CHECKS_FAILED_CLASS]: 'agent',
  'checks-pending-timeout': 'agent',
  'branch-protection-human-required': 'operator',
  'arm-failure': 'operator',
  'api-race-other': 'agent',
  'predicate-refused': 'operator',
  [CI_RERUN_REFUSED_CLASS]: 'operator',
  'merge-queue-rest-unsupported': 'operator',
  'queue-ejected': 'agent',
  'merged-flip-failed': 'agent',
  ...Object.fromEntries(
    CLOSE_PHASE_BLOCK_CLASSES.map((blockClass) => [blockClass, 'operator']),
  ),
});

/**
 * @returns {'agent'|'operator'}
 */
export function recoveryOf(blockClass) {
  const recovery = BLOCK_CLASS_RECOVERY[blockClass];
  if (!recovery) {
    throw new Error(`recoveryOf: unclassified block class "${blockClass}"`);
  }
  return recovery;
}
