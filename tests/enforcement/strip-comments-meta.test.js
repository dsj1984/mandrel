/**
 * An enforcement test that regex-scans JS source must read code, not prose:
 * it strips comments with the shared `stripJsComments` helper, so a guard's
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

/** Local strippers that also blank string literals, stricter than the helper. */
const STRICTER_STRIPPERS = Object.freeze({
  'logger-fatal.test.js': 'blanks strings so a quoted message is not a call',
  'no-console.test.js': 'blanks strings so a quoted console call is not one',
  'process-exit.test.js': 'blanks strings so a quoted exit is not a call',
});

const READS_FILES_RE = /\breadFileSync\s*\(/;
const SELECTS_JS_RE = /\bendsWith\(\s*['"`](?:\.test)?\.js['"`]\s*\)/;
const IMPORTS_HELPER_RE =
  /import\s*\{[^}]*\bstripJsComments\b[^}]*\}\s*from\s*['"][^'"]*\/source-text\/strip-js-comments\.js['"]/;
const CALLS_HELPER_RE = /\bstripJsComments\s*\(/;

function scansJsSource(code) {
  return READS_FILES_RE.test(code) && SELECTS_JS_RE.test(code);
}

function usesSharedStripper(code) {
  return IMPORTS_HELPER_RE.test(code) && CALLS_HELPER_RE.test(code);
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
});

describe('enforcement tests that scan JS source', () => {
  const files = fs
    .readdirSync(ENFORCEMENT_DIR)
    .filter((name) => name.endsWith('.test.js'))
    .sort();
  const code = (name) =>
    stripJsComments(fs.readFileSync(path.join(ENFORCEMENT_DIR, name), 'utf8'));

  it('strip comments with the shared helper', () => {
    const offenders = files.filter(
      (name) =>
        !Object.hasOwn(STRICTER_STRIPPERS, name) &&
        scansJsSource(code(name)) &&
        !usesSharedStripper(code(name)),
    );
    assert.deepEqual(
      offenders,
      [],
      `Strip comments with stripJsComments (lib/source-text/strip-js-comments.js) before matching:\n  ${offenders.join('\n  ')}`,
    );
  });

  it('every stricter-stripper exemption is a live source scanner', () => {
    for (const name of Object.keys(STRICTER_STRIPPERS)) {
      assert.ok(files.includes(name), `${name} no longer exists`);
      assert.ok(scansJsSource(code(name)), `${name} no longer scans source`);
    }
  });
});
