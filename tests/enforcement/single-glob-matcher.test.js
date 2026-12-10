/**
 * single-glob-matcher.test.js — every repo-relative glob is matched through
 * `.agents/scripts/lib/util/glob-match.js`, so pattern semantics cannot
 * differ by caller. In the shipped tree, no other module may import a glob
 * library or declare a hand-written glob-to-RegExp converter.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../../.agents/scripts/lib/source-text/strip-js-comments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const SCAN_ROOTS = ['.agents/scripts', 'bin', 'lib'];
const SKIP_DIRS = new Set([
  '.git',
  '.worktrees',
  '__tests__',
  'coverage',
  'fixtures',
  'node_modules',
  'temp',
]);

const MATCHER = '.agents/scripts/lib/util/glob-match.js';

/** Each entry needs a one-line reason beside it. */
const ALLOWLIST = new Map([]);

const GLOB_LIBRARY_IMPORT_RE =
  /(?:from\s*|require\(\s*|import\(\s*)['"](?:minimatch|picomatch|micromatch)(?:\/[^'"]*)?['"]/;

const DECLARED_NAME_RE =
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g;

const CONVERTER_NAME_RE = /glob\w*to\w*reg/i;

/** @returns {string[]} the reasons `source` breaks the single-matcher rule. */
function offences(source) {
  const code = stripJsComments(source);
  const found = [];
  if (GLOB_LIBRARY_IMPORT_RE.test(code)) found.push('imports a glob library');
  for (const m of code.matchAll(DECLARED_NAME_RE)) {
    const name = m[1] ?? m[2];
    if (CONVERTER_NAME_RE.test(name)) found.push(`declares ${name}`);
  }
  return found;
}

function listSourceFiles() {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (
        entry.isFile() &&
        entry.name.endsWith('.js') &&
        !entry.name.endsWith('.test.js')
      ) {
        found.push(path.relative(REPO_ROOT, full).split(path.sep).join('/'));
      }
    }
  };
  for (const root of SCAN_ROOTS) {
    const abs = path.join(REPO_ROOT, root);
    if (fs.existsSync(abs)) walk(abs);
  }
  return found.sort();
}

describe('offences (the rule itself)', () => {
  it('flags a second minimatch importer, in every import form', () => {
    for (const src of [
      "import { Minimatch } from 'minimatch';",
      "const pm = require('picomatch');",
      "const mm = await import('micromatch');",
    ]) {
      assert.deepEqual(offences(src), ['imports a glob library'], src);
    }
  });

  it('flags a hand-written glob-to-RegExp function', () => {
    assert.deepEqual(offences('export function globToRegexp(g) {}'), [
      'declares globToRegexp',
    ]);
    assert.deepEqual(offences('const globPatternToRegex = (g) => g;'), [
      'declares globPatternToRegex',
    ]);
  });

  it('ignores prose, comments and string mentions', () => {
    assert.deepEqual(
      offences(
        "// import from 'minimatch'; function globToRegexp\n" +
          "const probe = path.join(root, 'node_modules', 'minimatch');",
      ),
      [],
    );
  });
});

describe('glob matching across the shipped tree', () => {
  const files = listSourceFiles();
  const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

  it('scans a non-trivial set of source files', () => {
    assert.ok(files.length > 100, `saw ${files.length} files`);
  });

  it('only the shared matcher imports a glob library or converts globs', () => {
    const violations = files
      .filter((file) => file !== MATCHER && !ALLOWLIST.has(file))
      .flatMap((file) => offences(read(file)).map((o) => `${file}: ${o}`));
    assert.deepEqual(
      violations,
      [],
      `match globs through ${MATCHER} (globMatcher / isGlobMatch / scanGlob)`,
    );
  });

  it('the shared matcher is the module that imports the library', () => {
    assert.deepEqual(offences(read(MATCHER)), ['imports a glob library']);
  });
});
