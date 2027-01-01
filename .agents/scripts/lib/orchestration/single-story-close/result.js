import { isDeferredToCi } from '../../close-validation/base-sync-revalidation.js';
import { BASELINES_GATE_NAMES } from '../../close-validation/gates.js';
import { Logger } from '../../Logger.js';
import { recordCloseTelemetry } from '../../observability/close-telemetry.js';
import { finishCloseTerminal } from '../../observability/story-outcome.js';
import { emitTerseResult } from '../../observability/terse-result.js';
import { reviewGateValue } from '../review-providers/degraded-gates.js';
import { stageTitle } from '../run-session-title.js';
import {
  buildTerminalEnvelope,
  emitTerminalEnvelope,
  NEXT_COMMANDS,
} from '../story-deliver-terminal.js';
import { deriveCloseNote } from './close-note.js';

const progress = Logger.createProgress('single-story-close', { stderr: true });

const UNTIMED = Object.freeze({ stamp() {} });

/**
 * A failed close leaves its labels untouched and the session fixes and
 * re-runs it, so it is still landing; escalated has no Story to title.
 */
const CLOSE_EVENTS = Object.freeze({
  landed: 'delivered',
  pending: 'landing',
  failed: 'landing',
  blocked: 'blocked',
});

/** A block the session clears itself leaves the Story at `agent::closing`. */
function closeEvent(terminal) {
  return terminal?.blocked?.recovery === 'agent'
    ? CLOSE_EVENTS.pending
    : CLOSE_EVENTS[terminal?.status];
}

/**
 * The session title a close terminal envelope carries. Without a
 * `ticketTitle` (a crash, or an ending before the Story was read) it has the
 * id alone.
 *
 * @param {{ status?: string, storyId?: number | null, blocked?: { recovery?: string } | null }} terminal
 * @param {string | null} [ticketTitle]
 * @returns {{ title: string, apply: true } | null} null when titles are off or the status has no stage
 */
export function closeTitle(config, terminal, ticketTitle) {
  const event = closeEvent(terminal);
  if (!event || !terminal.storyId) return null;
  return stageTitle(config, event, { ids: [terminal.storyId], ticketTitle });
}

/**
 * The operator choices a close ending offers as its closing question; only a
 * block has one (resume once it clears). Independent of session titles.
 *
 * @param {{ status?: string, storyId?: number | null }} terminal
 * @returns {Array<{ label: string, command: string }>}
 */
function closeNextActions(terminal) {
  if (terminal?.status !== 'blocked' || !terminal.storyId) return [];
  return [
    {
      label: 'Resume delivery',
      command: `/mandrel-deliver ${terminal.storyId}`,
    },
  ];
}

/** No worker figures: an inline close, or an ending before they resolve. */
const NO_WORKER = Object.freeze({
  workerTokens: null,
  workerModel: null,
});

/**
 * The single terminal writer: the retry signal, the result summary (with its
 * `telemetry`), the envelope callers parse, and terminal friction — so no
 * ending can forget one. It stamps `sessionTitle` onto the terminal the caller
 * returns, with `nextActions`, so the emitted and returned envelopes agree. Must be awaited: the
 * CLI `process.exit`s as soon as `main` resolves.
 */
export async function emitTerminal({
  terminal,
  result,
  config,
  phaseTimer = UNTIMED,
  worker = NO_WORKER,
  provider,
  storyTitle,
}) {
  terminal.sessionTitle = closeTitle(config, terminal, storyTitle);
  terminal.nextActions = closeNextActions(terminal);
  phaseTimer.stamp(terminal);
  await recordCloseTelemetry({ terminal, result, config, ...worker });
  if (result) {
    emitTerseResult({
      label: 'STORY CLOSE RESULT',
      result,
      scope: result.storyId,
      summary: {
        storyId: result.storyId,
        action: result.action,
        reason: result.reason,
        prNumber: result.prNumber,
        status: terminal?.status,
      },
    });
  }
  emitTerminalEnvelope(terminal, { config });
  await finishCloseTerminal({ terminal, result, config, worker, provider });
}

/**
 * @returns {{ storyId: number, standalone: true, action: 'noop', reason: string }}
 */
function noopResult(storyId, reason) {
  return { storyId, standalone: true, action: 'noop', reason };
}

/** Close reasons meaning nothing merged — superseded or abandoned. */
const UNLANDED_CLOSE_REASONS = new Set(['not_planned', 'duplicate']);

/**
 * Terminal for an already-closed Story. `not_planned` / `duplicate` mean
 * nothing merged, so it fails rather than reporting `landed` (which would
 * also unblock dependents); `completed` or null (GitHub's default) reads as
 * landed.
 */
export async function alreadyClosedResult({
  storyId,
  stateReason = null,
  storyTitle,
  config,
  worker = NO_WORKER,
}) {
  if (UNLANDED_CLOSE_REASONS.has(stateReason)) {
    progress(
      'NOOP',
      `Story #${storyId} is closed as not planned — nothing to land.`,
    );
    const result = noopResult(storyId, 'closed-not-planned');
    const terminal = buildTerminalEnvelope({
      storyId,
      status: 'failed',
      phase: 'init',
      failure: {
        reason:
          `Story #${storyId} is closed as not planned (superseded or abandoned) — ` +
          'there is nothing to land. Re-plan it as a new Story, or pass a Story that is still open.',
      },
      nextCommand: null,
      elapsedSeconds: 0,
    });
    await emitTerminal({ terminal, result, config, worker, storyTitle });
    return { success: false, result, terminal };
  }

  progress('NOOP', `Story #${storyId} is already closed. Nothing to do.`);
  const result = noopResult(storyId, 'already-closed');
  const terminal = buildTerminalEnvelope({
    storyId,
    status: 'landed',
    phase: 'done',
    nextCommand: null,
    elapsedSeconds: 0,
  });
  await emitTerminal({ terminal, result, config, worker, storyTitle });
  return { success: true, result, terminal };
}

