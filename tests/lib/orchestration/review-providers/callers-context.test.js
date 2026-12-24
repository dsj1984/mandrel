/**
 * Every test injects the git seam: none spawns a real `git grep`. The
 * symbols a diff yields are observed through the grep argv they produce.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCallersSection } from '../../../../.agents/scripts/lib/orchestration/review-providers/callers-context.js';

const CAPS = Object.freeze({
  maxSymbols: 20,
  maxLinesPerSymbol: 25,
  maxChars: 30_000,
});

const FIXTURE_DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,4 +1,4 @@',
  '-export function loadWidget(id) {',
  '+export async function loadWidgetById(id, opts) {',
  ' function untouchedHelper() {}',
  '-class WidgetCache extends Map {}',
  '-export const DEFAULT_TTL = 5;',
  '+export function brandNewHelper() {}',
  '-export { alpha, beta as gamma };',
  'diff --git a/src/function-header.js b/src/function-header.js',
  '--- a/src/function headerOnlyOld.js',
  '+++ b/src/function-header.js',
  '@@ -1 +1 @@',
  '+let local = 1;',
].join('\n');

function grepResult(lines, status = 0) {
  return { status, stdout: lines.join('\n'), stderr: '' };
}

/** `git check-attr -z linguist-generated` marking the `generated` paths. */
function checkAttr(args, generated = []) {
  const files = args.slice(args.indexOf('--') + 1);
  const value = (f) => (generated.includes(f) ? 'true' : 'unspecified');
  return {
    status: 0,
    stdout: files
      .map((f) => `${f}\0linguist-generated\0${value(f)}\0`)
      .join(''),
    stderr: '',
  };
}

/**
 * @param {{ diff?: string, depth?: string, grep?: Function, caps?: object, generated?: string[] }} [opts]
 */
function run(opts = {}) {
  const calls = [];
  const section = buildCallersSection({
    diff: opts.diff ?? FIXTURE_DIFF,
    input: { headRef: 'story-1', depth: opts.depth ?? 'deep' },
    cwd: '/repo',
    gitSpawnFn: (cwd, ...args) => {
      if (args[0] === 'check-attr') return checkAttr(args, opts.generated);
      if (args[0] !== 'grep') return grepResult([], 1);
      calls.push({ cwd, args });
      return opts.grep?.(args) ?? grepResult([], 1);
    },
    ...(opts.caps ? { caps: opts.caps } : {}),
  });
  return { ...section, calls, grepped: calls.map((c) => c.args[5]) };
}

test('extracts removed function, class, export const and export-list names, longest first; headers, context and added names ignored', () => {
  const { grepped } = run();
  assert.deepEqual(grepped, [
    'DEFAULT_TTL',
    'WidgetCache',
    'loadWidget',
    'alpha',
    'gamma',
  ]);
});

test('prose never yields a symbol: words starting "function" and comment-only lines are skipped', () => {
  const diff = [
    'diff --git a/src/p.js b/src/p.js',
    '--- a/src/p.js',
    '+++ b/src/p.js',
    '@@ -1,6 +1,6 @@',
    '- * functional `minimatch()` recompiles per call',
    '- * functions here; the function returns early',
    '-// function helperInComment() is documented above',
    '-/* class CommentedOut {} */',
    '-const functionalMode = true; // functions too',
    '-function foo() {}',
    '-function* gen() {}',
    '-export async function bar() {}',
  ].join('\n');
  const { grepped } = run({ diff });
  assert.deepEqual(grepped, ['bar', 'foo', 'gen']);
});

test('each lookup is a fixed-string word-boundary grep at the head ref', () => {
  const { calls } = run();
  assert.ok(calls.every((c) => c.cwd === '/repo'));
  assert.deepEqual(calls[0].args, [
    'grep',
    '-n',
    '-w',
    '-F',
    '-e',
    'DEFAULT_TTL',
    'story-1',
    '--',
    '.',
  ]);
});

