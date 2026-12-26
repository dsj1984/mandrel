/**
 * The block a handoff puts on its Story, and the one it takes off again. A
 * `review-cap` block leaves a claim in the handoff's state: the HEAD it judged,
 * the label event that set `agent::blocked` and the friction comment beside it.
 * A later run clears the label only while both are still the Story's newest,
 * and only once the branch has a commit that HEAD does not contain.
 *
 * @typedef {{ head: string, eventId: number, commentId: number }} BlockClaim
 */

import { forgetStructuredComment } from '../ticketing/reads.js';
import {
  findStructuredComment,
  STATE_LABELS,
  transitionTicketState,
  upsertStructuredComment,
} from '../ticketing.js';
import { gitLine } from './shared.js';

const CLEARABLE_REASON = 'review-cap';

const messageOf = (err) => err?.message ?? err;

/** The command that resumes a blocked Story: the stop's own, else a re-run. */
function resumeText(storyId, reason, nextCommand) {
  if (nextCommand) {
    return {
      resume: nextCommand,
      advice: `Do not re-run the handoff. Run \`${nextCommand}\`: it plans this work and closes this receipt.`,
    };
  }
  const resume = `node .agents/scripts/story-handoff.js --story ${storyId}`;
  if (reason === CLEARABLE_REASON) {
    return {
      resume,
      advice: [
        'Two ways out:',
        '',
        `- **The finding is right:** commit a fix on the Story branch, then re-run \`${resume}\`. It takes \`agent::blocked\` off by itself, and blocks again if the finding is still open.`,
        `- **The finding is wrong:** an operator overrides it with \`node .agents/scripts/single-story-close.js --story ${storyId} --override-review-block "<reason>"\`.`,
      ].join('\n'),
    };
  }
  return {
    resume,
    advice:
      'The worker cannot fix this by editing the branch; an operator must clear it, then re-run `story-handoff.js`.',
  };
}

async function readBlocked(provider, storyId) {
  const { labels } = await provider.getTicket(storyId, { fresh: true });
  return labels.includes(STATE_LABELS.BLOCKED);
}

/** The id of the event that last set `agent::blocked`. */
async function newestBlockEvent(provider, storyId) {
  const events = await provider.getTicketEvents(storyId);
  return events.findLast(
    (e) => e?.event === 'labeled' && e.label?.name === STATE_LABELS.BLOCKED,
  )?.id;
}

/**
 * Whether the block now on the Story is the one `claim` names. Another phase
 * that blocks an already blocked Story adds no label event, only its friction
 * comment, so both must match.
 *
 * @param {BlockClaim|undefined} claim
 */
async function isClaimed(provider, storyId, claim) {
  if (!claim) return false;
  if ((await newestBlockEvent(provider, storyId)) !== claim.eventId) {
    return false;
  }
  forgetStructuredComment(provider, storyId, 'friction');
  const newest = await findStructuredComment(provider, storyId, 'friction');
  return newest?.id === claim.commentId;
}

/**
 * Flip `agent::blocked` and post the `friction` comment naming the reason.
 * Each write is best-effort: a failed write degrades, never masks the block.
 *
 * @param {{ storyId: number, config: object, reason: string, detail: string,
 *   nextCommand?: string, head: string, claim?: BlockClaim,
 *   createProviderFn: Function, warn: Function }} args
 *   `claim` is an earlier run's, still held when that block was never cleared.
 * @returns {Promise<BlockClaim|undefined>} set only for a `review-cap` block
 *   this handoff can prove it set.
 */
export async function blockStory({
  storyId,
  config,
  reason,
  detail,
  nextCommand,
  head,
  claim,
  createProviderFn,
  warn,
}) {
  const attempt = async (what, fn) => {
    try {
      return await fn();
    } catch (err) {
      warn(`failed to ${what}: ${messageOf(err)}`);
      return undefined;
    }
  };
  const provider = await attempt('create provider', () =>
    createProviderFn(config),
  );
  if (!provider) return undefined;
  const clearable = reason === CLEARABLE_REASON;
  const { resume, advice } = resumeText(storyId, reason, nextCommand);
  // Asked before the writes below, which would hide whose block it was.
  const own =
    clearable &&
    (await attempt(
      'read whose block the Story carries',
      async () =>
        !(await readBlocked(provider, storyId)) ||
        (await isClaimed(provider, storyId, claim)),
    ));
  const comment = await attempt('post friction comment', () =>
    upsertStructuredComment(
      provider,
      storyId,
      'friction',
      `### story-handoff blocked: ${reason}\n\n${detail}\n\n${advice}`,
    ),
  );
  const flipped = await attempt('flip agent::blocked', () =>
    transitionTicketState(provider, storyId, STATE_LABELS.BLOCKED, {
      block: { reason, phase: 'handoff', resume },
    }),
  );
  if (!own || !flipped || !comment?.commentId) return undefined;
  const eventId = await attempt('read the block’s label event', () =>
    newestBlockEvent(provider, storyId),
  );
  return eventId ? { head, eventId, commentId: comment.commentId } : undefined;
}

/** Whether the branch has a commit `head` does not contain. */
const hasCommitSince = (ctx, head) =>
  Boolean(
    gitLine(ctx.git, ctx.cwd, ['rev-list', '--max-count=1', `${head}..HEAD`]),
  );

/**
 * Move the Story back to `agent::executing` when its block is the claimed one
 * and a new commit may answer it. The review history is left as it is, so a
 * finding that is still open blocks again. Never throws; a read or write that
 * fails keeps the claim for the next run.
 *
 * @param {object} ctx the run context; its `state` holds the claim.
 * @param {Function} createProviderFn
 */
export async function clearOwnBlock(ctx, createProviderFn) {
  const claim = ctx.state.reviewCapBlock;
  if (!claim || !hasCommitSince(ctx, claim.head)) return;
  try {
    const provider = createProviderFn(ctx.config);
    const blocked = await readBlocked(provider, ctx.storyId);
    if (blocked && (await isClaimed(provider, ctx.storyId, claim))) {
      await transitionTicketState(
        provider,
        ctx.storyId,
        STATE_LABELS.EXECUTING,
        { config: ctx.config },
      );
      ctx.progress(
        'BLOCK',
        `new commit since the review-cap block at ${claim.head.slice(0, 9)} — agent::blocked → agent::executing`,
      );
    } else if (blocked) {
      ctx.progress(
        'BLOCK',
        'agent::blocked stays: someone else has blocked the Story since the review-cap block',
      );
    }
    ctx.state.reviewCapBlock = undefined;
  } catch (err) {
    ctx.progress(
      'BLOCK',
      `could not clear the review-cap block: ${messageOf(err)}`,
    );
  }
}
