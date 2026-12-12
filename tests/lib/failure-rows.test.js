import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractFailureRows,
  quoteFailureRows,
  tapFailureRows,
} from '../../.agents/scripts/lib/failure-rows.js';

const ESC = String.fromCharCode(27);

describe('extractFailureRows', () => {
  it('quotes a failure marker and up to three indented rows after it', () => {
    const out = [
      'noise',
      '[run-lint] ✗ biome exited 1',
      '  row one',
      '  row two',
      '  row three',
      '  row four',
      'trailing',
    ].join('\n');
    assert.deepEqual(extractFailureRows(out), [
      '✗ biome exited 1',
      'row one',
      'row two',
      'row three',
    ]);
  });

  it('quotes a biome header without its rule and the Found summary', () => {
    const out = [
      'src/a.js:3:1 lint/style/useConst  FIXABLE  ━━━━━━━━━━━━',
      '  × This let is never reassigned.',
      'Found 2 errors.',
      'Found 1 warning.',
    ].join('\n');
    assert.deepEqual(extractFailureRows(out), [
      'src/a.js:3:1 lint/style/useConst  FIXABLE',
      'Found 2 errors.',
      'Found 1 warning.',
    ]);
  });

  it('quotes check-baselines FAIL, remedy, row and schema-error lines', () => {
    const out = [
      '[check-baselines] 2 gate(s) — breaches=0, regressions=1',
      '[gate-x]   - crap: FAIL (breaches=0, regressions=1)',
      '[gate-x]     ↳ remedy: fix the named rows',
      '[gate-x]     · a.js::f: crap 3 → 9',
      '  - coverage: PASS',
      '  ! schema error (mutation): bad',
    ].join('\n');
    assert.deepEqual(extractFailureRows(out), [
      '- crap: FAIL (breaches=0, regressions=1)',
      '↳ remedy: fix the named rows',
      '· a.js::f: crap 3 → 9',
      '! schema error (mutation): bad',
    ]);
  });

  it('quotes quality-preview body rows and Totals, not header or placeholder', () => {
    const out = [
      '| file | MI delta | worst CRAP delta | n |',
      '| --- | --- | --- | --- |',
      '| a.js | -1.00 | +2.00 | 0 |',
      '| _(no per-file regressions)_ | — | — | — |',
      'Totals: MI regressions=1 · CRAP violations=0',
    ].join('\n');
    assert.deepEqual(extractFailureRows(out), [
      '| a.js | -1.00 | +2.00 | 0 |',
      'Totals: MI regressions=1 · CRAP violations=0',
    ]);
  });

  it('strips ANSI, de-duplicates, truncates to 200 chars and caps', () => {
    const long = `✖ ${'x'.repeat(300)}`;
    const out = [
      `${ESC}[31m✖ red${ESC}[0m`,
      '✖ red',
      long,
      ...Array.from({ length: 20 }, (_, i) => `✖ item ${i}`),
    ].join('\n');
    const rows = extractFailureRows(out, { max: 4 });
    assert.equal(rows.length, 4);
    assert.equal(rows[0], '✖ red');
    assert.equal(rows[1].length, 200);
    assert.equal(rows[2], '✖ item 0');
  });

  it('returns an empty list when nothing matches', () => {
    assert.deepEqual(extractFailureRows('all good\nnothing here'), []);
    assert.deepEqual(extractFailureRows(undefined), []);
  });

  it('taps an opted-in stream, passing every line through', () => {
    const seen = [];
    const { tap, rowsResult } = tapFailureRows(true, (l) => seen.push(l));
    for (const l of ['noise', '✖ a', '✖ b']) tap(l);
    assert.deepEqual(seen, ['noise', '✖ a', '✖ b']);
    assert.deepEqual(rowsResult(), { failureRows: ['✖ a', '✖ b'] });
    const off = tapFailureRows(false, () => {});
    off.tap('✖ a');
    assert.deepEqual(off.rowsResult(), {});
  });

  it('quotes rows for a finding, or nothing', () => {
    assert.equal(
      quoteFailureRows('✖ a\nFound 1 error.'),
      ': ✖ a; Found 1 error.',
    );
    assert.equal(quoteFailureRows('fine'), '');
  });
});

const BEGIN = '::mandrel-findings::begin';
const END = '::mandrel-findings::end';

