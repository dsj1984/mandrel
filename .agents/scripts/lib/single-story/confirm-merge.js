/**
 * confirm-merge.js — post-merge confirmation for a standalone Story.
 *
 * Auto-merge completes asynchronously after close exits, so the
 * `agent::closing → agent::done` flip (which closes the issue) is gated on a
 * confirmed `MERGED` PR here, never fired at PR-open. Not-yet-merged cases
 * return `pending` rather than throw so the CI-watch loop can re-poll; a
 * stalled PR leaves the Story sticky at `agent::closing`.
 */

import { notify as defaultNotify } from '../../notify.js';
import { publishLanded } from '../coordination/lifecycle.js';
import { gh as defaultGh } from '../gh-exec.js';
import { findPrimaryLimit } from '../gh-rate-limit.js';
import { Logger } from '../Logger.js';
import { isPrMerged } from '../orchestration/merge-poll.js';
import {
  STATE_LABELS,
  transitionTicketState,
} from '../orchestration/ticketing.js';
import { sleep as defaultSleep } from '../util/poll-loop.js';
import { holdForCiRatchet } from './ci-ratchet-gate.js';

/**
 * Backoff before each RETRY of the post-merge done flip (so attempts =
 * length + 1). A transient label write is the common failure; the transition
 * is idempotent, so a retry cannot double-apply.
 */
const DONE_FLIP_RETRY_DELAYS_MS = Object.freeze([500, 2000]);

/**
 * @param {{ prNumber: number, gh?: object }} args
 * @returns {Promise<{ state: string|null, mergedAt: string|null }>}
 */
export async function readPrMergeState({ prNumber, gh = defaultGh }) {
  const view = await gh.pr.view(prNumber, ['state', 'mergedAt']);
  return {
    state: typeof view?.state === 'string' ? view.state : null,
    mergedAt: typeof view?.mergedAt === 'string' ? view.mergedAt : null,
  };
}

/**
 * @param {{ state: string|null, mergedAt: string|null }} [args.prState] The
 *   merge state the caller already read, so a land reads it once; omitted,
 *   it is read here.
 * @param {(args: object) => Promise<{state: string|null, mergedAt: string|null}>} [args.readPrMergeStateFn]
 * @param {{ state: string|null, mergedAt: string|null }} [args.prState] The
 *   merge state the caller already read, so a land reads it once; omitted,
 *   it is read here.
 * @param {(ms: number) => Promise<void>} [args.sleepFn] Backoff between
 *   done-flip attempts; injectable so tests do not sleep.
 * @param {object} [args.injectedCoordination] `landed` publish overrides.
 * @returns {Promise<object>} `done` | `noop` (already-done) | `pending`
 *   (pr-open / pr-not-merged) | `flip-failed`, carrying as `limit` the
 *   used-up rate limit that refused the write, if one did.
 */
export async function confirmStoryMerged({
  provider,
  storyId,
  prNumber,
  prUrl,
  config,
  progress,
  injectedGh,
  injectedNotify,
  readPrMergeStateFn = readPrMergeState,
  prState,
  sleepFn = defaultSleep,
  injectedCoordination = {},
}) {
  progress?.('CONFIRM', `Confirming merge for standalone Story #${storyId}...`);

  const story = await provider.getTicket(storyId);

  // Only the `agent::done` label short-circuits. A closed issue alone does
  // not: the PR's `Closes #<id>` footer closes it before this step runs, and
  // the flip must still happen (transitionTicketState is idempotent on a
  // closed issue).
  if (story.labels?.includes(STATE_LABELS.DONE)) {
    return alreadyDoneResult({ storyId, progress });
  }

  const { state, mergedAt } =
    prState ?? (await readPrMergeStateFn({ prNumber, gh: injectedGh }));

  const held = await unconfirmedResult({
    pr: { state, mergedAt },
    ratchet: { config, prNumber, storyId, provider, progress, gh: injectedGh },
  });
  if (held) return held;

  // Best-effort: a flaky API must not crash confirmation; re-runs are idempotent.
  const flipError = await flipDoneWithRetry({
    provider,
    storyId,
    story,
    progress,
    sleepFn,
  });
  if (!flipError) {
    await fireStoryMergedNotify({
      notifyFn: injectedNotify ?? defaultNotify,
      storyId,
      story,
      prUrl,
      config,
      provider,
    });
  }
  // The files landed whether or not the label write did; once-only per Story.
  await publishLandedEvent({
    storyId,
    prNumber,
    prUrl,
    config,
    provider,
    gh: injectedGh ?? defaultGh,
    notifyFn: injectedNotify,
    ...injectedCoordination,
  });
  return flipResult(storyId, flipError);
}

