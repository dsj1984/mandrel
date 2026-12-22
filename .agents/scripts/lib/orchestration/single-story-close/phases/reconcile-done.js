/**
 * phases/reconcile-done.js — finish a closed Story's stale label: with a
 * MERGED PR, flip and run the land tail. Best-effort; failures are logged.
 */

import { Logger } from '../../../Logger.js';
import { confirmAndLand } from '../../../single-story/confirm-and-land.js';
import { resolveLandedPr } from '../../story-head-pr.js';
import { STATE_LABELS } from '../../ticketing.js';

/** Close reasons meaning nothing merged — no label is owed. */
const UNLANDED_CLOSE_REASONS = new Set(['not_planned', 'duplicate']);

/**
 * @param {{ storyId: number, storyBranch: string, options: { cwd: string },
 *   story: { labels?: string[], stateReason?: string|null } }} ctx
 * @param {{ provider: object, config: object, gh?: object,
 *   git?: { gitSpawn: Function }, notify?: Function, sleep?: Function, runPostLandTail?: Function }} deps
 * @param {(tag: string, msg: string) => void} progress
 * @returns {Promise<string>} `skipped` | `no-merged-pr` | `error` | the
 *   `confirmStoryMerged` action.
 */
export async function reconcileDoneLabel(ctx, deps, progress) {
  const { storyId, story } = ctx;
  if (owesNoLabel(story)) return 'skipped';
  try {
    return await reconcileFromMergedHead(ctx, deps, progress);
  } catch (err) {
    Logger.warn(
      `[single-story-close] ⚠️ Could not reconcile Story #${storyId} to agent::done: ${err?.message ?? err}`,
    );
    return 'error';
  }
}

function owesNoLabel({ stateReason, labels }) {
  return (
    UNLANDED_CLOSE_REASONS.has(stateReason) ||
    labels?.includes(STATE_LABELS.DONE)
  );
}

async function reconcileFromMergedHead(ctx, deps, progress) {
  const head = await resolveLandedPr(ctx, deps);
  if (head) return await landMergedHead(ctx, deps, progress, head);
  progress(
    'NOOP',
    `No merged PR holds the work on ${ctx.storyBranch} — leaving Story #${ctx.storyId}'s labels as they are.`,
  );
  return 'no-merged-pr';
}

async function landMergedHead(ctx, deps, progress, head) {
  const { confirmation } = await confirmAndLand({
    provider: deps.provider,
    storyId: ctx.storyId,
    prNumber: head.number,
    prUrl: head.url,
    cwd: ctx.options.cwd,
    config: deps.config,
    progress,
    injectedGh: deps.gh,
    injectedNotify: deps.notify,
    prState: { state: 'MERGED', mergedAt: null },
    sleepFn: deps.sleep,
    storyBranch: ctx.storyBranch,
    runPostLandTailFn: deps.runPostLandTail,
  });
  return confirmation.action;
}
