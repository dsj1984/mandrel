/**
 * test-weakening.js — the test-weakening rule the handoff fast lane and
 * `check-test-weakening.js` both run: compare the branch's test files with
 * the merge base and report what the branch skipped, deleted or stripped,
 * less what a `Test-weakening: <path> — <reason>` commit-message line declares.
 *
 * Loosened matchers and widened expected values need judgment: the held
 * review owns them, never this scan.
 */

import { gitSpawn } from './git-utils.js';

const DECLARATION_KEY = 'Test-weakening';
const DECLARATION_RE = new RegExp(`^${DECLARATION_KEY}:(.*)$`, 'gim');

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__|spec|e2e|__mocks__)(?:\/|$)/;
const FEATURE_RE = /\.feature$/;
const CODE_EXT_RE = /\.[cm]?[jt]sx?$/;

/** The one test-file predicate: a `.test`/`.spec` name, a test directory, or a Gherkin feature. */
export function isTestFile(file) {
  return (
    TEST_FILE_RE.test(file) || TEST_DIR_RE.test(file) || FEATURE_RE.test(file)
  );
}

/** Basename without the `.test`/`.spec` infix and the code extension. */
export function testStem(file) {
  const base = file.split('/').pop() ?? file;
  return base
    .replace(TEST_FILE_RE, '')
    .replace(FEATURE_RE, '')
    .replace(CODE_EXT_RE, '');
}

