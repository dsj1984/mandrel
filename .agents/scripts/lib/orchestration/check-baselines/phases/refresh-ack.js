/**
 * One-shot baseline refresh acknowledgment, scoped to the rows a tagged
 * commit actually refreshed.
 */

import { decodeEnvelope } from '../../../baselines/codec.js';
import { resolveKindRefreshOverrides } from '../../../baselines/env-overrides.js';
import {
  readBaseFromGit,
  readRangeCommitsTouchingFile,
} from '../../../baselines/git-base.js';
import { getKindModule } from '../../../baselines/kernel.js';
import {
  REFRESH_TAG,
  readRefreshKinds,
} from '../../../baselines/refresh-line.js';
import { Logger } from '../../../Logger.js';
import { applyTolerance } from './compare.js';
import { resolveBaselinePath } from './parse-args.js';

/**
 * Why `commit` acknowledges `kind`, else `null`: its subject contains the tag
 * (a substring, so commitlint still passes), or its body holds a
 * `Baseline-refresh:` key line naming the kind — the form a squash commit
 * built from the PR body carries. Duplication has no baseline file to say
 * which kind a tagged subject means, so only a body line names it.
 */
function refreshReason(commit, kind) {
  if (kind !== 'duplication' && commit.subject.includes(REFRESH_TAG)) {
    return `subject contains ${JSON.stringify(REFRESH_TAG)}`;
  }
  if (readRefreshKinds(commit.body).includes(kind)) {
    return `body line "Baseline-refresh:" names ${kind}`;
  }
  return null;
}

/**
 * Refresh trigger: env `<KIND>_REFRESH=1`, or a commit in `<baseRef>..HEAD`
 * that `refreshReason` accepts and whose diff touches the kind's baseline,
 * when the kind has one. One-shot: after merge the commit leaves the range.
 *
 * @returns {{ triggered: boolean, reasons: string[], envAcknowledged: boolean,
 *   refreshCommits: { sha: string, subject: string }[], baselinePath: string | null }}
 */
function resolveRefreshTrigger({ kind, gateBlock, cmp, cwd, env }) {
  const reasons = [];
  const { acknowledged: envAcknowledged, overrides } =
    resolveKindRefreshOverrides(kind, env);
  if (envAcknowledged) reasons.push(...overrides);

  const baselinePath = resolveBaselinePath(kind, gateBlock);
  const refreshCommits = [];
  const baseRef = cmp?.baseRef ?? null;
  if (baseRef && (baselinePath || cmp.scanAt)) {
    const commits = readRangeCommitsTouchingFile(baseRef, baselinePath, {
      cwd,
    });
    for (const commit of commits) {
      const why = refreshReason(commit, kind);
      if (why === null) continue;
      refreshCommits.push(commit);
      const touches = baselinePath ? `, touches ${baselinePath}` : '';
      reasons.push(`refresh commit "${commit.subject}" (${why}${touches})`);
    }
  }

  return {
    triggered: reasons.length > 0,
    reasons,
    envAcknowledged,
    refreshCommits,
    baselinePath,
  };
}

/**
 * Baseline rows at a ref; `null` (acknowledge nothing) when unreadable. An
 * absent blob reads as `{ rows: [] }` so a baseline-creating commit's `sha^`
 * read still works.
 *
 * @returns {{ rows: Array<object> }|null}
 */
function readRowsAtRef(ref, baselinePath, cwd) {
  let raw;
  try {
    raw = readBaseFromGit(ref, baselinePath, { cwd });
  } catch {
    return null;
  }
  if (raw === null) return { rows: [] };
  try {
    const payload = decodeEnvelope(JSON.parse(raw));
    return Array.isArray(payload?.rows) ? { rows: payload.rows } : null;
  } catch {
    return null;
  }
}

/**
 * Row keys the tagged commit itself rewrote (`sha^ → sha`, no tolerance). The
 * blob at the commit is a whole-file snapshot that also carries rows earlier
 * untagged commits lowered; only this diff attributes a row to the commit.
 *
 * @returns {Set<string>|null} null (acknowledge nothing) when unusable.
 */
function keysTouchedByCommit({ mod, rowsAtSha, rowsAtParent }) {
  try {
    const result = mod.compare({ rows: rowsAtSha }, { rows: rowsAtParent });
    return new Set(
      [
        ...(result?.regressions ?? []),
        ...(result?.improvements ?? []),
        ...(result?.additions ?? []),
      ].map((entry) => entry.key),
    );
  } catch {
    return null;
  }
}

/**
 * Classify head rows against a refresh commit's rows with the kind's own
 * `compare()` and tolerance. Keys always come out of `compare()`: `keyField`
 * is not the compare key (CRAP keys `path::method`). `ok` =
 * no worse since refresh; `drifted` = worse; additions are in neither.
 *
 * @returns {{ ok: string[], drifted: string[] } | null} null when the
 *   classifier is unusable, which acknowledges nothing.
 */
function classifyAgainstRefresh({ mod, headRows, refreshRows, tolerance }) {
  try {
    const result = mod.compare({ rows: headRows }, { rows: refreshRows });
    const tolerated = applyTolerance(
      {
        regressions: result?.regressions ?? [],
        improvements: result?.improvements ?? [],
        unchanged: result?.unchanged ?? [],
        additions: result?.additions ?? [],
      },
      tolerance ?? null,
      mod,
    );
    return {
      ok: [...tolerated.improvements, ...tolerated.unchanged].map((r) => r.key),
      drifted: tolerated.regressions.map((r) => r.key),
    };
  } catch {
    return null;
  }
}

