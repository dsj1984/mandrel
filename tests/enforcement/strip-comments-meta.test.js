/**
 * An enforcement test that regex-scans JS source must read code, not prose:
 * it strips comments with a shared helper (`stripJsComments`, or
 * `stripJsCommentsAndStrings` when literals must go too), so a guard's
 * own rationale can never satisfy or trip it. A test counts as a JS-source
 * scanner when it reads files and selects them by a `.js` suffix; markdown
 * scanners are out of scope.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../../.agents/scripts/lib/source-text/strip-js-comments.js';

const ENFORCEMENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const READS_FILES_RE = /\breadFileSync\s*\(/;
const SELECTS_JS_RE = /\bendsWith\(\s*['"`](?:\.test)?\.js['"`]\s*\)/;

/** [exported name, module path suffix] of each shared stripper. */
const SHARED_STRIPPERS = [
  ['stripJsComments', 'source-text/strip-js-comments.js'],
  ['stripJsCommentsAndStrings', 'helpers/strip-js-comments-and-strings.js'],
];

function scansJsSource(code) {
  return READS_FILES_RE.test(code) && SELECTS_JS_RE.test(code);
}

function usesSharedStripper(code) {
  return SHARED_STRIPPERS.some(([name, modulePath]) => {
    const imports = new RegExp(
      `import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*['"][^'"]*/${modulePath.replaceAll('.', '\\.')}['"]`,
    );
    return imports.test(code) && new RegExp(`\\b${name}\\s*\\(`).test(code);
  });
}

describe('classification', () => {
  const helperImport =
    "import { stripJsComments } from '../../x/source-text/strip-js-comments.js';";

  it('a .js-selecting file reader is a source scanner; a .md one is not', () => {
    const reader = "fs.readFileSync(f); e.name.endsWith('.js');";
    assert.ok(scansJsSource(reader));
    assert.equal(scansJsSource(reader.replace('.js', '.md')), false);
  });

  it('needs both the helper import and a call, outside comments', () => {
    assert.ok(usesSharedStripper(`${helperImport}\nstripJsComments(src);`));
    assert.equal(usesSharedStripper(helperImport), false);
    assert.equal(
      usesSharedStripper(
        stripJsComments(`// ${helperImport}\n// stripJsComments(src)`),
      ),
      false,
    );
  });

  it('accepts the comment-and-string helper, import and call together', () => {
    const stricterImport =
      "import { stripJsCommentsAndStrings } from '../helpers/strip-js-comments-and-strings.js';";
    assert.ok(
      usesSharedStripper(`${stricterImport}\nstripJsCommentsAndStrings(src);`),
    );
    assert.equal(usesSharedStripper(stricterImport), false);
    assert.equal(
      usesSharedStripper(`${stricterImport}\nstripJsComments(src);`),
      false,
    );
    assert.equal(
      usesSharedStripper(`${helperImport}\nstripJsCommentsAndStrings(src);`),
      false,
    );
  });
});

describe('enforcement tests that scan JS source', () => {
  const files = fs
    .readdirSync(ENFORCEMENT_DIR)
    .filter((name) => name.endsWith('.test.js'))
    .sort();
  const code = (name) =>
    stripJsComments(fs.readFileSync(path.join(ENFORCEMENT_DIR, name), 'utf8'));

  it('strip comments with a shared helper', () => {
    const offenders = files.filter(
      (name) => scansJsSource(code(name)) && !usesSharedStripper(code(name)),
    );
    assert.deepEqual(
      offenders,
      [],
      `Strip comments with stripJsComments (lib/source-text/strip-js-comments.js) or stripJsCommentsAndStrings (tests/helpers/strip-js-comments-and-strings.js) before matching:\n  ${offenders.join('\n  ')}`,
    );
  });
});
