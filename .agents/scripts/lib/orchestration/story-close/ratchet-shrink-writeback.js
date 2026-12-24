/**
 * ratchet-shrink-writeback.js — what the dead-export (default and
 * `--production`) and cyclomatic baselines may move to, read off a check's own
 * `--json` report. Their checks exit 0 on a removal, so without the shrink a
 * burnt-down row would linger as slack; the restore puts back a row an earlier
 * handoff round dropped and the branch needs again.
 *
 * Pure: a plan is an envelope to write or a named reason not to. A shrink only
 * drops rows or lowers values, and neither plan writes a row or a value above
 * the base branch's.
 */

import { diffRows as diffDeadExportRows } from '../../../check-dead-exports.js';
import { diffCyclomaticRows } from '../../cyclomatic-ceiling.js';
import { STANDALONE_RATCHETS } from '../../standalone-ratchets.js';

/** @typedef {{ relPath: string, envelope?: object, lines?: string[], reason?: string }} BaselinePlan */

const exportKey = (r) => `${r.file}\0${r.symbol}`;
const byExport = (a, b) =>
  a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol);
const byFile = (a, b) => a.file.localeCompare(b.file);
const indexByFile = (rows) => new Map(rows.map((r) => [r.file, r]));

function deadExportShrink({ committed, report }) {
  // A failed or unrecognised knip run reads as "every row removed".
  if (report.knipError) return { reason: `knip failed: ${report.knipError}` };
  if (!report.knipReportUsable) return { reason: 'knip report unusable' };
  const diff = diffDeadExportRows(committed.rows, report.currentRows);
  if (diff.added.length > 0) return { reason: 'not-a-shrink' };
  const gone = new Set(diff.removed.map(exportKey));
  return {
    rows: committed.rows.filter((r) => !gone.has(exportKey(r))),
    lines: diff.removed.map((r) => `- ${r.file}: ${r.symbol}`),
  };
}

/** @returns {object|null} the row at its measured values, `null` when they exceed the base's. */
function loweredRow(row, measured, baseRow) {
  const lowered = {
    ...row,
    methodsAboveCeiling: Math.min(
      row.methodsAboveCeiling,
      measured.methodsAboveCeiling,
    ),
    maxCyclomatic: Math.min(row.maxCyclomatic, measured.maxCyclomatic),
  };
  return isWithin(lowered, baseRow) ? lowered : null;
}

const isWithin = (row, limit) =>
  Boolean(limit) &&
  row.methodsAboveCeiling <= limit.methodsAboveCeiling &&
  row.maxCyclomatic <= limit.maxCyclomatic;

function cyclomaticShrink({ committed, base, report }) {
  if (committed.ceiling !== report.ceiling) {
    return { reason: 'ceiling-mismatch' };
  }
  // An unparseable file yields no row, which would read as a burnt-down one.
  if (report.parseErrors > 0) return { reason: 'parse-errors' };
  if (report.scannedFiles === 0) return { reason: 'empty-scope' };
  const diff = diffCyclomaticRows(committed.rows, report.currentRows);
  if (diff.added.length + diff.worsened.length > 0) {
    return { reason: 'not-a-shrink' };
  }
  const gone = new Set(diff.removed.map((r) => r.file));
  const improved = indexByFile(diff.improved);
  const baseRows = indexByFile(base.rows);
  const lines = diff.removed.map((r) => `- ${r.file}: removed`);
  const rows = [];
  for (const row of committed.rows) {
    if (gone.has(row.file)) continue;
    const measured = improved.get(row.file);
    const lowered =
      measured && loweredRow(row, measured, baseRows.get(row.file));
    rows.push(lowered || row);
    if (lowered) {
      lines.push(
        `- ${row.file}: ${row.methodsAboveCeiling}/${row.maxCyclomatic} -> ${lowered.methodsAboveCeiling}/${lowered.maxCyclomatic}`,
      );
    }
  }
  return { rows, lines };
}

function deadExportRestore({ committed, base, report }) {
  const held = new Set(committed.rows.map(exportKey));
  const current = new Set(report.currentRows.map(exportKey));
  const back = base.rows.filter(
    (r) => current.has(exportKey(r)) && !held.has(exportKey(r)),
  );
  return {
    rows: [...committed.rows, ...back].sort(byExport),
    lines: back.map((r) => `- ${r.file}: ${r.symbol}`),
  };
}

