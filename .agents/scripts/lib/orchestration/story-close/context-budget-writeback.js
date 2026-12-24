/**
 * context-budget-writeback.js — what `baselines/context-budget.json` may move
 * to: the lower totals of a tree that measures under its recorded ones, so a
 * stale total cannot absorb the next growth, or a total an earlier handoff
 * round lowered and the branch needs again.
 *
 * Pure, and tier by tier: a tier that grew, or that records a path it no longer
 * contains, is left for `check-context-budget.js` to judge, and no total is
 * written above the base branch's.
 */

import {
  buildBaseline,
  diffBudget,
  MEASURED_TIERS,
} from '../../../check-context-budget.js';

export const CONTEXT_BUDGET_BASELINE = 'baselines/context-budget.json';

const totalOf = (baseline, tier) => baseline?.tiers?.[tier]?.totalBytes;

/** The committed envelope with `tiers` replaced, or a named reason not to write. */
function plan(committed, tiers, lines, idle) {
  const relPath = CONTEXT_BUDGET_BASELINE;
  if (lines.length === 0) return { relPath, reason: idle };
  return {
    relPath,
    envelope: {
      ...committed,
      generatedAt: new Date().toISOString(),
      tiers: { ...committed.tiers, ...tiers },
    },
    lines,
  };
}

const bytesLine = (tier, from, to) => `- ${tier}: ${from} -> ${to} bytes`;

/**
 * @param {{ committed: object, base: object, tierMap: object }} input
 *   `tierMap` is `resolveDocTiers` over the branch's tree.
 * @returns {import('./ratchet-shrink-writeback.js').BaselinePlan}
 */
export function planContextBudgetShrink({ committed, base, tierMap }) {
  const measured = buildBaseline(tierMap, committed.toleranceBytes).tiers;
  const diff = diffBudget(tierMap, committed);
  const unbacked = new Set(diff.absent.map((a) => a.tier));
  const lower = diff.shrunk.filter(({ tier }) => !unbacked.has(tier));
  const tiers = {};
  const lines = [];
  for (const { tier, current, baseline } of lower) {
    if (!(current <= totalOf(base, tier))) continue;
    tiers[tier] = measured[tier];
    lines.push(bytesLine(tier, baseline, current));
  }
  const idle = lower.length < diff.shrunk.length ? 'unbacked-row' : 'no-shrink';
  return plan(committed, tiers, lines, idle);
}

/** The base's own total, over the files the tier still holds. */
function baseTier(base, tier, measured) {
  const live = new Set(measured.files.map((f) => f.path));
  const { totalBytes, files = [] } = base.tiers[tier];
  return { totalBytes, files: files.filter((f) => live.has(f.path)) };
}

/**
 * @param {Parameters<typeof planContextBudgetShrink>[0]} input
 * @returns {import('./ratchet-shrink-writeback.js').BaselinePlan}
 */
export function planContextBudgetRestore({ committed, base, tierMap }) {
  const measured = buildBaseline(tierMap, committed.toleranceBytes).tiers;
  const tiers = {};
  const lines = [];
  for (const tier of MEASURED_TIERS) {
    const held = totalOf(committed, tier);
    const limit = totalOf(base, tier);
    const current = measured[tier].totalBytes;
    if (!(current > held && limit > held)) continue;
    tiers[tier] =
      current <= limit ? measured[tier] : baseTier(base, tier, measured[tier]);
    lines.push(bytesLine(tier, held, tiers[tier].totalBytes));
  }
  return plan(committed, tiers, lines, 'nothing-back');
}
