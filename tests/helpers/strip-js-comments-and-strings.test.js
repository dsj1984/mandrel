import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stripJsCommentsAndStrings } from './strip-js-comments-and-strings.js';

const CALL_RE = /\bprocess\.exit\s*\(/;

function newlineIndexes(text) {
  return [...text].flatMap((ch, i) => (ch === '\n' ? [i] : []));
}

const SHAPES = {
  'line comment': 'a(); // process.exit(1)\nb();',
  'block comment': 'a(); /* process.exit(1)\n * more */ b();',
  'single-quoted string': "a('process.exit(1)');\nb();",
  'double-quoted string': 'a("process.exit(1)");\nb();',
  'template literal': 'a(`process.exit(1)\n$' + '{x} line two`);\nb();',
  'escape pairs': "a('it\\'s process.exit(1) \\\\');\nb('\\n');",
  'backslash-newline continuation': "a('one \\\nprocess.exit(1)');\nb();",
  'unterminated block comment': 'a();\n/* process.exit(1)\n never closed',
  'unterminated template': 'a();\n`process.exit(1)\n never closed',
  'unterminated quoted string': "a('process.exit(1)\nb();",
  'trailing lone backslash': "a('process.exit(1) \\",
  'CRLF line endings': 'a(); // process.exit(1)\r\nb("x");\r\n',
};

describe('stripJsCommentsAndStrings', () => {
  for (const [name, source] of Object.entries(SHAPES)) {
    it(`${name}: keeps length and newline positions, blanks the call`, () => {
      const out = stripJsCommentsAndStrings(source);
      assert.equal(out.length, source.length);
      assert.deepEqual(newlineIndexes(out), newlineIndexes(source));
      assert.equal(CALL_RE.test(out), false, JSON.stringify(out));
    });
  }

  it('blanks every non-newline character of a comment or literal, delimiters included', () => {
    assert.equal(stripJsCommentsAndStrings('x/* a\nb */y'), 'x    \n    y');
    assert.equal(stripJsCommentsAndStrings('x// ab\ny'), 'x     \ny');
    assert.equal(stripJsCommentsAndStrings("x'a\\'b'y"), 'x      y');
    assert.equal(stripJsCommentsAndStrings('x`a\nb`y'), 'x  \n  y');
  });

  it('leaves the same call pattern in code intact', () => {
    const source = "// process.exit(1)\nprocess.exit(2); // 'x'\n";
    const out = stripJsCommentsAndStrings(source);
    assert.equal(out.split('\n')[1].trimEnd(), 'process.exit(2);');
    assert.equal(
      out.indexOf('process.exit'),
      source.indexOf('process.exit(2)'),
    );
  });

  it('ends a quoted literal at an unescaped newline, so the next line is code', () => {
    const out = stripJsCommentsAndStrings("const re = /'/;\nprocess.exit(1);");
    assert.ok(CALL_RE.test(out));
  });

  it('keeps a continued string blanked across the backslash-newline', () => {
    const out = stripJsCommentsAndStrings("'a \\\nb' + c");
    assert.equal(out, '    \n   + c');
  });

  it('returns the empty string for nullish input and never throws', () => {
    assert.equal(stripJsCommentsAndStrings(undefined), '');
    assert.equal(stripJsCommentsAndStrings(null), '');
    assert.equal(stripJsCommentsAndStrings(''), '');
    for (const odd of ['/', '/*', '//', "'", '`\\', '"\\']) {
      assert.equal(stripJsCommentsAndStrings(odd).length, odd.length);
    }
  });
});
