// Applies verdicts to source. Every rule here is mechanical: which verdicts
// may edit, where the comment is, what a delete leaves behind, and the proof
// that only comments changed.

import nodeFs from 'node:fs';
import path from 'node:path';

import { extractComments } from './inventory.js';
import { resolveJsdoc } from './jsdoc-tags.js';
import { preclassify } from './preclass.js';
import { sameCode } from './token-equality.js';
import { isWordSubset } from './verdicts.js';

const keep = (note) => ({ action: 'keep', note });

/** A trim only removes words, and never leaves a directive or an empty comment. */
const isCleanTrim = (original, trimmed) =>
  isWordSubset(original, trimmed) && preclassify(trimmed) === null;

function awaitsDecision(record, verdict, state) {
  if (verdict.category === 'excuse') {
    return state.excuses.get(record.id) !== 'filed';
  }
  return (
    verdict.category === 'decision-record' &&
    verdict.action === 'delete' &&
    state.adrs.get(record.id) !== 'accepted'
  );
}

function editFor(record, verdict) {
  const jsdoc = resolveJsdoc(record.text, verdict.action, verdict.text);
  const text = jsdoc ?? (verdict.action === 'trim' ? verdict.text : null);
  if (text === null) return { action: 'delete', note: 'deleted' };
  if (text === record.text) return keep('unchanged');
  const note = verdict.action === 'trim' ? 'trimmed' : 'tags-kept';
  return { action: 'replace', text, note };
}

/**
 * What happens to one comment, in precedence order.
 *
 * @param {object} record an inventory record
 * @param {object | undefined} verdict its effective verdict
 * @param {{ overrides: Set<string>, excuses: Map<string, string>, adrs: Map<string, string> }} state
 * @returns {{ action: 'keep' | 'delete' | 'replace', note: string, text?: string }}
 */
function decide(record, verdict, state) {
  if (record.preclass === 'empty') return { action: 'delete', note: 'deleted' };
  if (record.preclass) return keep('auto-kept');
  if (state.overrides.has(record.id)) return keep('override');
  if (!verdict) return keep('no-verdict');
  if (awaitsDecision(record, verdict, state)) return keep('pending-decision');
  if (verdict.action === 'keep') return keep('kept');
  if (verdict.action === 'trim' && !isCleanTrim(record.text, verdict.text)) {
    return keep('downgraded');
  }
  return editFor(record, verdict);
}

/**
 * Where the comment is now: the block with exactly its text at the recorded
 * offset, else the only such block, and only when no other inventoried comment
 * of the file has the same text: a lone survivor may be the one to keep.
 * Matching whole blocks, never substrings, keeps a re-run out of other comments.
 */
function locate(record, blocks, taken, shared) {
  const same = blocks.filter((b) => b.text === record.text);
  const moved = same.length === 1 && !shared.has(record.text) ? same[0] : null;
  const hit = same.find((b) => b.start === record.start) ?? moved;
  if (!hit || taken.has(hit.start)) return -1;
  taken.add(hit.start);
  return hit.start;
}

function deletionSpan(source, start, end) {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const leading = source.slice(lineStart, start);
  const trailing = /^[ \t]*(?:\r?\n|$)/.exec(source.slice(end));
  if (leading.trim() === '' && trailing) {
    return [lineStart, end + trailing[0].length];
  }
  if (trailing) return [start - /[ \t]*$/.exec(leading)[0].length, end];
  return [start, end + /^[ \t]*/.exec(source.slice(end))[0].length];
}

function removeSpan(source, from, to) {
  const before = source.slice(0, from);
  let after = source.slice(to);
  const blankAbove = before === '' || /\n[ \t]*\r?\n$/.test(before);
  if (blankAbove) after = after.replace(/^[ \t]*\r?\n/, '');
  return before + after;
}

function currentBlocks(file, source, lang) {
  try {
    return extractComments(file, source, lang);
  } catch {
    return [];
  }
}

/** A comment alone between braces: deleting it leaves `{}` behind. */
function fillsBraces(source, at, end) {
  return /\{\s*$/.test(source.slice(0, at)) && /^\s*\}/.test(source.slice(end));
}

function applyEdit(source, at, record, decision) {
  const end = at + record.text.length;
  return decision.action === 'replace'
    ? source.slice(0, at) + decision.text + source.slice(end)
    : removeSpan(source, ...deletionSpan(source, at, end));
}

function noteFor({ at, record, decision }, source) {
  if (at === -1) return 'drifted';
  const soleContent =
    decision.action === 'delete' &&
    fillsBraces(source, at, at + record.text.length);
  return soleContent ? 'sole-content' : decision.note;
}

