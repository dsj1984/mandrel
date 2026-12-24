/**
 * The envelope a close emits when a
 * phase throws, so a crashed close still reports which phase died and which
 * gates had run: `failed`, or `blocked` when the phase tagged the operator
 * block it already flipped (`err.closeBlock`).
 */

import { isDeferredToCi } from '../../close-validation/base-sync-revalidation.js';
import { BASELINES_GATE_NAMES } from '../../close-validation/gates.js';
import { Logger } from '../../Logger.js';
import {
  buildTerminalEnvelope,
  NEXT_COMMANDS,
} from '../story-deliver-terminal.js';

/**
 * The phase order `setPhase` walks; it MUST track `runPrePushPhases`, since
 * it decides which gates had cleared when a later phase died.
 */
const PHASE_ORDER = Object.freeze([
  'init',
  'wrong-tree-guard',
  'base-sync',
  'close-validation',
  'push',
  'pull-request',
  'code-review',
  'auto-merge',
  'confirm-merge',
  'post-land',
  'done',
]);

const GATE_PHASES = Object.freeze([
  ['validation', 'close-validation'],
  ['baseSync', 'base-sync'],
  ['codeReview', 'code-review'],
]);

/**
 * Baselines outcomes and CI deferrals the run actually observed
 * (`err.closeGates`) — reported, never reconstructed, so a gate the run never
 * registered cannot appear.
 *
 * @param {Record<string, string>|null|undefined} observedGates
 * @returns {Record<string, 'passed'|'failed'|'skipped'|'deferred'>}
 */
function namedGatesObserved(observedGates) {
  const registered = Object.values(BASELINES_GATE_NAMES);
  const out = {};
  for (const [name, outcome] of Object.entries(observedGates ?? {})) {
    if (registered.includes(name) || outcome === 'deferred') {
      out[name] = outcome;
    }
  }
  return out;
}

/**
 * Every gate's outcome, never omitted (a missing gate would read as passing);
 * an unreached or operator-skipped gate is `skipped`.
 *
 * @param {{ skipValidation?: boolean, skipSync?: boolean,
 *   observedGates?: Record<string, string>|null, revalidation?: object|null }} args
 * @returns {Record<string, 'passed'|'failed'|'skipped'|'deferred'>}
 */
export function gatesForFailedPhase(phase, args = {}) {
  const skipped = { validation: args.skipValidation, baseSync: args.skipSync };
  const cleared = {
    validation: isDeferredToCi(args.revalidation) ? 'deferred' : 'passed',
  };
  const failedAt = PHASE_ORDER.indexOf(phase);
  const gates = {};
  for (const [gate, gatePhase] of GATE_PHASES) {
    const at = PHASE_ORDER.indexOf(gatePhase);
    if (gatePhase === phase) gates[gate] = 'failed';
    else if (failedAt < 0 || at > failedAt) gates[gate] = 'skipped';
    else gates[gate] = skipped[gate] ? 'skipped' : (cleared[gate] ?? 'passed');
  }
  return { ...gates, ...namedGatesObserved(args.observedGates) };
}

function nextCommandFor(err, storyId) {
  const tagged = err?.closeNextCommand;
  return typeof tagged === 'string' ? tagged : NEXT_COMMANDS.recover(storyId);
}

function failureFor(err) {
  const kinds = err?.closeBaselinesKinds;
  return {
    reason: String(err?.message ?? err),
    ...(kinds?.length ? { baselinesKinds: kinds } : {}),
  };
}

/**
 * `failed`, or `blocked` for a phase that flipped `agent::blocked` and tagged
 * `err.closeBlock` (`{ blockClass, reason }`) so the envelope agrees with the
 * label.
 */
function outcomeFor(err) {
  const block = err?.closeBlock;
  if (!block) return { status: 'failed', failure: failureFor(err) };
  return {
    status: 'blocked',
    blocked: {
      blockClass: block.blockClass,
      reason: block.reason,
      frictionCommentId: block.frictionCommentId ?? null,
    },
  };
}

/**
 * Never throws: a build failure here must not replace the original error as
 * the run's reported cause, so it returns null and the caller rethrows.
 * `err.closePhase`, `err.closeGates` and `err.closeRevalidation` are tagged
 * by the runner; a phase
 * that knows its own resume (a handed-back base-sync conflict re-runs close)
 * tags `err.closeNextCommand`.
 *
 * @param {{ storyId?: string|number, skipValidation?: boolean, skipSync?: boolean }} args
 * @returns {object|null} null when the story id is unknown or assembly failed.
 */
export function failedTerminalFor(err, args = {}) {
  const phase = err?.closePhase ?? 'init';
  const storyId = Number(args.storyId);
  if (!Number.isInteger(storyId) || storyId <= 0) return null;
  try {
    return buildTerminalEnvelope({
      storyId,
      ...outcomeFor(err),
      phase,
      gates: gatesForFailedPhase(phase, {
        ...args,
        observedGates: err?.closeGates ?? null,
        revalidation: err?.closeRevalidation,
      }),
      revalidation: err?.closeRevalidation,
      nextCommand: nextCommandFor(err, storyId),
      elapsedSeconds: 0,
      phaseDurations: err?.closePhaseDurations ?? undefined,
    });
  } catch (buildErr) {
    Logger.error(
      `[single-story-close] ⚠️ Could not assemble the failed terminal envelope: ${buildErr?.message ?? buildErr}. Reporting the original failure instead.`,
    );
    return null;
  }
}
