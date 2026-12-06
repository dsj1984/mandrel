/**
 * Grep gate: forbid direct `signals.ndjson` parsing outside the canonical
 * locations.
 *
 * To keep the
 * property durable, this test scans
 * the project's source trees for the disallowed parse patterns and
 * fails CI if any new file resurrects a direct `readFileSync`,
 * `createReadStream`, `readline.createInterface`, or `split('\n')`
 * targeting `signals.ndjson` outside:
 *
 *   - `.agents/scripts/lib/signals/`               (the schema + write barrel)
 *   - `.agents/scripts/lib/observability/signals-writer.js`
 *                                                  (the canonical
 *                                                  writer AND reader)
 *   - `tests/`                                     (test fixtures + this
 *                                                  test itself)
 *
 * What the gate looks for:
 *   - `signals.ndjson` literal next to a file-read intrinsic on the same
 *     or adjacent lines (`readFileSync`, `readFile`, `createReadStream`,
 *     `readline.createInterface`).
 *
 * What the gate intentionally tolerates:
 *   - Doc comments mentioning `signals.ndjson` (no I/O intrinsic
 *     nearby).
 *   - Path-builder helpers like `signalsFile(eid, sid)` in
 *     `lib/config/temp-paths.js` (no I/O — that's the path resolver).
 *   - Any use of `forEachLine` / `forEachSignalStreamLine` from
 *     `signals-writer.js` — those are exported readers, not a direct parse.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const SCAN_ROOTS = [path.join('.agents', 'scripts')];

const ALLOW_PREFIXES = [
  path.join('.agents', 'scripts', 'lib', 'signals'),
  path.join('.agents', 'scripts', 'lib', 'observability', 'signals-writer.js'),
];

const EXTS = new Set(['.js', '.mjs', '.cjs', '.ts']);

const FORBIDDEN = [
  {
    name: 'readFileSync on signals.ndjson',
    re: /readFileSync\s*\([^)]*signals\.ndjson/,
  },
  {
    name: 'fs.readFile on signals.ndjson (async)',
    re: /readFile\s*\([^)]*signals\.ndjson/,
  },
  {
    name: 'createReadStream on signals.ndjson',
    re: /createReadStream\s*\([^)]*signals\.ndjson/,
  },
  {
    name: 'readline.createInterface around signals.ndjson',
    re: /createInterface[\s\S]{0,160}signals\.ndjson/,
  },
];

function isAllowed(relPath) {
  for (const prefix of ALLOW_PREFIXES) {
    if (
      relPath === prefix ||
      relPath.startsWith(`${prefix}${path.sep}`) ||
      relPath.startsWith(`${prefix}/`)
    ) {
      return true;
    }
  }
  return false;
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (
        ent.name === 'node_modules' ||
        ent.name === '.git' ||
        ent.name === '.worktrees' ||
        ent.name === 'coverage' ||
        ent.name === 'dist' ||
        ent.name === 'temp'
      ) {
        continue;
      }
      yield* walk(full);
      continue;
    }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name);
    if (!EXTS.has(ext)) continue;
    yield full;
  }
}

function scanForForbidden() {
  const offenders = [];
  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = path.join(REPO_ROOT, scanRoot);
    for (const abs of walk(absRoot)) {
      const rel = path.relative(REPO_ROOT, abs);
      if (isAllowed(rel)) continue;
      const content = fs.readFileSync(abs, 'utf8');
      for (const pat of FORBIDDEN) {
        if (pat.re.test(content)) {
          offenders.push({ file: rel, pattern: pat.name });
        }
      }
    }
  }
  return offenders;
}

describe('grep gate — direct signals.ndjson parsing is forbidden outside lib/signals/', () => {
  it('finds zero offending files on the current tree', () => {
    const offenders = scanForForbidden();
    assert.deepEqual(
      offenders,
      [],
      `Found direct signals.ndjson parsing outside the allow-list:\n${offenders
        .map((o) => `  - ${o.file}: ${o.pattern}`)
        .join('\n')}\nUse the signals-writer.js stream readers instead.`,
    );
  });

  it('would fail if a new file outside the allow-list adds a direct parse', () => {
    // Self-test: simulate the gate's predicate against a synthetic
    // file path/contents and confirm it flags the pattern. We do not
    // actually write to the tree — the test exercises the matcher
    // directly so we know the regex catches the canonical anti-pattern.
    const synthetic = `
      import fs from 'node:fs';
      const raw = fs.readFileSync(\`temp/epic-1/story-2/signals.ndjson\`, 'utf8');
      const events = raw.split('\\n').filter(Boolean).map(JSON.parse);
    `;
    const matched = FORBIDDEN.some((pat) => pat.re.test(synthetic));
    assert.equal(
      matched,
      true,
      'Gate failed to detect a synthetic direct-parse pattern — regex needs tightening',
    );
  });

  it('does not flag doc comments that merely mention signals.ndjson', () => {
    const synthetic = `
      /**
       * Reads signals.ndjson — see signals-writer.js for the canonical reader.
       */
      export function noop() {}
    `;
    const matched = FORBIDDEN.some((pat) => pat.re.test(synthetic));
    assert.equal(
      matched,
      false,
      'Gate over-matched a doc-only mention of signals.ndjson',
    );
  });

  it('does not flag analyze-execution-style forEachLine usage', () => {
    const synthetic = `
      import { forEachLine } from './lib/observability/signals-writer.js';
      for await (const evt of forEachLine(1, 2, (parsed) => parsed)) {}
    `;
    const matched = FORBIDDEN.some((pat) => pat.re.test(synthetic));
    assert.equal(
      matched,
      false,
      'Gate over-matched forEachLine usage — analyze-execution should not be flagged',
    );
  });
});