function alreadyDoneResult({ storyId, progress }) {
  progress?.(
    'CONFIRM',
    `⏭  Story #${storyId} already agent::done — nothing to confirm.`,
  );
  return { storyId, action: 'noop', reason: 'already-done', merged: true };
}

function flipResult(storyId, flipError) {
  if (!flipError) return { storyId, action: 'done', merged: true };
  const limit = findPrimaryLimit(flipError);
  const failed = { storyId, action: 'flip-failed', merged: true };
  return limit ? { ...failed, reason: limit.message, limit } : failed;
}

/** Best-effort, like the notify beside it: a failure is logged and swallowed. */
async function publishLandedEvent(args) {
  const { degraded, refused } = await publishLanded(args);
  const failure = degraded ?? refused;
  if (failure) {
    Logger.warn(
      `[single-story-confirm-merge] ⚠️ landed coordination event not published (swallowed): ${failure}`,
    );
  }
}

/** Not merged, or merged but held for its CI ratchet; `null` confirms. */
async function unconfirmedResult({ pr, ratchet }) {
  if (isPrMerged(pr)) return holdForCiRatchet(ratchet);
  return pendingResult({ ...ratchet, state: pr.state });
}

function pendingResult({ storyId, prNumber, state, progress }) {
  const reason = state === 'CLOSED' ? 'pr-not-merged' : 'pr-open';
  progress?.(
    'CONFIRM',
    `⏳ PR #${prNumber} not yet merged (state=${state ?? 'unknown'}). Story stays at agent::closing.`,
  );
  return { storyId, action: 'pending', reason, merged: false };
}

/**
 * The last error once every bounded attempt has failed, else `null`. A
 * used-up rate limit ends the attempts at once: no backoff outlasts it.
 */
async function flipDoneWithRetry({
  provider,
  storyId,
  story,
  progress,
  sleepFn,
}) {
  let error = null;
  for (const delayMs of [0, ...DONE_FLIP_RETRY_DELAYS_MS]) {
    if (delayMs > 0) await sleepFn(delayMs);
    error = await flipDone(provider, storyId, story, progress);
    if (!error || findPrimaryLimit(error)) return error;
  }
  return error;
}

/** @returns {Promise<Error|null>} what failed, or `null` once flipped. */
async function flipDone(provider, storyId, story, progress) {
  try {
    await transitionTicketState(provider, storyId, STATE_LABELS.DONE, {
      ticketSnapshot: story,
    });
    progress?.(
      'LABELS',
      `🏷️  Story #${storyId} → agent::done (merge confirmed)`,
    );
    return null;
  } catch (err) {
    Logger.error(
      `[single-story-confirm-merge] ⚠️ Failed to flip Story #${storyId} to agent::done: ${err?.message ?? err}`,
    );
    return err instanceof Error ? err : new Error(String(err));
  }
}

async function fireStoryMergedNotify({
  notifyFn,
  storyId,
  story,
  prUrl,
  config,
  provider,
}) {
  try {
    await notifyFn(
      storyId,
      {
        severity: 'medium',
        message: `✅ Standalone Story #${storyId} — *${story.title}* — merge confirmed; flipped to \`agent::done\` and closed the issue.${prUrl ? ` PR: ${prUrl}.` : ''}`,
        event: 'story-merged',
        level: 'story',
      },
      { config, provider },
    );
  } catch (err) {
    Logger.warn(
      `[single-story-confirm-merge] ⚠️ story-merged notify dispatch failed (swallowed): ${err?.message ?? err}`,
    );
  }
}
