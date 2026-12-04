/**
 * Shipped source sleeps through `lib/util/sleep.js` or polls through
 * `lib/util/poll-loop.js`; a `new Promise` whose `setTimeout` only resolves
 * it is a hand-rolled copy. A timer that resolves a value or rejects is a
 * timeout race, not a sleep, and stays legal. Tests are out of scope.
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
const HELPERS = new Set([
  '.agents/scripts/lib/util/sleep.js',
  '.agents/scripts/lib/util/poll-loop.js',
]);

/**
 * The executor's first parameter, then a `setTimeout` whose callback is that
 * parameter or a zero-argument call of it.
 */
const HAND_ROLLED_SLEEP_RE =
  /new\s+Promise\s*\(\s*(?:async\s*)?\(?\s*(\w+)[^)]*?\)?\s*=>[\s\S]{0,200}?setTimeout\s*\(\s*(?:\1\s*[,)]|\(\s*\)\s*=>\s*\{?\s*\1\s*\(\s*\))/;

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

function handRollsSleep(source) {
  return HAND_ROLLED_SLEEP_RE.test(stripJsComments(source));
}

describe('handRollsSleep', () => {
  it('flags the one-liner, block and arrow-call forms', () => {
    assert.ok(
      handRollsSleep(
        'await new Promise((resolve) => setTimeout(resolve, ms));',
      ),
    );
    assert.ok(handRollsSleep('new Promise(r => { setTimeout(r, 10); })'));
    assert.ok(
      handRollsSleep('new Promise((res) => setTimeout(() => res(), delay))'),
    );
  });

  it('passes timeout races, helpers and comment mentions', () => {
    assert.equal(
      handRollsSleep(
        'new Promise((resolve) => { timer = setTimeout(() => resolve(null), t); })',
      ),
      false,
    );
    assert.equal(
      handRollsSleep(
        'new Promise((_, reject) => setTimeout(() => reject(err), t))',
      ),
      false,
    );
    assert.equal(handRollsSleep('await defaultSleep(ms);'), false);
    assert.equal(
      handRollsSleep('// new Promise((r) => setTimeout(r, 5))\n'),
      false,
    );
  });
});

describe('sleep and poll loops across shipped source', () => {
  it('only the shared helpers build a sleep from new Promise + setTimeout', () => {
    const files = listShippedSource();
    assert.ok(files.length > 100, `saw only ${files.length} files`);
    const offenders = files.filter(
      (file) =>
        !HELPERS.has(file) &&
        handRollsSleep(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    assert.deepEqual(
      offenders,
      [],
      `Use defaultSleep (lib/util/sleep.js) or pollUntil (lib/util/poll-loop.js):\n  ${offenders.join('\n  ')}`,
    );
  });

  it('the helpers themselves still match, so the pattern is live', () => {
    for (const helper of HELPERS) {
      assert.ok(
        handRollsSleep(fs.readFileSync(path.join(REPO_ROOT, helper), 'utf8')),
        helper,
      );
    }
  });
});
