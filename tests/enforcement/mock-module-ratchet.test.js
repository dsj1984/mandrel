/**
 * `mock.module` is a ratchet: only the allowlisted test files may use it, and
 * an allowlisted file that stops using it must leave the list. Prefer an
 * injected seam (an `opts` or `deps` parameter) for new tests.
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
const SCAN_ROOTS = ['tests', '.agents', 'bin', 'lib', 'scripts'];
const SKIP_DIRS = new Set(['fixtures', 'node_modules']);

const ALLOWLIST = Object.freeze([
  'tests/baselines/refresh-service.api.test.js',
  'tests/scripts/bootstrap-collect-confirm.test.js',
  'tests/scripts/bootstrap-phases-coverage.test.js',
  'tests/single-story-close-orchestration.test.js',
  'tests/single-story-close-push-tree.test.js',
  'tests/single-story-close-review-overlap.test.js',
  'tests/single-story-close-review.test.js',
  'tests/single-story-close-sync.test.js',
  'tests/single-story-confirm-merge-backfill.test.js',
]);

const MOCK_MODULE_RE = /\bmock\.module\s*\(/;

/** @returns {string[]} repo-relative POSIX paths of every `*.test.js`. */
function listTestFiles() {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.test.js')) {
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

function usesMockModule(source) {
  return MOCK_MODULE_RE.test(stripJsComments(source));
}

/**
 * @param {string[]} users
 * @param {readonly string[]} allowlist
 */
function diffAgainstAllowlist(users, allowlist) {
  const allowed = new Set(allowlist);
  const used = new Set(users);
  return {
    unallowed: users.filter((file) => !allowed.has(file)),
    stale: allowlist.filter((file) => !used.has(file)),
  };
}

describe('usesMockModule', () => {
  it('counts calls, not comment mentions', () => {
    // Split so this file's own source is not a call site.
    assert.ok(usesMockModule(`t.mock.${'module'}(URL, {});`));
    assert.equal(usesMockModule('// via `t.mock.module` here\n'), false);
  });
});

describe('diffAgainstAllowlist', () => {
  it('reports a new user and a stale entry', () => {
    assert.deepEqual(diffAgainstAllowlist(['a', 'c'], ['a', 'b']), {
      unallowed: ['c'],
      stale: ['b'],
    });
  });
});

describe('mock.module users across the test tree', () => {
  it('match the committed allowlist exactly', () => {
    const users = listTestFiles().filter((file) =>
      usesMockModule(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    const { unallowed, stale } = diffAgainstAllowlist(users, ALLOWLIST);
    assert.deepEqual(
      unallowed,
      [],
      `New mock.module user(s); inject a seam instead:\n  ${unallowed.join('\n  ')}`,
    );
    assert.deepEqual(
      stale,
      [],
      `Allowlisted file(s) no longer use mock.module; remove them from ALLOWLIST:\n  ${stale.join('\n  ')}`,
    );
  });
});
