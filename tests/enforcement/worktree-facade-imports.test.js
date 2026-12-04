/**
 * Shipped source reaches the worktree submodules only through the
 * `lib/worktree-manager.js` façade; `lib/worktree/` itself and test files
 * (which unit-test a submodule directly) are exempt.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../../.agents/scripts/lib/source-text/strip-js-comments.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const SCAN_ROOTS = ['.agents/scripts', 'bin', 'lib'];
const SKIP_DIRS = new Set(['__tests__', 'fixtures', 'node_modules']);
const FACADE = '.agents/scripts/lib/worktree-manager.js';
const SUBMODULE_DIR = '.agents/scripts/lib/worktree/';

const SUBMODULE_IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"`][^'"`]*\/worktree\/(?:inspector|lifecycle-manager|node-modules-strategy|bootstrapper)(?:\.js)?['"`]/;

/** @returns {string[]} repo-relative POSIX paths of shipped non-test `.js`. */
function listShippedSource() {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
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

function importsSubmodule(source) {
  return SUBMODULE_IMPORT_RE.test(stripJsComments(source));
}

describe('importsSubmodule', () => {
  it('flags static, dynamic and require imports of a worktree submodule', () => {
    assert.ok(
      importsSubmodule("import { x } from '../worktree/inspector.js';"),
    );
    assert.ok(
      importsSubmodule("await import('./lib/worktree/bootstrapper.js')"),
    );
    assert.ok(importsSubmodule("require('../worktree/lifecycle-manager')"));
    assert.ok(
      importsSubmodule("import a from './worktree/node-modules-strategy.js';"),
    );
  });

  it('passes the façade, unlisted submodules and comment mentions', () => {
    assert.equal(importsSubmodule("from '../worktree-manager.js';"), false);
    assert.equal(
      importsSubmodule("from '../worktree/canonical-path.js';"),
      false,
    );
    assert.equal(
      importsSubmodule("// from '../worktree/inspector.js'\n"),
      false,
    );
  });
});

describe('worktree submodule imports across shipped source', () => {
  it('only the façade and lib/worktree/ import a worktree submodule', () => {
    const files = listShippedSource();
    assert.ok(files.length > 100, `saw only ${files.length} files`);
    const offenders = files.filter(
      (file) =>
        file !== FACADE &&
        !file.startsWith(SUBMODULE_DIR) &&
        importsSubmodule(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    assert.deepEqual(
      offenders,
      [],
      `Import these through ${FACADE} instead:\n  ${offenders.join('\n  ')}`,
    );
  });
});
