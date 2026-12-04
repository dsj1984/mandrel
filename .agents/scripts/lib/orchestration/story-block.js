/**
 * Fail-closed Story block shared by the scripts that refuse delivery: post a
 * friction comment, then flip the Story to `agent::blocked`. Each step's
 * failure is logged, never thrown, so it cannot mask the refusal the caller
 * is about to report.
 *
 * @module lib/orchestration/story-block
 */

import { Logger } from '../Logger.js';
import {
  STATE_LABELS,
  transitionTicketState,
  upsertStructuredComment,
} from './ticketing.js';

function warner(source) {
  return (what, err) =>
    Logger.warn(`[${source}] failed to ${what}: ${err?.message ?? err}`);
}

/** A thunk is built here so a provider that fails to build is logged too. */
function resolveProvider(provider) {
  const resolved = typeof provider === 'function' ? provider() : provider;
  if (!resolved) throw new Error('no ticket provider');
  return resolved;
}

async function attempt(fn, onError) {
  try {
    await fn();
    return true;
  } catch (err) {
    onError(err);
    return false;
  }
}

/**
 * @param {{
 *   provider: object|(() => object)|null|undefined,
 *   storyId: number,
 *   source: string,
 *   heading: string,
 *   message: string,
 *   block: { reason: string, phase: string },
 * }} args
 * @returns {Promise<boolean>} whether the transition landed.
 */
export async function recordStoryBlock({
  provider,
  storyId,
  source,
  heading,
  message,
  block,
}) {
  const warn = warner(source);
  let resolved;
  try {
    resolved = resolveProvider(provider);
  } catch (err) {
    warn('block the Story', err);
    return false;
  }
  await attempt(
    () =>
      upsertStructuredComment(
        resolved,
        storyId,
        'friction',
        `### ${heading}\n\n${message}`,
      ),
    (err) => warn('post the friction comment', err),
  );
  // The canonical mutator, not a label write: it also syncs the board column.
  return attempt(
    () =>
      transitionTicketState(resolved, storyId, STATE_LABELS.BLOCKED, { block }),
    (err) => warn('flip agent::blocked', err),
  );
}
