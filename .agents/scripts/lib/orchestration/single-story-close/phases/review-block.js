import { Logger } from '../../../Logger.js';
import {
  STATE_LABELS,
  transitionTicketState,
  upsertStructuredComment,
} from '../../ticketing.js';

/** What halted: the no-verdict cause, or the review cap a CRITICAL reached. */
function haltLines({ prUrl, criticalCount, noVerdictReason, capReason }) {
  if (noVerdictReason) {
    return [
      `The Story-scope review on ${prUrl} produced **no verdict** for part or all of the diff, and \`delivery.codeReview.onNoVerdict\` is \`block\`.`,
      '',
      noVerdictReason,
    ];
  }
  return [
    `The Story-scope review reported **${criticalCount} critical blocker(s)** on ${prUrl} and the Story's review cap is reached:`,
    '',
    capReason,
  ];
}

/** @param {{ prUrl: string, criticalCount: number, noVerdictReason?: string|null, capReason?: string|null }} halt */
function blockBody(halt) {
  return [
    '### Code review blocked delivery',
    '',
    ...haltLines(halt),
    '',
    'If you have reviewed a finding and judged it wrong, re-run close with',
    '`--override-review-block "<reason>"` rather than merging by hand — see',
    '`phases/review-override.js`. The override is recorded on the Story, on the',
    'PR, and as friction telemetry.',
  ].join('\n');
}

function reviewBlock({ noVerdictReason, prUrl }) {
  const reason = noVerdictReason ? 'review-no-verdict' : 'review-cap';
  return { block: { reason, phase: 'review', prUrl } };
}

/**
 * Record an operator-owned review halt (no verdict, or the review cap) as
 * authoritative blocked state before close returns non-zero.
 */
export async function handleCriticalReviewBlock({
  provider,
  storyId,
  ...halt
}) {
  await postFriction(provider, storyId, halt);
  await blockStory(provider, storyId, halt);
}

async function postFriction(provider, storyId, halt) {
  try {
    await upsertStructuredComment(
      provider,
      storyId,
      'friction',
      blockBody(halt),
    );
  } catch (err) {
    Logger.warn(
      `[single-story-close] failed to post review-block friction: ${err?.message ?? err}`,
    );
  }
}

/** Canonical mutator, not a bare label write, so the Projects v2 column syncs. */
async function blockStory(provider, storyId, halt) {
  try {
    await transitionTicketState(
      provider,
      storyId,
      STATE_LABELS.BLOCKED,
      reviewBlock(halt),
    );
  } catch (err) {
    Logger.warn(
      `[single-story-close] failed to block Story after review halt: ${err?.message ?? err}`,
    );
  }
}