/** An auth fault only an operator clears; the preflight flipped `agent::blocked`. */
const PREFLIGHT_BLOCK_CLASS = 'graphql-auth';

/**
 * Returned, not thrown: a classified block, not a crash (a throw surfaces as
 * `failed`). The next command is the same close.
 *
 * @param {{ storyId: number, preflight: { verdict: string, reason: string },
 *   config: object, startedAtMs: number, storyTitle?: string }} args
 * @returns {Promise<{ success: false, result: object, terminal: object }>}
 */
export async function preflightBlockedResult({
  storyId,
  preflight,
  config,
  startedAtMs,
  storyTitle,
  worker = NO_WORKER,
}) {
  const result = noopResult(storyId, `graphql-preflight-${preflight.verdict}`);
  const terminal = buildTerminalEnvelope({
    storyId,
    status: 'blocked',
    phase: 'init',
    blocked: {
      blockClass: PREFLIGHT_BLOCK_CLASS,
      reason: preflight.reason,
      frictionCommentId: null,
    },
    nextCommand: NEXT_COMMANDS.close(storyId),
    elapsedSeconds: elapsedSecondsSince(startedAtMs),
  });
  await emitTerminal({ terminal, result, config, worker, storyTitle });
  return { success: false, result, terminal };
}

/**
 * The split baselines gates, by name; only registered ones, never a phantom key.
 *
 * @param {Record<string, string>|null|undefined} validationGates
 * @returns {Record<string, string>}
 */
function baselinesEnvelopeGates(validationGates) {
  const registered = Object.values(BASELINES_GATE_NAMES);
  const out = {};
  for (const [name, outcome] of Object.entries(validationGates ?? {})) {
    if (registered.includes(name)) out[name] = outcome;
  }
  return out;
}

/**
 * Every gate deferred to CI: the one outcome a reviewer must see by name.
 *
 * @param {Record<string, string>|null|undefined} validationGates
 * @returns {Record<string, string>}
 */
function deferredGates(validationGates) {
  const out = {};
  for (const [name, outcome] of Object.entries(validationGates ?? {})) {
    if (outcome === 'deferred') out[name] = outcome;
  }
  return out;
}

/**
 * Derived from the review's degradation kinds, never the bare `degraded` flag;
 * `skipped` when this run reviewed nothing (an already-merged PR).
 *
 * @param {ReadonlyArray<object>} [reviewDegradations]
 */
function codeReviewGate(reviewOverride, reviewDegradations, reviewSkipped) {
  if (isUnreviewed(reviewOverride, reviewSkipped)) return 'skipped';
  return reviewGateValue(reviewDegradations, { overridden: !!reviewOverride });
}

const isUnreviewed = (reviewOverride, reviewSkipped) =>
  !reviewOverride && !!reviewSkipped;

function validationGate({ skipValidation }, revalidation) {
  if (skipValidation) return 'skipped';
  return isDeferredToCi(revalidation) ? 'deferred' : 'passed';
}

/**
 * @param {{ skipValidation?: boolean, skipSync?: boolean }} options
 * @param {Record<string, string>|null} validationGates
 * @param {ReadonlyArray<object>} [reviewDegradations]
 * @param {{ reviewSkipped?: boolean, revalidation?: object|null }} [run]
 * @returns {Record<string, string>}
 */
export function closeEnvelopeGates(
  options,
  validationGates,
  reviewOverride,
  reviewDegradations,
  { reviewSkipped = false, revalidation = null } = {},
) {
  return {
    validation: validationGate(options, revalidation),
    ...baselinesEnvelopeGates(validationGates),
    ...deferredGates(validationGates),
    baseSync: options.skipSync ? 'skipped' : 'passed',
    codeReview: codeReviewGate(
      reviewOverride,
      reviewDegradations,
      reviewSkipped,
    ),
  };
}

/**
 * Did this run OBSERVE the merge — confirmed, merged-but-flip-failed, or
 * direct-merged? Observation only, never intent.
 *
 * @param {{ waitOutcome?: object|null, directMerged?: boolean }} args
 */
export function deriveObservedMerge({
  waitOutcome = null,
  directMerged = false,
}) {
  return (
    waitOutcome?.confirmed === true ||
    waitOutcome?.mergedFlipFailed === true ||
    directMerged === true
  );
}

export function closeResult({
  storyId,
  storyBranch,
  baseBranch,
  prUrl,
  prNumber,
  autoMergeEnabled,
  autoMergeReason,
  worktreeReaped = false,
  leaseReleased,
  localCleanupDeferred = false,
  directMerged = false,
  waitedForMerge = false,
  merged = false,
  landCompleted = merged,
  pushOutcome,
}) {
  return {
    storyId,
    standalone: true,
    storyBranch,
    baseBranch,
    prUrl,
    prNumber,
    pushed: true,
    pushOutcome,
    autoMergeEnabled,
    autoMergeReason,
    worktreeReaped,
    leaseReleased,
    // `gh`'s local branch delete failed while the remote merge/arm stood.
    localCleanupDeferred,
    // No native auto-merge, so the arm squash-merged directly.
    directMerged,
    waitedForMerge,
    merged,
    // Never from `waitedForMerge`; `merged` can be true without a completed land.
    note: deriveCloseNote({
      merged,
      directMerged,
      autoMergeEnabled,
      landCompleted,
    }),
  };
}

export function elapsedSecondsSince(startedAtMs) {
  return Math.round((Date.now() - startedAtMs) / 1000);
}