/** One changed file section whose hunk is `lines`. */
const fileDiff = (file, ...lines) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${lines.length} +1,${lines.length} @@`,
    ...lines,
  ].join('\n');

test('AC-1: a symbol only added, or declared only in a test file, is not looked up; a renamed, removed or re-signed one is', () => {
  const diff = [
    fileDiff(
      'src/a.js',
      '-export function renamedOld() {}',
      '+export function renamedNew() {}',
      '-export function removedOne() {}',
      '-export function resigned(id) {}',
      '+export function resigned(id, opts) {}',
      '+export function addedOnly() {}',
      '+class AddedClass {}',
    ),
    fileDiff('tests/lib/a.test.js', '-function oldTestHelper() {}'),
    fileDiff('src/__tests__/b.js', '-export const FIXTURE_ROWS = 1;'),
  ].join('\n');
  const { grepped } = run({ diff });
  assert.deepEqual(grepped, ['removedOne', 'renamedOld', 'resigned']);
});

for (const [name, lines, expected] of [
  [
    'a parameter replaced',
    [' export function loadWidget(', '-  id,', '+  id, opts,', ' ) {'],
    ['loadWidget'],
  ],
  [
    'a parameter only added',
    [' function loadWidget({', '   id,', '+  opts,', ' }) {'],
    ['loadWidget'],
  ],
  [
    'an arrow function',
    [' export const loadWidget = async (', '-  id,', ' ) => {'],
    ['loadWidget'],
  ],
  [
    'the end of the list outside the hunk',
    [' function loadWidget(', '-  a,', '   b,', '   c,', '   d,'],
    ['loadWidget'],
  ],
  [
    'only the body changed',
    [' function loadWidget(', '   id,', ' ) {', '-  a(1);', '+  a(2);'],
    [],
  ],
  [
    'only the body of a one-line declaration changed',
    [' function loadWidget(id) {', '-  a(', '+  b(', '     1);'],
    [],
  ],
  [
    'only a comment in the list changed',
    [' function loadWidget(', '-  // old', '+  // new', '   id,', ' ) {'],
    [],
  ],
  [
    'a new function',
    ['+function loadWidget(', '+  id,', '+) {', ' const x = 1;'],
    [],
  ],
]) {
  test(`AC-1: a signature spanning lines, ${name}: ${expected.length} lookup(s)`, () => {
    const { grepped } = run({ diff: fileDiff('src/a.js', ...lines) });
    assert.deepEqual(grepped, expected);
  });
}

test('AC-1: a hunk starting inside a long parameter list finds the function its header names', () => {
  const at = (...lines) =>
    fileDiff('src/a.js', ...lines).replace(
      /^@@.*$/m,
      (header) => `${header} export function loadWidget(`,
    );
  const inside = at('   d,', '-  e,', '+  e, f,', ' ) {');
  assert.deepEqual(run({ diff: inside }).grepped, ['loadWidget']);
  const body = at('   const x = a(1);', '-  b(x);', '+  c(x);', '   d(x);');
  assert.deepEqual(run({ diff: body }).grepped, []);
});

test('AC-1: a deleted source file yields its declarations and an added one yields none', () => {
  const diff = [
    'diff --git a/src/gone away.js b/src/gone away.js',
    'deleted file mode 100644',
    '--- a/src/gone away.js\t',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-export function goneAway() {}',
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1 @@',
    '+export function bornHere() {}',
  ].join('\n');
  assert.deepEqual(run({ diff }).grepped, ['goneAway']);
});

test('AC-2: no line comes from a changed file, a stub, a baseline, a lockfile or another generated file', () => {
  const diff = [
    fileDiff('src/a.js', '-export function loadWidget() {}'),
    'diff --git a/dist/bundle.js b/dist/bundle.js',
    '[generated file: changed, content omitted from review]',
  ].join('\n');
  const { text, reason } = run({
    diff,
    generated: ['src/schema.gen.js'],
    grep: () =>
      grepResult(
        [
          'src/a.js',
          'dist/bundle.js',
          'baselines/crap.json',
          'web/pnpm-lock.yaml',
          'src/schema.gen.js',
          'src/b.js',
        ].map((file) => `story-1:${file}:7:loadWidget();`),
      ),
  });
  assert.ok(
    text.endsWith(
      '<callers>\n## loadWidget\nsrc/b.js:7: loadWidget();\n</callers>\n',
    ),
    text,
  );
  assert.equal(reason, null);
});

test('AC-2: left-out lines never spend the per-symbol line cap', () => {
  const rows = Array.from(
    { length: 40 },
    (_, i) => `story-1:baselines/crap.json:${i + 1}:"loadWidget"`,
  );
  const { text, reason } = run({
    diff: fileDiff('src/a.js', '-export function loadWidget() {}'),
    grep: () => grepResult([...rows, 'story-1:src/b.js:3:loadWidget();']),
  });
  assert.match(text, /## loadWidget\nsrc\/b\.js:3: loadWidget\(\);\n/);
  assert.equal(reason, null);
});

test('below deep no grep runs and the section is empty', () => {
  for (const depth of ['light', 'standard', 'bogus']) {
    const { text, reason, calls } = run({ depth });
    assert.equal(text, '');
    assert.equal(reason, null);
    assert.equal(calls.length, 0);
  }
});

test('renders path:line: text under one heading per symbol inside <callers>', () => {
  const { text, reason } = run({
    grep: (args) =>
      args[5] === 'loadWidget'
        ? grepResult(['story-1:src/b.js:12:  return loadWidget(7);'])
        : undefined,
  });
  assert.match(text, /a caller the change breaks is a finding\./);
  assert.ok(
    text.endsWith(
      '<callers>\n## loadWidget\nsrc/b.js:12: return loadWidget(7);\n</callers>\n',
    ),
  );
  assert.equal(reason, null);
});

const incomplete = (n) =>
  `callers block incomplete: ${n} symbol(s) not checked in full`;

test('AC-3: the symbol cap counts the symbols it dropped', () => {
  const { grepped, reason } = run({ caps: { ...CAPS, maxSymbols: 3 } });
  assert.equal(grepped.length, 3);
  assert.equal(reason, incomplete(2));
});

test('AC-3: the per-symbol line cap keeps 25 lines and counts the symbol cut short', () => {
  const hits = Array.from(
    { length: 30 },
    (_, i) => `story-1:x.js:${i + 1}:alpha()`,
  );
  const { text, reason } = run({
    diff: fileDiff('a.js', '-export const alpha = 1;'),
    grep: () => grepResult(hits),
  });
  assert.equal(
    text.split('\n').filter((l) => l.startsWith('x.js:')).length,
    25,
  );
  assert.equal(reason, incomplete(1));
});

test('the total character cap drops a section that would overflow it', () => {
  const { text, reason } = run({
    diff: fileDiff(
      'a.js',
      '-export const alphaLonger = 1;',
      '-export const beta = 2;',
    ),
    grep: (args) =>
      grepResult([
        `story-1:x.js:1:${'y'.repeat(args[5] === 'beta' ? 10 : 60)}`,
      ]),
    caps: { ...CAPS, maxChars: 90 },
  });
  assert.match(text, /## alphaLonger/);
  assert.doesNotMatch(text, /## beta/);
  assert.equal(reason, incomplete(1));
});

test('a failed lookup is reported as unchecked, and no hits renders a placeholder', () => {
  const { text, reason } = run({
    diff: fileDiff('a.js', '-function alpha() {}'),
    grep: () => ({ status: 128, stdout: '', stderr: 'bad ref' }),
  });
  assert.match(text, /<callers>\n\(no references/);
  assert.equal(reason, incomplete(1));
});

const PROSE_DIFF = [
  'diff --git a/src/rules.js b/src/rules.js',
  '--- a/src/rules.js',
  '+++ b/src/rules.js',
  '@@ -1,10 +0,0 @@',
  '-export const BUG_CLASS_RULE =',
  '-  "Name each problem\'s bug class as a short kebab-case slug in `class`, " +',
  "-  'and the function is pure';",
  "-test('the prompt asks for a bug class and every instance', () => {});",
  '-const msg = `a class or function rules`;',
  "-export const URL_BASE = 'https://x.test/function nope';",
  '-export function markRepeats() {}',
  '-recordRun(); /* class the */ export class FindingLedger {}',
  '-const n = 1; // the function returns early',
  '-function findingId() {}',
  'diff --git a/docs/review.md b/docs/review.md',
  '--- a/docs/review.md',
  '+++ b/docs/review.md',
  '@@ -1 +1,2 @@',
  '-list. Its stable id (class or category, first instance file, and for a',
  '-the function is described as a review function rules',
].join('\n');

test('prose in strings, template literals, inline comments and docs hunks never yields a symbol', () => {
  const { grepped } = run({ diff: PROSE_DIFF });
  for (const word of ['and', 'as', 'is', 'or', 'rules', 'the', 'review']) {
    assert.ok(!grepped.includes(word), `stop-word "${word}" was grepped`);
  }
  assert.deepEqual(grepped, [
    'BUG_CLASS_RULE',
    'FindingLedger',
    'markRepeats',
    'findingId',
    'URL_BASE',
  ]);
});

test('the symbol cap is spent on real identifiers and counts only real ones as dropped', () => {
  const { grepped, reason } = run({
    diff: PROSE_DIFF,
    caps: { ...CAPS, maxSymbols: 3 },
  });
  assert.deepEqual(grepped, ['BUG_CLASS_RULE', 'FindingLedger', 'markRepeats']);
  assert.equal(reason, incomplete(2));
});
