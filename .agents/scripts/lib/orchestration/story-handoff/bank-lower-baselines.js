/**
 * The two steps that move the ratchet baselines no `--seat-missing` pass
 * writes: context-budget totals, dead-export rows and cyclomatic rows.
 *
 * `bank-lower-baselines` runs after a clean preflight and commits what the
 * branch lowered. `restore-banked` runs before the checks of a later round and
 * commits back what an earlier one lowered and the branch needs again, because
 * lint and CI judge the committed file. Neither writes above the base branch,
 * and neither can fail the handoff: a refusal leaves the files as they were.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveDocTiers } from '../../doc-tiers.js';
import { readJsonBaseline } from '../../gates/baseline-store.js';
import {
  boundBody,
  describeCommitRefusal,
} from '../story-close/commit-body.js';
import {
  CONTEXT_BUDGET_BASELINE,
  planContextBudgetRestore,
  planContextBudgetShrink,
} from '../story-close/context-budget-writeback.js';
import {
  BANKED_RATCHETS,
  isBelowBase,
  planRatchetRestore,
  planRatchetShrink,
  rescoreReport,
} from '../story-close/ratchet-shrink-writeback.js';
import { runRatchet, settleReport } from './ratchet-run.js';
import { rekeyOverCommit } from './seat-commit.js';
import { creditSkip, gitLine, ran, skipped } from './shared.js';

const BANK = 'bank-lower-baselines';
const RESTORE = 'restore-banked';

/** Reasons that only say there was nothing to write. */
const IDLE = new Set(['no-baseline', 'no-shrink', 'nothing-back']);

function readBaseBaseline(ctx, relPath) {
  const ref = `origin/${ctx.baseBranch}:${relPath}`;
  try {
    return JSON.parse(gitLine(ctx.git, ctx.cwd, ['show', ref]));
  } catch {
    return null;
  }
}

/**
 * The committed file and the base branch's, or a reason to leave it alone.
 *
 * @param {(baseline: object) => boolean} usable
 */
function readPair(ctx, relPath, usable) {
  const file = path.join(ctx.cwd, relPath);
  if (!fs.existsSync(file)) return { reason: 'no-baseline' };
  const committed = readJsonBaseline(file);
  if (!committed || !usable(committed)) return { reason: 'unreadable' };
  const base = readBaseBaseline(ctx, relPath);
  if (!base || !usable(base)) return { reason: 'unreadable on the base' };
  return { committed, base };
}

const hasRows = (baseline) => Array.isArray(baseline.rows);
const hasTiers = (baseline) => Boolean(baseline.tiers);

/** Any throw while planning one file is that file's named skip. */
async function planFile(relPath, plan) {
  try {
    const planned = await plan();
    return { relPath, ...planned };
  } catch (err) {
    return { relPath, reason: err?.message ?? String(err) };
  }
}

function planBudget(ctx, planner) {
  return planFile(CONTEXT_BUDGET_BASELINE, () => {
    const pair = readPair(ctx, CONTEXT_BUDGET_BASELINE, hasTiers);
    if (pair.reason) return pair;
    const tierMap = resolveDocTiers(ctx.config, { root: ctx.cwd });
    return planner({ ...pair, tierMap });
  });
}

function planShrink(ctx, ratchet) {
  return planFile(ratchet.baseline, async () => {
    const pair = readPair(ctx, ratchet.baseline, hasRows);
    if (pair.reason) return pair;
    if (pair.committed.rows.length === 0) return { reason: 'no-shrink' };
    const run = await runRatchet(ctx, ratchet, {
      logName: `bank-${ratchet.key}`,
    });
    if (!run.report) return { reason: `no report (exit ${run.status})` };
    return planRatchetShrink(ratchet, { ...pair, report: run.report });
  });
}

/**
 * A cyclomatic scan scores the changed files and the baseline's own: hand it
 * the base's rows too, or a file reverted to the base would go unseen.
 */
function scanScope(ctx, { key }, { committed, base }) {
  if (key !== 'cyclomatic') return [];
  const rows = [...base.rows, ...committed.rows];
  const file = ctx.writeEvidence(
    'restore-cyclomatic-scope',
    JSON.stringify({ ...committed, rows }),
  );
  return ['--baseline', file];
}

/** @returns {Promise<{ ratchet: object, committed: object }|{ reason: string }>} */
function planRestore(ctx, ratchet) {
  return planFile(ratchet.baseline, async () => {
    const pair = readPair(ctx, ratchet.baseline, hasRows);
    if (pair.reason) return pair;
    if (!isBelowBase(ratchet, pair.committed, pair.base)) {
      return { reason: 'nothing-back' };
    }
    const run = await runRatchet(ctx, ratchet, {
      logName: `restore-${ratchet.key}`,
      extra: scanScope(ctx, ratchet, pair),
    });
    if (!run.report || run.report.knipError) return { reason: 'nothing-back' };
    const plan = planRatchetRestore(ratchet, { ...pair, report: run.report });
    return { ...plan, ratchet, committed: pair.committed };
  });
}

