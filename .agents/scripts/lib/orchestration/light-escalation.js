/**
 * lib/orchestration/light-escalation.js — what the light path does when it
 * refuses a scope (verdicts live in `light-suitability`): record the refusal
 * as friction so ceilings can be recalibrated from evidence, and publish the
 * refused branch so cleanup cannot delete the only copy.
 * Telemetry failure never changes a verdict.
 */

import { getStoryBranch, gitSpawn } from '../git-utils.js';
import {
  emitRuntimeFriction,
  lightScopeRejectedCategory,
  RUNTIME_FRICTION_CATEGORIES,
} from '../observability/runtime-friction.js';

/**
 * `--amends` (with or without a leading `#`) as an issue number, else `null`. The only
 * Story a gate-stage refusal can be attributed to (no receipt exists yet);
 * never fabricate one.
 */
function normalizeAmendsId(amends) {
  const match = /^#?(\d+)$/.exec(String(amends ?? '').trim());
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * @param {{
 *   gate: object,
 *   amends?: unknown,
 *   recordFrictionFn?: typeof recordScopeFriction,
 * }} args
 */
export async function recordGateRefusal({
  gate,
  amends,
  emitFn,
  recordFrictionFn = recordScopeFriction,
} = {}) {
  return recordFrictionFn({
    emitFn,
    storyId: normalizeAmendsId(amends),
    surface: 'suitability-gate',
    reasons: gate?.outcome?.reasons ?? [],
    details: {
      action: gate?.action ?? null,
      code: gate?.suitability?.shape?.code ?? null,
    },
  });
}

/**
 * @param {{
 *   storyId: number,
 *   result: object,
 *   preservation?: ReturnType<typeof preserveRefusedWork>,
 *   config?: object,
 *   emitFn?: typeof emitRuntimeFriction,
 * }} args
 */
export async function recordDiffRefusal({
  storyId,
  result,
  preservation,
  config,
  emitFn,
}) {
  const { refusalClass, magnitude } = result;
  return recordScopeFriction({
    emitFn,
    config,
    storyId,
    surface: 'diff-backstop',
    tool: 'story-handoff',
    category: lightScopeRejectedCategory(refusalClass),
    reasons: result.reasons,
    details: {
      fileCount: result.fileCount,
      implFiles: magnitude?.implFiles ?? null,
      implLines: magnitude?.implLines ?? null,
      implAdded: magnitude?.implAdded ?? null,
      ceilings: result.ceilings,
      classes: result.classes,
      // Unpreserved work is a worse event; the roll-up must tell them apart.
      preserved: preservation?.preserved ?? null,
      refusalClass,
    },
  });
}

/**
 * Push a refused run's branch to `origin` (no PR, no merge): a branch with
 * no remote ref is what cleanup sweeps treat as disposable. Total and
 * idempotent; a push failure is reported, never thrown.
 *
 * @param {{
 *   storyId: number,
 *   cwd?: string,
 *   gitFn?: typeof gitSpawn,
 * }} args
 * @returns {{
 *   preserved: boolean,
 *   branch: string,
 *   remoteRef: string|null,
 *   detail: string,
 * }}
 */
export function preserveRefusedWork({
  storyId,
  cwd = process.cwd(),
  gitFn = gitSpawn,
} = {}) {
  const branch = getStoryBranch(storyId);
  const unpreserved = (detail) => ({
    preserved: false,
    branch,
    remoteRef: null,
    detail,
  });
  let result;
  try {
    result = gitFn(cwd, 'push', '--set-upstream', 'origin', branch);
  } catch (err) {
    return unpreserved(
      `could not publish ${branch}: ${err?.message ?? err} — the finished work is LOCAL ONLY; push it before any branch cleanup runs`,
    );
  }
  if (result?.status !== 0) {
    return unpreserved(
      `could not publish ${branch}: ${result?.stderr || 'git push failed'} — the finished work is LOCAL ONLY; push it before any branch cleanup runs`,
    );
  }
  return {
    preserved: true,
    branch,
    remoteRef: `origin/${branch}`,
    detail: `refused work preserved on origin/${branch} — the branch is no longer the only copy`,
  };
}

/**
 * Never throws; `false` when the signals surface is unavailable.
 * `category` defaults to the unclassified bucket (gate refusals precede any
 * diff).
 *
 * @param {{
 *   storyId?: number|null,
 *   surface: string,
 *   tool?: string,
 *   category?: string,
 *   reasons?: string[],
 *   details?: object,
 *   config?: object,
 *   emitFn?: typeof emitRuntimeFriction,
 * }} args `category` defaults to the unclassified bucket (gate refusals
 *   precede any diff).
 */
async function recordScopeFriction({
  storyId,
  surface,
  tool = 'deliver-light',
  category = RUNTIME_FRICTION_CATEGORIES.LIGHT_SCOPE_REJECTED,
  reasons = [],
  details = {},
  config,
  emitFn,
} = {}) {
  const emit = emitFn ?? emitRuntimeFriction;
  try {
    return await emit({
      storyId,
      category,
      tool,
      config,
      details: { surface, reasons, ...details },
    });
  } catch {
    return false;
  }
}