/**
 * Duplication's form of {@link acknowledgeableKeys}: the newest refresh
 * commit accepts the rises its own tree holds, not a larger one since.
 *
 * @returns {Set<string>}
 */
function keysAcceptedByScan({ headBaseline, refreshCommits, cmp, tolerance }) {
  if (refreshCommits.length === 0) return new Set();
  const verdict = classifyAgainstRefresh({
    mod: cmp.kindModule,
    headRows: headBaseline.rows,
    refreshRows: cmp.scanAt(refreshCommits[0].sha).rows,
    tolerance,
  });
  return new Set(verdict?.ok);
}

/**
 * Regression keys a tagged commit acknowledges: in its blob, not drifted worse
 * since, and actually rewritten by that commit. Fails closed at every step.
 *
 * @returns {Set<string>}
 */
function acknowledgeableKeys({
  kind,
  headBaseline,
  refreshCommits,
  baselinePath,
  cwd,
  tolerance,
}) {
  const acknowledgeable = new Set();
  if (refreshCommits.length === 0) return acknowledgeable;
  if (typeof baselinePath !== 'string' || baselinePath.length === 0)
    return acknowledgeable;

  let mod;
  try {
    mod = getKindModule(kind);
  } catch {
    return acknowledgeable;
  }
  if (typeof mod?.compare !== 'function') return acknowledgeable;

  const headRows = Array.isArray(headBaseline?.rows) ? headBaseline.rows : [];
  // Newest-first: an older refresh never reopens a key a newer one ruled on.
  const decided = new Set();
  for (const { sha } of refreshCommits) {
    const atSha = readRowsAtRef(sha, baselinePath, cwd);
    const atParent = readRowsAtRef(`${sha}^`, baselinePath, cwd);
    if (atSha === null || atParent === null) continue;
    const touched = keysTouchedByCommit({
      mod,
      rowsAtSha: atSha.rows,
      rowsAtParent: atParent.rows,
    });
    if (touched === null) continue;
    const verdict = classifyAgainstRefresh({
      mod,
      headRows,
      refreshRows: atSha.rows,
      tolerance,
    });
    if (verdict === null) continue;
    for (const key of verdict.ok) {
      if (decided.has(key) || !touched.has(key)) continue;
      decided.add(key);
      acknowledgeable.add(key);
    }
    for (const key of verdict.drifted) decided.add(key);
  }
  return acknowledgeable;
}

function partitionRegressions(regressions, isAcknowledgeable) {
  const acknowledged = [];
  const kept = [];
  for (const reg of regressions) {
    if (isAcknowledgeable(reg)) acknowledged.push(reg);
    else kept.push(reg);
  }
  return { acknowledged, kept };
}

function logAcknowledgment({ kind, reasons, acknowledged, kept }) {
  const held =
    kept.length > 0
      ? `${kept.length} regression(s) NOT acknowledged (outside the refreshed rows, or drifted further after the refresh) and still fail the gate; `
      : '';
  Logger.warn(
    `[${kind}] ⚠ ${reasons.join('; ')} — ` +
      `${acknowledged.length} regression(s) acknowledged for this run only; ` +
      `${held}floors still enforced. This does not persist: once the refresh is ` +
      'the new base the ratchet re-enforces at full strength.',
  );
}

/**
 * When triggered, demote acknowledged regressions to `unchanged` for this run
 * only (floors still apply; nothing persists). The commit-tag arm is scoped to
 * rewritten rows; the env arm stays whole-run, as an explicit operator act
 * with no commit to anchor to.
 *
 * @returns {{ compareOutput: object, acknowledged: boolean, acknowledgedKeys: string[] }}
 */
export function applyRefreshAcknowledgment(kind, compareOutput, ctx) {
  const trigger = resolveRefreshTrigger({ ...ctx, kind });
  if (!trigger.triggered || compareOutput.regressions.length === 0) {
    return { compareOutput, acknowledged: false, acknowledgedKeys: [] };
  }

  let isAcknowledgeable;
  if (trigger.envAcknowledged) {
    isAcknowledgeable = () => true;
  } else {
    const keysOf = ctx.cmp?.scanAt ? keysAcceptedByScan : acknowledgeableKeys;
    const keys = keysOf({
      kind,
      headBaseline: ctx.headBaseline,
      refreshCommits: trigger.refreshCommits,
      baselinePath: trigger.baselinePath,
      cmp: ctx.cmp,
      cwd: ctx.cwd,
      tolerance: ctx.gateBlock?.tolerance ?? null,
    });
    isAcknowledgeable = (reg) => keys.has(reg.key);
  }

  const { acknowledged, kept } = partitionRegressions(
    compareOutput.regressions,
    isAcknowledgeable,
  );
  if (acknowledged.length === 0) {
    return { compareOutput, acknowledged: false, acknowledgedKeys: [] };
  }

  logAcknowledgment({ kind, reasons: trigger.reasons, acknowledged, kept });

  return {
    acknowledged: true,
    acknowledgedKeys: acknowledged.map((reg) => reg.key),
    compareOutput: {
      ...compareOutput,
      regressions: kept,
      unchanged: [...compareOutput.unchanged, ...acknowledged],
    },
  };
}
