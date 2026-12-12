/**
 * Picks the lines of a failing command's output worth quoting in a finding.
 * Handoff preflight, handoff post-capture and close share it, so the three
 * surfaces quote the same rows. One pass; memory is bounded by the cap.
 *
 * @module lib/failure-rows
 */

import { stripVTControlCharacters } from 'node:util';

const DEFAULT_MAX_ROWS = 10;

const MAX_LINE_CHARS = 200;

/** Indented lines kept after a failure marker, as its rows. */
const MARKER_FOLLOW_LINES = 3;

const GATE_PREFIX = /^\[[^\]]+\] /;
const FAILURE_MARKER = /[✖✗]/;
const BIOME_HEADER = /\s*━+$/;

/** Quote-worthy lines once normalised; the biome header is handled apart. */
const SIGNATURES = Object.freeze([
  /^Found \d+ (?:error|warning)s?\b/,
  /^- [a-z][a-z0-9-]*: FAIL \(/,
  /^↳ remedy:/,
  /^· /,
  /^! schema error/,
  /^Totals:/,
]);

/** A quality-preview per-file row: not the header, separator or placeholder. */
function isTableRow(line) {
  return (
    /^\|.*\|$/.test(line) &&
    !/^\|\s*file\s*\|/.test(line) &&
    !/^\|[\s|:-]+\|$/.test(line) &&
    !line.includes('_(no per-file regressions)_')
  );
}

/** @returns {{ raw: string, text: string }} prefix/ANSI-free line, raw keeps its indent. */
function normalise(line) {
  const raw = stripVTControlCharacters(line).replace(GATE_PREFIX, '');
  return { raw, text: raw.trim().slice(0, MAX_LINE_CHARS) };
}

/**
 * The quotable form of a line, or `null`; `marker` says its indented
 * successors are its rows, `header` that it opens a biome diagnostic.
 */
function classify(text) {
  if (FAILURE_MARKER.test(text)) return { quote: text, marker: true };
  if (BIOME_HEADER.test(text)) {
    const quote = text.replace(BIOME_HEADER, '');
    return quote ? { quote, marker: false, header: true } : null;
  }
  if (SIGNATURES.some((re) => re.test(text)) || isTableRow(text)) {
    return { quote: text, marker: false };
  }
  return null;
}

const FINDINGS_BEGIN = '::mandrel-findings::begin';
const FINDINGS_END = '::mandrel-findings::end';

/** Biome's leading severity glyph, Unicode and plain forms. */
const BIOME_SEVERITY = /^([✖×⚠!ℹi]) /;
const BIOME_NOTE = new Set(['ℹ', 'i']);

/** Distinct lines remembered for de-duplication; bounds the sink's memory. */
const MAX_SEEN = 1000;

/**
 * Capped, de-duplicated rows; a new line past the cap is counted, not quoted.
 * Past `MAX_SEEN` distinct lines a repeat is counted again.
 */
function createRowSink(max) {
  const rows = [];
  const seen = new Set();
  let dropped = 0;
  const add = (text) => {
    if (seen.has(text)) return;
    if (seen.size < MAX_SEEN) seen.add(text);
    if (rows.length >= max) dropped += 1;
    else rows.push(text);
  };
  return { add, result: () => ({ rows: [...rows], dropped }) };
}

/** Rows are the non-empty lines inside findings blocks; markers never are. */
function createBlockReader(sink) {
  let inBlock = false;
  const push = ({ text }) => {
    if (text === FINDINGS_BEGIN) inBlock = true;
    else if (text === FINDINGS_END) inBlock = false;
    else if (inBlock && text) sink.add(text);
  };
  return { push };
}

/**
 * Rows are the classified lines. A biome header waits for its diagnostic's
 * first severity line: a note drops it, anything else quotes it.
 */
function createPlainReader(sink) {
  let follow = 0;
  let pending = null;
  const settle = (keep) => {
    if (pending !== null && keep) sink.add(pending);
    pending = null;
  };
  const settleOnSeverity = (text) => {
    const severity = pending === null ? null : BIOME_SEVERITY.exec(text);
    if (severity) settle(!BIOME_NOTE.has(severity[1]));
  };
  const push = ({ raw, text }) => {
    if (follow > 0 && /^\s+\S/.test(raw)) {
      follow -= 1;
      sink.add(text);
      return;
    }
    follow = 0;
    settleOnSeverity(text);
    const hit = text ? classify(text) : null;
    if (!hit) return;
    settle(true);
    if (hit.header) pending = hit.quote;
    else sink.add(hit.quote);
    if (hit.marker) follow = MARKER_FOLLOW_LINES;
  };
  return { push, flush: () => settle(true) };
}

/**
 * A streaming collector: feed lines with `push`, read the rows and the count
 * the cap cut with `result`. The first findings begin marker discards the
 * rows so far and switches to block mode.
 */
function createFailureRowCollector({ max = DEFAULT_MAX_ROWS } = {}) {
  let sink = createRowSink(max);
  let reader = createPlainReader(sink);
  const push = (line) => {
    const parts = normalise(String(line));
    // Only the plain reader flushes: this fires on the first begin alone.
    if (parts.text === FINDINGS_BEGIN && reader.flush) {
      sink = createRowSink(max);
      reader = createBlockReader(sink);
    }
    reader.push(parts);
  };
  const result = () => {
    reader.flush?.();
    return sink.result();
  };
  return { push, result };
}

/** @returns {{ rows: string[], dropped: number }} */
function collectFailureRows(output, opts) {
  const collector = createFailureRowCollector(opts);
  for (const line of String(output ?? '').split(/\r?\n/)) collector.push(line);
  return collector.result();
}

/** `<row>; <row>`, ending with the count of rows not shown when any were cut. */
export function joinFailureRows(rows, dropped = 0) {
  const shown = rows.join('; ');
  return dropped > 0 ? `${shown}; (${dropped} more not shown)` : shown;
}

/**
 * The quoted rows of a whole output; empty means nothing parsed. The array's
 * non-enumerable `dropped` counts the quotable lines the cap left out.
 *
 * @param {{ max?: number }} [opts]
 * @returns {string[] & { dropped: number }}
 */
export function extractFailureRows(output, opts) {
  const found = collectFailureRows(output, opts);
  return Object.defineProperty(found.rows, 'dropped', { value: found.dropped });
}

/** A finding's `: <row>; <row>` quote, `''` when nothing parsed. */
export function quoteFailureRows(output, opts) {
  const { rows, dropped } = collectFailureRows(output, opts);
  return rows.length > 0 ? `: ${joinFailureRows(rows, dropped)}` : '';
}

/**
 * Retains an opted-in gate's capped rows as its lines stream past `emit`;
 * `failureRowsDropped` appears only when the cap cut rows.
 */
export function tapFailureRows(retain, emit) {
  if (!retain) return { tap: emit, rowsResult: () => ({}) };
  const rows = createFailureRowCollector();
  const tap = (line) => {
    rows.push(line);
    emit(line);
  };
  return { tap, rowsResult: () => tappedResult(rows.result()) };
}

function tappedResult({ rows, dropped }) {
  return dropped > 0
    ? { failureRows: rows, failureRowsDropped: dropped }
    : { failureRows: rows };
}
