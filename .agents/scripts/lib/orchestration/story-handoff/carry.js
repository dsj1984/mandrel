/**
 * The two carry rules between runs: results recorded at a commit with HEAD's
 * tree hold at HEAD, and a typecheck or lint credit survives commits that touch
 * only `baselines/`. `format` re-runs there: the worker's own commit may have
 * left one of those files unformatted.
 */

import { getPostSeatChecks } from '../../config/handoff.js';
import { getQuality } from '../../config/quality.js';
import { hashCommandConfig } from '../../validation-evidence.js';
import { carryCredit } from '../handoff-gates.js';
import { gitLine } from './shared.js';

/**
 * State keys holding the commit a step result was recorded at, by step.
 * `crapFloorHead` and `timeoutHead` record an acknowledgement, never re-keyed.
 */
const RESULT_MARKERS = Object.freeze({
  preflightHead: 'preflight',
  bankHead: 'bank-lower-baselines',
  verifyHead: 'verify',
  staticSeatHead: 'seat-static',
  seatHead: 'seat',
  creditHead: 'credited-run',
  coverageDeferredHead: 'credited-run',
  postCaptureHead: 'post-capture',
});

function treeOf(ctx, sha) {
  return gitLine(ctx.git, ctx.cwd, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${sha}^{tree}`,
  ]);
}

/** `sha => boolean`: a resolvable commit other than HEAD with HEAD's tree. */
function sameTreeAsHead(ctx) {
  const trees = new Map();
  const tree = (sha) => {
    if (!trees.has(sha)) trees.set(sha, treeOf(ctx, sha) || null);
    return trees.get(sha);
  };
  const headTree = tree(ctx.head);
  return (sha) =>
    Boolean(headTree) &&
    typeof sha === 'string' &&
    sha !== ctx.head &&
    tree(sha) === headTree;
}

function rekeyCredits(ctx, sameTree, moved) {
  const credits = ctx.state.preflightCredits ?? {};
  for (const [gateName, credit] of Object.entries(credits)) {
    if (!sameTree(credit?.head)) continue;
    moved.from ??= credit.head;
    credits[gateName] = carryCredit(ctx, gateName, credit);
    moved.carried.add(gateName);
  }
}

/**
 * Re-key every result marker recorded at a same-tree commit onto HEAD, so
 * each step takes its same-HEAD skip; credits re-key through `carryCredit`,
 * so close's evidence lookup at HEAD matches.
 *
 * @returns {{ reason: 'same-tree', from: string, carried: string[] }|null}
 */
function rekeySameTree(ctx) {
  const { state } = ctx;
  const sameTree = sameTreeAsHead(ctx);
  const moved = { from: null, carried: new Set() };
  const rekey = (holder, key, name) => {
    if (!sameTree(holder?.[key])) return;
    moved.from ??= holder[key];
    holder[key] = ctx.head;
    moved.carried.add(name);
  };
  for (const [key, name] of Object.entries(RESULT_MARKERS)) {
    rekey(state, key, name);
  }
  rekey(state.creditTimings, 'head', 'credited-run');
  rekey(state.heldLint, 'head', 'lint');
  rekeyCredits(ctx, sameTree, moved);
  if (!moved.from) return null;
  return { reason: 'same-tree', from: moved.from, carried: [...moved.carried] };
}

/** After a settled base merge, results recorded at a same-tree commit hold at HEAD. */
export function settleSameTree(ctx) {
  const carry = rekeySameTree(ctx);
  if (!carry) return;
  ctx.carry = carry;
  ctx.progress(
    'carry',
    `same tree as ${carry.from.slice(0, 12)}: ${carry.carried.join(', ')} re-keyed to HEAD`,
  );
}

/** A skip honoured by a same-tree re-key is a credit skip naming that commit. */
export function sameTreeSkip(ctx, result) {
  const carry = ctx.carry;
  if (carry?.reason !== 'same-tree' || result.outcome !== 'skipped') {
    return result;
  }
  if (!carry.carried.includes(result.name)) return result;
  return {
    ...result,
    detail: `${result.detail} (same tree as ${carry.from.slice(0, 12)})`,
    skippedByCredit: true,
  };
}

/** A non-empty change set wholly under `baselines/`, as the seat commit judges one. */
function isBaselinesOnly(paths) {
  return paths.length > 0 && paths.every((p) => p.startsWith('baselines/'));
}

function baselinesOnlySince(ctx, sha) {
  const diff = gitLine(ctx.git, ctx.cwd, [
    'diff',
    '--name-only',
    sha,
    ctx.head,
  ]);
  return diff !== null && isBaselinesOnly(diff.split(/\r?\n/).filter(Boolean));
}

/** Lint may read baselines once ratchets ride it or post-seat checks hold it. */
function lintReadsBaselines(config) {
  const { coveredByLint } = getQuality(config).ratchets;
  return coveredByLint.length > 0 || getPostSeatChecks(config).length > 0;
}

function mayCarry(ctx, check) {
  if (check.held) return false;
  if (check.key === 'typecheck') return true;
  return check.key === 'lint' && !lintReadsBaselines(ctx.config);
}

function carriesTo(ctx, check, credit) {
  if (!credit || credit.head === ctx.head || !mayCarry(ctx, check)) {
    return false;
  }
  const hash = hashCommandConfig({ ...check.deposit, cwd: ctx.cwd });
  return credit.configHash === hash && baselinesOnlySince(ctx, credit.head);
}

/**
 * Keep each prior credit a baselines-only change since its commit cannot
 * void, re-keyed to HEAD in `ctx.state.preflightCredits`.
 *
 * @returns {string[]} the check keys that need no spawn.
 */
export function carryBaselinesOnly(ctx, prior, checks) {
  if (ctx.reportAll) return [];
  const credits = ctx.state.preflightCredits;
  for (const check of checks) {
    if (carriesTo(ctx, check, prior[check.key])) {
      credits[check.key] = carryCredit(ctx, check.key, prior[check.key]);
    }
  }
  const carried = Object.keys(credits).filter(
    (key) => credits[key].head === ctx.head,
  );
  if (carried.length === 0) return carried;
  ctx.carry ??= {
    reason: 'baselines-only',
    from: prior[carried[0]].head,
    carried,
  };
  ctx.progress(
    'preflight',
    `⏭ ${carried.join(', ')} carried: only baselines/ changed`,
  );
  return carried;
}
