/**
 * runtime-friction.js — emit friction signals from what the runtime already
 * knows. Not via `gates/friction.js`, which drops records without an
 * `epicId` (every v2 Story has none). Best-effort: failures log and resolve
 * `false`.
 *
 * @module lib/observability/runtime-friction
 */

import crypto from 'node:crypto';
import { Logger } from '../Logger.js';
import { isValidTransition, VALID_TRANSITIONS } from '../label-constants.js';
import { appendSignal } from './signals-writer.js';

/**
 * Readers count by exact category string, so each is one coarse bucket per
 * failure mode.
 */
export const RUNTIME_FRICTION_CATEGORIES = Object.freeze({
  STORY_BLOCKED: 'story-blocked',
  CLOSE_FAILED: 'close-failed',
  MERGE_WAIT_EXHAUSTED: 'merge-wait-exhausted',
  /** A tool failed to execute — kept out of code-finding severity tiers. */
  TOOL_DEGRADED: 'tool-degraded',
  LIGHT_SCOPE_REJECTED: 'light-scope-rejected',
  /** A critical code-review halt, attributed to the provider(s) that raised it. */
  REVIEW_BLOCKED: 'review-blocked',
  /** A human shipped over a review blocker; a rising count means miscalibration. */
  REVIEW_BLOCK_OVERRIDDEN: 'review-block-overridden',
  /** An `agent::*` flip outside `VALID_TRANSITIONS`; observed, never refused. */
  INVALID_AGENT_TRANSITION: 'invalid-agent-transition',
  /** A Story landed without close; the land tail supplied its review record. */
  REVIEW_RECORDED_AT_LAND: 'review-recorded-at-land',
  /** A held CRITICAL reached the base branch with no override record. */
  REVIEW_CRITICAL_MERGED: 'review-critical-merged',
  /** A credited suite lost workers to host memory (consumer exit 77). */
  HOST_RESOURCES: 'host-resources',
});

/**
 * The refusal class rides in the category because readers count by it; a
 * class-less refusal keeps the bare category.
 *
 * @param {string|null} [refusalClass] A
 *   {@link module:lib/orchestration/light-suitability.LIGHT_REFUSAL_CLASSES}
 *   value, or nullish for the unclassified refusal.
 */
export function lightScopeRejectedCategory(refusalClass) {
  const suffix = typeof refusalClass === 'string' ? refusalClass.trim() : '';
  const base = RUNTIME_FRICTION_CATEGORIES.LIGHT_SCOPE_REJECTED;
  return suffix === '' ? base : `${base}-${suffix}`;
}

const REASON_PREVIEW_LIMIT = 500;

function preview(value) {
  return String(value ?? '').slice(0, REASON_PREVIEW_LIMIT);
}

function positiveIntOrNull(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Append one `friction` record. Never throws.
 *
 * @returns {Promise<boolean>} true when a record was appended.
 */
export async function emitRuntimeFriction({
  storyId,
  epicId = null,
  category,
  tool,
  details = {},
  config,
} = {}) {
  const sid = positiveIntOrNull(storyId);
  if (sid === null) {
    return false;
  }
  if (typeof category !== 'string' || category.trim() === '') {
    Logger.warn('[runtime-friction] refusing to emit a category-less signal');
    return false;
  }

  const signal = {
    kind: 'friction',
    eventId: crypto.randomUUID(),
    ts: new Date().toISOString(),
    epicId: positiveIntOrNull(epicId),
    storyId: sid,
    category: category.trim(),
    emitter: { tool: tool || 'runtime-friction' },
    details: details && typeof details === 'object' ? details : {},
  };

  try {
    return await appendSignal({
      epicId: signal.epicId,
      storyId: sid,
      signal,
      config,
    });
  } catch (err) {
    Logger.warn(
      `[runtime-friction] append failed for Story #${sid} (${category}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Record an `agent::*` flip outside `VALID_TRANSITIONS` — observe-only, the
 * label write already happened, and this never throws. A self-transition is
 * an idempotent re-apply (resume, `--steal`, a rollback whose flip never
 * landed), not a fault. `allowed` names the targets the table admits.
 *
 * @param {number} storyId
 * @param {string|null} fromState  Prior state label, or null.
 * @param {string} toState
 * @param {{ config?: object }} [opts]
 * @returns {Promise<boolean>} true when a record was appended.
 */
export async function emitInvalidTransitionFriction(
  storyId,
  fromState,
  toState,
  opts,
) {
  if (fromState === toState || isValidTransition(fromState, toState)) {
    return false;
  }
  return emitRuntimeFriction({
    storyId,
    category: RUNTIME_FRICTION_CATEGORIES.INVALID_AGENT_TRANSITION,
    tool: 'transitionTicketState',
    details: {
      fromState,
      toState,
      allowed: VALID_TRANSITIONS[fromState] ?? [],
    },
    config: opts?.config,
  });
}

function closeFailedDetails(phase, failure) {
  const kinds = failure?.baselinesKinds;
  return {
    phase: phase ?? null,
    reason: preview(failure?.reason),
    ...(kinds ? { baselinesKinds: kinds } : {}),
  };
}

/**
 * The friction a terminal envelope implies; each incident is emitted from one
 * place only. `blocked` → null (the transition mutator emits it); `failed` →
 * `close-failed`; `pending` → `merge-wait-exhausted` only when the cumulative
 * budget is provably spent — a routine window rollover or an operator-merge
 * `pending` (no `waitBudget`) emits nothing.
 *
 * @param {object} envelope A `story-deliver-terminal` envelope.
 * @returns {{ category: string, details: object }|null}
 */
function frictionForTerminal(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const { status, phase, waitBudget, failure, pr } = envelope;

  if (status === 'failed') {
    return {
      category: RUNTIME_FRICTION_CATEGORIES.CLOSE_FAILED,
      details: closeFailedDetails(phase, failure),
    };
  }

  if (status === 'pending' && waitBudget) {
    const cumulativeSeconds = Number(waitBudget.cumulativeSeconds);
    const maxBudgetSeconds = Number(waitBudget.maxBudgetSeconds);
    if (
      !Number.isFinite(cumulativeSeconds) ||
      !Number.isFinite(maxBudgetSeconds) ||
      cumulativeSeconds < maxBudgetSeconds
    ) {
      return null;
    }
    return {
      category: RUNTIME_FRICTION_CATEGORIES.MERGE_WAIT_EXHAUSTED,
      details: {
        phase: phase ?? null,
        prNumber: pr?.number ?? null,
        checksStatus: pr?.checksStatus ?? null,
        waitedSeconds: waitBudget.waitedSeconds ?? null,
        cumulativeSeconds: waitBudget.cumulativeSeconds ?? null,
        maxBudgetSeconds: waitBudget.maxBudgetSeconds ?? null,
      },
    };
  }

  return null;
}

/**
 * `tool` must be the calling CLI's name: two CLIs emit terminal envelopes and
 * readers attribute by `emitter.tool`.
 *
 * @returns {Promise<boolean>} true when a record was appended.
 */
export async function emitTerminalFriction({
  envelope,
  tool = 'single-story-close',
  config,
} = {}) {
  const verdict = frictionForTerminal(envelope);
  if (!verdict) return false;
  return emitRuntimeFriction({
    storyId: envelope?.storyId,
    category: verdict.category,
    tool,
    details: verdict.details,
    config,
  });
}