const JS_SKIP = [
  /\b(?:it|test|describe|context|suite|specify)\.(?:skip|todo|only)\b/g,
  /\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe)\s*\(/g,
  /\bt\.(?:skip|todo)\s*\(/g,
  // The options object of a test call, after a literal title or a name.
  /\b(?:it|test|describe|context|suite|specify)\s*\(\s*(?:(?:(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|[\w.$]+)\s*,\s*)?\{[^{}]*?\b(?:skip|todo|only)\s*:\s*(?:true|['"`])/g,
  /^\s*\/\/+\s*(?:it|test|describe)\s*\(/gm,
];
const FEATURE_SKIP = [/@skip\b/g];
const JS_ASSERT = [/\b(?:assert(?:\.\w+)*|expect)\s*\(/g];
const FEATURE_ASSERT = [/^\s*Then\b/gm];

const rulesFor = (file) =>
  FEATURE_RE.test(file)
    ? { skip: FEATURE_SKIP, assert: FEATURE_ASSERT }
    : { skip: JS_SKIP, assert: JS_ASSERT };

function count(text, patterns) {
  let n = 0;
  for (const re of patterns) n += (String(text).match(re) ?? []).length;
  return n;
}

/** Trimmed assertion lines, each with its call count, as a multiset. */
function assertionLines(text, patterns) {
  const lines = new Map();
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (count(line, patterns) === 0) continue;
    lines.set(line, (lines.get(line) ?? 0) + 1);
  }
  return lines;
}

/** `a` less `b`, both line multisets. */
function minus(a, b) {
  const out = new Map();
  for (const [line, n] of a) {
    const left = n - (b.get(line) ?? 0);
    if (left > 0) out.set(line, left);
  }
  return out;
}

/** `git diff --name-status` rows: `{ status, from, path }`. */
function parseNameStatus(stdout) {
  return String(stdout)
    .split('\n')
    .filter(Boolean)
    .map((row) => {
      const [code, from, path = from] = row.split('\t');
      return { status: code[0], from, path };
    });
}

/**
 * The test rows; a test renamed to a path no runner picks up is its deletion.
 */
function renamedOut(row) {
  const { status, from, path } = row;
  if (status === 'R' && isTestFile(from) && !stillRuns(from, path)) {
    return { status: 'D', from, path: from };
  }
  return isTestFile(path) ? row : null;
}

/** A renamed test keeps its `.test`/`.spec` name, its code extension, and its test status. */
const stillRuns = (from, to) =>
  isTestFile(to) &&
  (CODE_EXT_RE.test(to) || FEATURE_RE.test(to)) &&
  (!TEST_FILE_RE.test(from) || TEST_FILE_RE.test(to));

/**
 * A `<path> — <reason>` declaration; a missing reason declares nothing.
 *
 * @returns {{ path: string, reason: string }|null}
 */
function parseDeclaration(value) {
  const m = /^\s*(\S.*?)\s+(?:—|–|--|-)\s+(.*\S)\s*$/.exec(String(value));
  return m ? { path: m[1], reason: m[2] } : null;
}

function makeReader(cwd, git) {
  const run = (...args) => {
    const res = git(cwd, ...args);
    if (res?.status !== 0) {
      throw new Error(
        `git ${args[0]} failed: ${String(res?.stderr ?? '').trim() || `exit ${res?.status}`}`,
      );
    }
    return String(res.stdout ?? '');
  };
  return {
    run,
    show: (rev, file) => run('show', `${rev}:${file}`),
  };
}

function declarations(read, range) {
  const messages = read.run('log', '--format=%B', range);
  return [...messages.matchAll(DECLARATION_RE)]
    .map(([, value]) => parseDeclaration(value))
    .filter(Boolean);
}

/**
 * The branch's `Test-weakening` declarations over `<base>..<head>`; `[]` when
 * git cannot read them, so a prompt never fails on its claims.
 *
 * @returns {Array<{ path: string, reason: string }>}
 */
export function readDeclaredWeakenings(cwd, base, head, git = gitSpawn) {
  try {
    return declarations(makeReader(cwd, git), `${base}..${head}`);
  } catch {
    return [];
  }
}

/** Per changed test file: base and head text, and its rules. */
function sides(read, mergeBase, rows) {
  return rows.map((row) => {
    const rules = rulesFor(row.path);
    const base = row.status === 'A' ? '' : read.show(mergeBase, row.from);
    const head = row.status === 'D' ? '' : read.show('HEAD', row.path);
    const baseLines = assertionLines(base, rules.assert);
    const headLines = assertionLines(head, rules.assert);
    return { ...row, rules, base, head, baseLines, headLines };
  });
}

const finding = ({ path }, kind, detail) => ({ path, kind, detail });

function deletedFindings(read, files) {
  const deleted = files.filter((f) => f.status === 'D');
  if (deleted.length === 0) return [];
  const sourceStems = new Set(
    read
      .run('ls-tree', '-r', '--name-only', 'HEAD')
      .split('\n')
      .filter((p) => p && !isTestFile(p) && CODE_EXT_RE.test(p))
      .map(testStem),
  );
  return deleted
    .filter((f) => sourceStems.has(testStem(f.path)))
    .map((f) =>
      finding(f, 'deleted', 'test file removed while its source file remains'),
    );
}

function skippedFindings(files) {
  return files
    .filter((f) => f.status !== 'D')
    .flatMap((f) => {
      const base = count(f.base, f.rules.skip);
      const head = count(f.head, f.rules.skip);
      if (head <= base) return [];
      return [
        finding(f, 'skipped', `skip/todo/only markers ${base} → ${head}`),
      ];
    });
}

/**
 * Fewer assertion calls than at base, less the removed assertion lines that
 * reappear as added lines in another changed test file (moved).
 */
function strippedFindings(files) {
  const both = files.filter((f) => f.status === 'M' || f.status === 'R');
  const added = new Map(
    files.map((f) => [f.path, minus(f.headLines, f.baseLines)]),
  );
  return both.flatMap((f) => {
    const base = count(f.base, f.rules.assert);
    const head = count(f.head, f.rules.assert);
    let deficit = base - head;
    if (deficit <= 0) return [];
    for (const [line, n] of minus(f.baseLines, f.headLines)) {
      deficit -= movedCalls(line, n, f.path, added, f.rules.assert);
    }
    if (deficit <= 0) return [];
    return [finding(f, 'stripped', `assertion calls ${base} → ${head}`)];
  });
}

/** Consume up to `n` copies of `line` from other files' added pools. */
function movedCalls(line, n, self, added, patterns) {
  let moved = 0;
  for (const [file, pool] of added) {
    if (file === self) continue;
    const take = Math.min(n - moved, pool.get(line) ?? 0);
    if (take <= 0) continue;
    pool.set(line, pool.get(line) - take);
    moved += take;
    if (moved === n) break;
  }
  return moved * count(line, patterns);
}

/**
 * The line that clears one finding, as the worker would write it.
 */
function clearingLine(path) {
  return `${DECLARATION_KEY}: ${path} — <reason>`;
}

/**
 * Scan `<base>...HEAD`. A git failure throws; the caller decides whether that
 * blocks (the CLI's usage exit) or degrades (the handoff note).
 *
 * @param {{ cwd: string, base: string, git?: typeof gitSpawn }} input
 * @returns {{ findings: Array<{ path: string, kind: 'skipped'|'deleted'|'stripped', detail: string }>,
 *   declared: Array<{ path: string, reason: string }>, scanned: string[] }}
 *   `findings` holds only the undeclared ones.
 */
export function scanTestWeakening({ cwd, base, git = gitSpawn }) {
  const read = makeReader(cwd, git);
  const mergeBase = read.run('merge-base', base, 'HEAD').trim();
  const rows = parseNameStatus(
    read.run(
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--name-status',
      '-M',
      `${mergeBase}`,
      'HEAD',
    ),
  ).filter((r) => ['A', 'M', 'D', 'R'].includes(r.status));
  const files = sides(read, mergeBase, rows.map(renamedOut).filter(Boolean));
  const declared = declarations(read, `${mergeBase}..HEAD`);
  const cleared = new Set(declared.map((d) => d.path));
  const all = [
    ...skippedFindings(files),
    ...deletedFindings(read, files),
    ...strippedFindings(files),
  ];
  return {
    findings: all.filter((f) => !cleared.has(f.path)),
    declared,
    scanned: files.map((f) => f.path),
  };
}

/** One line per finding: the file, the kind, and the line that clears it. */
export function formatFindings(findings) {
  return findings.map(
    (f) =>
      `${f.path}: ${f.kind} (${f.detail}) — declare with \`${clearingLine(f.path)}\``,
  );
}

/**
 * The handoff's verdict on one scan: a fast-lane finding, or `null` when
 * nothing is undeclared. A scan that throws is a degraded note, never a block.
 *
 * @param {() => ReturnType<typeof scanTestWeakening>} scan
 * @param {number} maxRows
 * @returns {{ finding: { check: string, cause: string, detail: string }|null, degraded: string|null }}
 */
export function handoffTestWeakening(scan, maxRows) {
  let result;
  try {
    result = scan();
  } catch (err) {
    return {
      finding: null,
      degraded: `test-weakening scan errored, not judged: ${err?.message ?? err}`,
    };
  }
  if (result.findings.length === 0) return { finding: null, degraded: null };
  const rows = formatFindings(result.findings).slice(0, maxRows);
  const detail =
    `test-weakening finding: ${rows.join('; ')} — restore the test, or add a ` +
    `\`${clearingLine('<path>')}\` line to a branch commit message, then re-run`;
  return {
    finding: { check: 'test-weakening', cause: 'test-weakening', detail },
    degraded: null,
  };
}

/**
 * The review prompt's clause: a loosened test is a blocking bug, and the
 * Story's declarations are claims to check, never waivers.
 *
 * @param {Array<{ path: string, reason: string }>} [declared]
 */
export function testWeakeningPromptClause(declared = []) {
  const head =
    'A test this diff loosens so that changed behavior passes is a blocking ' +
    'bug: a looser matcher, a widened expected value, or source that ' +
    "branches on the test's own input. ";
  if (declared.length === 0) return `${head}\n\n`;
  const claims = declared.map((d) => `- ${d.path}: ${d.reason}`).join('\n');
  return (
    `${head}The branch declares these test weakenings (\`${DECLARATION_KEY}\` lines); ` +
    'treat each as a claim to check, not a waiver:\n' +
    `${claims}\n\n`
  );
}