function extracted(output, opts) {
  const rows = extractFailureRows(output, opts);
  return { rows: [...rows], dropped: rows.dropped };
}

function tapped(lines) {
  const { tap, rowsResult } = tapFailureRows(true, () => {});
  for (const l of lines) tap(l);
  const { failureRows, failureRowsDropped = 0 } = rowsResult();
  return { rows: failureRows, dropped: failureRowsDropped };
}

describe('findings blocks', () => {
  it('quotes only the non-empty lines inside a block, never the markers', () => {
    const out = [
      '✗ guard self-test printed this',
      'Found 3 errors.',
      `[lint] ${BEGIN}`,
      '  src/a.js: broken  ',
      '',
      '✖ the failing arm',
      END,
      '✗ after the block',
    ].join('\n');
    assert.deepEqual(extractFailureRows(out), [
      'src/a.js: broken',
      '✖ the failing arm',
    ]);
  });

  it('runs an unterminated block to the end and joins several blocks', () => {
    const out = [BEGIN, 'one', END, 'outside', BEGIN, 'two', 'three'].join(
      '\n',
    );
    assert.deepEqual(extractFailureRows(out), ['one', 'two', 'three']);
  });

  it('caps, de-duplicates and counts the rows a block loses', () => {
    const lines = [
      BEGIN,
      'a',
      'a',
      ...Array.from({ length: 5 }, (_, i) => `r${i}`),
    ];
    assert.deepEqual(extracted(lines.join('\n'), { max: 3 }), {
      rows: ['a', 'r0', 'r1'],
      dropped: 3,
    });
  });
});

describe('biome notes', () => {
  const note = [
    'biome.jsonc:2:14 deserialize ━━━━━━━━━━',
    '',
    '  i The configuration schema version does not match the CLI version',
    '',
    '  i Run the command biome migrate to migrate the configuration file.',
  ];

  it('skips a diagnostic whose body holds only notes', () => {
    assert.deepEqual(
      extractFailureRows([...note, 'Found 1 error.'].join('\n')),
      ['Found 1 error.'],
    );
    const unicode = note.map((l) => l.replace('  i ', '  ℹ '));
    assert.deepEqual(extractFailureRows(unicode.join('\n')), []);
  });

  it('quotes a diagnostic led by an error or warning, in order', () => {
    for (const glyph of ['×', '✖', '!', '⚠']) {
      const out = [
        ...note,
        `src/a.js:1:1 lint/x ━━━━`,
        `  ${glyph} bad thing`,
        'src/b.js:2:1 lint/y ━━━━',
        'Found 2 errors.',
      ].join('\n');
      const rows = extractFailureRows(out);
      assert.equal(rows[0], 'src/a.js:1:1 lint/x', glyph);
      assert.equal(rows.at(-2), 'src/b.js:2:1 lint/y', glyph);
      assert.equal(rows.at(-1), 'Found 2 errors.', glyph);
    }
  });
});

describe('rows the cap cut', () => {
  const many = Array.from({ length: 13 }, (_, i) => `✖ item ${i}`);

  it('ends the quote with the count not shown, unchanged when none were cut', () => {
    assert.equal(
      quoteFailureRows(many.join('\n')),
      `: ${many.slice(0, 10).join('; ')}; (3 more not shown)`,
    );
    assert.equal(quoteFailureRows('✖ a'), ': ✖ a');
    assert.deepEqual(extracted('✖ a'), { rows: ['✖ a'], dropped: 0 });
  });

  it('counts each distinct cut line once', () => {
    const twice = [...many, ...many].join('\n');
    assert.match(quoteFailureRows(twice), /; \(3 more not shown\)$/);
    const block = [BEGIN, 'a', 'b', 'c', 'c', 'c'].join('\n');
    assert.equal(extractFailureRows(block, { max: 2 }).dropped, 1);
  });

  it('gives the tap and the extractor the same rows and dropped count', () => {
    const outputs = [
      many,
      ['noise', ...many, BEGIN, ...many.map((l) => `${l}!`), END, '✖ x'],
      [
        'biome.jsonc:2:14 deserialize ━━━',
        '  i note',
        'src/a.js:1:1 lint/x ━━━',
        '  × bad',
        ...many,
      ],
    ];
    for (const lines of outputs) {
      assert.deepEqual(tapped(lines), extracted(lines.join('\n')));
    }
  });
});