/** The file's own indent, so a project's formatter still accepts it. */
function serialize(file, envelope) {
  const indent = /^\{\r?\n([ \t]+)/.exec(fs.readFileSync(file, 'utf8'))?.[1];
  return `${JSON.stringify(envelope, null, indent ?? 2)}\n`;
}

/** @returns {string|null} why nothing was committed. */
function writeAndCommit(ctx, plans, { subject, intro }) {
  try {
    for (const { relPath, envelope } of plans) {
      const file = path.join(ctx.cwd, relPath);
      fs.writeFileSync(file, serialize(file, envelope));
    }
  } catch (err) {
    return `write failed: ${err?.message ?? err}`;
  }
  const paths = plans.map((p) => p.relPath);
  const added = ctx.git(ctx.cwd, 'add', '--', ...paths);
  const body = plans.flatMap((p) => ['', `${p.relPath}:`, ...p.lines]);
  const message = [
    '-m',
    `chore(baselines): baseline-refresh: ${subject} (refs #${ctx.storyId})`,
    '-m',
    boundBody([...intro, ...body].join('\n')),
  ];
  const res =
    added?.status === 0
      ? ctx.git(ctx.cwd, 'commit', ...message, '--', ...paths)
      : added;
  if (res?.status === 0) return null;
  return describeCommitRefusal(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
}

/** One commit of every plan, or none: a refusal restores each file. */
function commitPlans(ctx, plans, step) {
  const paths = plans.map((p) => p.relPath);
  const refused = writeAndCommit(ctx, plans, step);
  if (refused) {
    ctx.git(ctx.cwd, 'restore', '--staged', '--worktree', '--', ...paths);
    return refused;
  }
  rekeyOverCommit(ctx, { kinds: [], paths });
  return null;
}

const nameList = (plans) => plans.map((p) => p.relPath).join(', ');

/** The settled step: what it committed, and each file it had to leave, by name. */
function settle(ctx, name, { written, refused, plans, verb }) {
  const notes = plans
    .filter((p) => p.reason && !IDLE.has(p.reason))
    .map((p) => `${p.relPath}: ${p.reason}`);
  if (refused) {
    notes.unshift(`not committed, files left as they were: ${refused}`);
  }
  for (const note of notes) ctx.progress(name, `⚠️ ${note}`);
  const left = notes.length > 0 ? `; left alone: ${notes.join('; ')}` : '';
  return written.length > 0 && !refused
    ? ran(name, `${verb} ${nameList(written)} and committed them${left}`)
    : skipped(name, `nothing committed${left}`);
}

/**
 * Commit the lower totals and the rows the branch no longer needs, read off
 * the reports preflight produced; a ratchet it did not run is run here.
 */
export async function stepBankLowerBaselines(ctx) {
  if (ctx.state.bankHead === ctx.head) {
    return creditSkip(BANK, `already banked at ${ctx.head.slice(0, 12)}`);
  }
  const plans = [await planBudget(ctx, planContextBudgetShrink)];
  for (const ratchet of BANKED_RATCHETS) {
    plans.push(await planShrink(ctx, ratchet));
  }
  const written = plans.filter((p) => p.envelope);
  const clean = ctx.state.preflightHead === ctx.head;
  const refused =
    written.length > 0
      ? commitPlans(ctx, written, {
          subject: 'bank what this branch lowered',
          intro: [
            'Rows and totals this branch burnt down, written back so the ratchets',
            'hold no slack. Nothing is added or raised here.',
          ],
        })
      : null;
  if (!refused) ctx.state.bankHead = ctx.head;
  // The rows now read what the checks just measured, so preflight still holds.
  if (clean) ctx.state.preflightHead = ctx.head;
  return settle(ctx, BANK, { written, refused, plans, verb: 'lowered' });
}

/** Judge each check already run by the rows the committed file holds now. */
function rescoreRuns(ctx, plans, refused) {
  for (const { ratchet, committed, envelope } of plans) {
    if (!ratchet) continue;
    const { rows } = (!refused && envelope) || committed;
    const run = ctx.ratchetRuns[ratchet.key];
    const report = rescoreReport(ratchet, run.report, rows);
    ctx.ratchetRuns[ratchet.key] = settleReport(run, report);
  }
}

/** No result to report when no earlier round lowered anything needed again. */
export async function stepRestoreBanked(ctx) {
  if (ctx.state.preflightHead === ctx.head) return [];
  const plans = [await planBudget(ctx, planContextBudgetRestore)];
  for (const ratchet of BANKED_RATCHETS) {
    plans.push(await planRestore(ctx, ratchet));
  }
  const written = plans.filter((p) => p.envelope);
  const refused =
    written.length > 0
      ? commitPlans(ctx, written, {
          subject: 'put back what this branch needs again',
          intro: [
            'Rows and totals an earlier handoff round lowered, needed again by a later',
            'fix. None is above the base branch.',
          ],
        })
      : null;
  rescoreRuns(ctx, plans, refused);
  if (written.length === 0) return [];
  return settle(ctx, RESTORE, { written, refused, plans, verb: 'put back' });
}
