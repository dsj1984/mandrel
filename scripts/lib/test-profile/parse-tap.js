/**
 * Parse Node.js `node --test --test-reporter tap` output into structured
 * timing rows plus footer aggregates.
 */

const SUBTEST_RE = /^(\s*)# Subtest:\s*(.+)$/;
const RESULT_RE = /^(\s*)(ok|not ok)\s+\d+\s+-\s+(.+)$/;
const DURATION_RE = /^\s*duration_ms:\s*([\d.]+)/;
const FOOTER_TESTS_RE = /^# tests\s+(\d+)/;
const FOOTER_SUITES_RE = /^# suites\s+(\d+)/;
const FOOTER_DURATION_RE = /^# duration_ms\s+([\d.]+)/;

/**
 * @typedef {'test' | 'suite'} TapEntryKind
 * @typedef {{
 *   kind: TapEntryKind,
 *   name: string,
 *   path: string,
 *   durationMs: number,
 * }} TapTimingEntry
 * @typedef {{
 *   totalDurationMs: number | null,
 *   testCount: number | null,
 *   suiteCount: number | null,
 *   entries: TapTimingEntry[],
 * }} TapProfile
 */

const SUMMARY_FIELDS = [
  [FOOTER_TESTS_RE, 'testCount'],
  [FOOTER_SUITES_RE, 'suiteCount'],
  [FOOTER_DURATION_RE, 'totalDurationMs'],
];

const PENDING_KINDS = new Map([
  ["type: 'test'", 'test'],
  ["type: 'suite'", 'suite'],
]);

/**
 * Each handler takes `(state, line)` and returns the next state when the line
 * is its kind, or `null` to pass the line on. Order is precedence.
 */
const LINE_HANDLERS = [
  handleSubtest,
  handleResult,
  handleResultDetail,
  handleSummary,
];

/**
 * @param {string} tapText
 * @returns {TapProfile}
 */
export function parseTapOutput(tapText) {
  const lines = tapText.replace(/\r\n/g, '\n').split('\n');
  let state = {
    suiteStack: [],
    entries: [],
    pending: null,
    totalDurationMs: null,
    testCount: null,
    suiteCount: null,
  };
  for (const line of lines) {
    state = applyLine(state, line);
  }
  const { totalDurationMs, testCount, suiteCount, entries } =
    flushIfComplete(state);
  return { totalDurationMs, testCount, suiteCount, entries };
}

function applyLine(state, line) {
  for (const handle of LINE_HANDLERS) {
    const next = handle(state, line);
    if (next) return next;
  }
  return state;
}

function handleSubtest(state, line) {
  const subtest = line.match(SUBTEST_RE);
  if (!subtest) return null;
  const depth = Math.floor(subtest[1].length / 4);
  const suiteStack = state.suiteStack.slice(0, depth);
  suiteStack[depth] = subtest[2].trim();
  return { ...state, suiteStack };
}

/** A new result replaces any unflushed one: an incomplete block is dropped. */
function handleResult(state, line) {
  const result = line.match(RESULT_RE);
  if (!result) return null;
  const pending = {
    depth: Math.floor(result[1].length / 4),
    name: result[3].trim(),
    kind: null,
    durationMs: null,
  };
  return { ...state, pending };
}

/** The YAML block under a pending result: duration, type and `---`/`...` fences. */
function handleResultDetail(state, line) {
  if (!state.pending) return null;
  const duration = line.match(DURATION_RE);
  if (duration) {
    return withPending(state, { durationMs: Number(duration[1]) });
  }
  const trimmed = line.trim();
  if (PENDING_KINDS.has(trimmed)) {
    return withPending(state, { kind: PENDING_KINDS.get(trimmed) });
  }
  if (trimmed === '---') return state;
  if (trimmed === '...') return flushIfComplete(state);
  return null;
}

function handleSummary(state, line) {
  for (const [re, field] of SUMMARY_FIELDS) {
    const match = line.match(re);
    if (match) return { ...state, [field]: Number(match[1]) };
  }
  return null;
}

function withPending(state, patch) {
  return { ...state, pending: { ...state.pending, ...patch } };
}

function flushIfComplete(state) {
  const { pending, suiteStack } = state;
  if (pending?.durationMs == null || !pending.kind) return state;
  const pathParts = suiteStack.slice(0, pending.depth).concat(pending.name);
  const entry = {
    kind: pending.kind,
    name: pending.name,
    path: pathParts.join(' › '),
    durationMs: pending.durationMs,
  };
  // `entries` is an append-only accumulator; copying it per flush is quadratic.
  state.entries.push(entry);
  return { ...state, pending: null };
}

/**
 * @param {TapTimingEntry[]} entries
 * @param {number} [topN=20]
 * @returns {TapTimingEntry[]}
 */
export function selectSlowestEntries(entries, topN = 20) {
  return [...entries]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, topN);
}