/**
 * Apply one file's decisions. Comments are located in the unedited source,
 * then edited bottom-up so those offsets stay valid.
 *
 * @param {string} source
 * @param {Array<{ record: object, decision: object }>} items
 * @param {object[]} blocks the comment blocks `source` holds now
 * @returns {{ source: string, notes: Array<{ id: string, note: string }> }}
 */
function editSource(source, items, blocks) {
  const taken = new Set();
  const texts = items.map((item) => item.record.text);
  const shared = new Set(texts.filter((t, i) => texts.indexOf(t) !== i));
  const placed = items.map((item) => ({
    ...item,
    at:
      item.decision.action === 'keep'
        ? null
        : locate(item.record, blocks, taken, shared),
  }));
  for (const p of placed) p.note = noteFor(p, source);
  const notes = placed.map((p) => ({ id: p.record.id, note: p.note }));
  const out = placed
    .filter((p) => p.note === p.decision.note && p.decision.action !== 'keep')
    .sort((a, b) => b.at - a.at)
    .reduce((text, p) => applyEdit(text, p.at, p.record, p.decision), source);
  return { source: out, notes };
}

function readJson(fs, file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function outcomes(groups, decided) {
  const byId = new Map();
  for (const group of groups ?? []) {
    const outcome = decided?.[group.group ?? group.slug];
    for (const id of group.ids ?? []) byId.set(id, outcome);
  }
  return byId;
}

/**
 * The operator's recorded outcomes, as apply needs them.
 * @param {string} runDir
 * @param {typeof nodeFs} [fs]
 */
export function loadState(runDir, fs = nodeFs) {
  const read = (name, fallback) =>
    readJson(fs, path.join(runDir, name), fallback);
  const decisions = read('decisions.json', {});
  return {
    overrides: new Set(read('keep-overrides.json', [])),
    excuses: outcomes(
      read('excuse-groups.json', {}).groups,
      decisions.excuseGroups,
    ),
    adrs: outcomes(read('adr-groups.json', {}).adrs, decisions.adrs),
  };
}

const inArea = (file, area) =>
  !area || file === area || file.startsWith(`${area.replace(/\/+$/, '')}/`);

function byFile(records) {
  const files = new Map();
  for (const record of records) {
    if (!files.has(record.file)) files.set(record.file, []);
    files.get(record.file).push(record);
  }
  return files;
}

function applyFile(file, records, ctx) {
  const abs = path.join(ctx.cwd, file);
  const items = records.map((record) => ({
    record,
    decision: decide(record, ctx.verdicts.get(record.id), ctx.state),
  }));
  if (!ctx.fs.existsSync(abs)) {
    return { notes: items.map((i) => ({ id: i.record.id, note: 'drifted' })) };
  }
  const before = ctx.fs.readFileSync(abs, 'utf8');
  const blocks = currentBlocks(file, before, records[0].lang);
  const { source, notes } = editSource(before, items, blocks);
  if (source === before) return { notes };
  if (!sameCode(records[0].lang, before, source, file)) {
    return {
      notes: notes.map((n) => ({ ...n, note: 'failed' })),
      failed: true,
    };
  }
  if (!ctx.dryRun) ctx.fs.writeFileSync(abs, source);
  return { notes, touched: true };
}

/**
 * @param {object} opts
 * @param {string} opts.cwd
 * @param {object[]} opts.records the inventory
 * @param {Map<string, object>} opts.verdicts effective verdicts
 * @param {ReturnType<typeof loadState>} opts.state
 * @param {string} [opts.area] path prefix
 * @param {boolean} [opts.dryRun]
 * @param {typeof nodeFs} [opts.fs]
 * @returns {{ counts: Record<string, number>, touched: string[], failedFiles: string[], drifted: string[], downgraded: string[] }}
 */
export function applyVerdicts(opts) {
  const ctx = { ...opts, fs: opts.fs ?? nodeFs };
  const report = {
    counts: {},
    touched: [],
    failedFiles: [],
    drifted: [],
    downgraded: [],
  };
  const scoped = opts.records.filter((r) => inArea(r.file, opts.area));
  for (const [file, records] of byFile(scoped)) {
    const result = applyFile(file, records, ctx);
    if (result.touched) report.touched.push(file);
    if (result.failed) report.failedFiles.push(file);
    for (const { id, note } of result.notes) {
      report.counts[note] = (report.counts[note] ?? 0) + 1;
      if (note === 'drifted' || note === 'downgraded') report[note].push(id);
    }
  }
  return report;
}
