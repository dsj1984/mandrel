/** The duplication re-score stage, run standalone when it does not overlap preflight. */

import { rescoreDuplication } from '../handoff-rescore.js';
import { headSha } from './shared.js';

/**
 * Close's own duplication re-score, before any credit is minted, so close's
 * re-score no-ops on the handed-off tree. Best-effort: never stops the run.
 *
 * @param {object} ctx @returns {Promise<StepResult>}
 */
export async function stepDuplicationRescore(ctx) {
  const settled = await rescoreDuplication(ctx, () => headSha(ctx));
  return { name: 'duplication-rescore', ...settled };
}