const NO_BREACH = Object.freeze({ methodsAboveCeiling: 0, maxCyclomatic: 0 });

/** One axis: the measured value, held between the committed and base ones. */
const raised = (axis, committed, measured, base) =>
  Math.max(committed[axis], Math.min(measured[axis], base[axis]));

function cyclomaticRestore({ committed, base, report }) {
  const rows = indexByFile(committed.rows);
  const baseRows = indexByFile(base.rows);
  const lines = [];
  for (const measured of report.currentRows) {
    const limit = baseRows.get(measured.file);
    const held = rows.get(measured.file) ?? NO_BREACH;
    if (!limit || isWithin(measured, held)) continue;
    const next = {
      file: measured.file,
      methodsAboveCeiling: raised('methodsAboveCeiling', held, measured, limit),
      maxCyclomatic: raised('maxCyclomatic', held, measured, limit),
    };
    if (isWithin(next, held)) continue;
    rows.set(measured.file, { ...rows.get(measured.file), ...next });
    lines.push(
      `- ${next.file}: ${next.methodsAboveCeiling}/${next.maxCyclomatic}`,
    );
  }
  return { rows: [...rows.values()].sort(byFile), lines };
}

/** Whether the base holds a row the committed file lacks. */
function lacksExport(committed, base) {
  const held = new Set(committed.rows.map(exportKey));
  return base.rows.some((r) => !held.has(exportKey(r)));
}

/** Whether the base holds a file at a higher value than the committed row. */
function lacksBreach(committed, base) {
  const held = indexByFile(committed.rows);
  return base.rows.some((r) => !isWithin(r, held.get(r.file)));
}

const DEAD_EXPORTS = Object.freeze({
  shrink: deadExportShrink,
  restore: deadExportRestore,
  diff: diffDeadExportRows,
  isBelow: lacksExport,
});

/** By `STANDALONE_RATCHETS` key. */
const PLANNERS = Object.freeze({
  'dead-exports': DEAD_EXPORTS,
  'dead-exports-production': DEAD_EXPORTS,
  cyclomatic: Object.freeze({
    shrink: cyclomaticShrink,
    restore: cyclomaticRestore,
    diff: diffCyclomaticRows,
    isBelow: lacksBreach,
  }),
});

/** The ratchets whose committed rows the handoff moves. */
export const BANKED_RATCHETS = Object.freeze(
  STANDALONE_RATCHETS.filter((r) => r.key in PLANNERS),
);

function plan(relPath, committed, { rows, lines, reason }, idle) {
  if (reason) return { relPath, reason };
  if (lines.length === 0) return { relPath, reason: idle };
  return { relPath, envelope: { ...committed, rows }, lines };
}

/**
 * @param {{ key: string, baseline: string }} ratchet
 * @param {{ committed: { rows: object[] }, base: { rows: object[] }, report: object }} input
 *   `report` is the check's `--json` envelope over the branch's tree.
 * @returns {BaselinePlan}
 */
export function planRatchetShrink({ key, baseline }, input) {
  const shrunk = PLANNERS[key].shrink(input);
  return plan(baseline, input.committed, shrunk, 'no-shrink');
}

/**
 * The base branch's rows the tree produces again and the committed file lacks,
 * at the measured value up to the base's.
 *
 * @param {Parameters<typeof planRatchetShrink>[0]} ratchet
 * @param {Parameters<typeof planRatchetShrink>[1]} input
 * @returns {BaselinePlan}
 */
export function planRatchetRestore({ key, baseline }, input) {
  const restored = PLANNERS[key].restore(input);
  return plan(baseline, input.committed, restored, 'nothing-back');
}

/** The report, judged against `rows` instead of the baseline it was run with. */
export function rescoreReport({ key }, report, rows) {
  const diff = PLANNERS[key].diff(rows, report.currentRows);
  return { ...report, baselineRows: rows, ...diff };
}

/** Whether an earlier round may have lowered the committed rows under the base's. */
export function isBelowBase({ key }, committed, base) {
  return PLANNERS[key].isBelow(committed, base);
}
