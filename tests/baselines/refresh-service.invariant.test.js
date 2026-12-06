/**
 * refresh-service.invariant.test.js — guard against direct kind-internal
 * baseline writes that bypass refreshBaseline().
 *
 * It scans `.agents/scripts/`
 * for direct invocations of the legacy kind-specific writers / regenerators
 * that the Unified Baseline Refresh Service is contracted to replace, and
 * fails when any new caller appears outside the refresh-service module
 * itself.
 *
 * **Synthetic-call self-test.** The same scanner is exercised at the end
 * of this file against a synthetic source string that contains a
 * forbidden call. The scanner must detect it. This is what makes the
 * guard robust against drift: if someone replaces the production scanner
 * with a no-op the self-test still fires.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Forbidden-call patterns. Each entry is a regex that matches a known
// pre-service direct call to a kind-internal writer or regenerator. The
// scanner reports every line that matches any of these patterns and is
// not in an allowlisted file.
const FORBIDDEN_PATTERNS = Object.freeze([
  // Coverage / lint legacy savers — wrappers around fs.writeFileSync that
  // produce baseline JSON.
  /\bwriteBaseline\s*\(/,
  /\bsaveBaseline\s*\(/,

  /\bregenerateMainFromTree\s*\(/,

  /\benforce[A-Z][A-Za-z]*Floor\s*\(/,
]);

// Migration allowlist. Paths are
// POSIX-relative to REPO_ROOT.
const MIGRATION_ALLOWLIST = Object.freeze(
  new Set([
    '.agents/scripts/lib/coverage-baseline.js',
    '.agents/scripts/lib/baseline-snapshot.js',
    '.agents/scripts/lib/gates/baseline-store.js',

    '.agents/scripts/lib/orchestration/story-close/auto-refresh-runner.js',

    // Story #2204 (finalize → refreshBaseline) — MIGRATED. Removed from
    // allowlist; finalize now routes through refreshBaseline() and no
    // longer calls regenerateMainFromTree directly.
  ]),
);

// The service module itself is the only legitimate home for direct calls
// to the writer / canonicalise / etc. machinery. It is explicitly exempt
// from the scan.
const SERVICE_MODULE = '.agents/scripts/lib/baselines/refresh-service.js';

// Directories the scanner walks. Scoped to source roots only — tests are
// not in scope because tests legitimately import the helpers they cover.
const SCAN_ROOTS = Object.freeze(['.agents/scripts']);

const SKIP_DIR_NAMES = Object.freeze(
  new Set(['node_modules', '.git', '.worktrees', 'temp', 'tests', 'fixtures']),
);

function listJsFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (SKIP_DIR_NAMES.has(ent.name)) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listJsFiles(abs));
    } else if (ent.isFile() && abs.endsWith('.js')) {
      out.push(abs);
    }
  }
  return out;
}

/**
 * Scan `source` for any FORBIDDEN_PATTERNS hit. Returns the list of
 * matching lines (line numbers + match text). Pure: takes a string, no
 * I/O. This is the seam the synthetic self-test calls.
 *
 * @returns {Array<{line: number, text: string, pattern: string}>}
 */
export function scanForForbidden(source) {
  if (typeof source !== 'string') return [];
  const hits = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    // Skip comment-only lines so a doc-comment mentioning the forbidden
    // name doesn't flag.
    const trimmed = text.trimStart();
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('/*')
    ) {
      continue;
    }
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(text)) {
        hits.push({ line: i + 1, text: text.trim(), pattern: pattern.source });
        break;
      }
    }
  }
  return hits;
}

function relPosix(abs) {
  return path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
}

/**
 * @param {Array<{rel: string, source: string}>} entries `rel` is POSIX-relative to REPO_ROOT.
 * @returns {Array<{file: string, hits: Array<{line: number, text: string, pattern: string}>}>}
 */
function collectOffenders(entries) {
  const offenders = [];
  for (const { rel, source } of entries) {
    if (rel === SERVICE_MODULE) continue;
    const hits = scanForForbidden(source);
    if (hits.length === 0) continue;
    if (MIGRATION_ALLOWLIST.has(rel)) continue;
    offenders.push({ file: rel, hits });
  }
  return offenders;
}

describe('refresh-service invariant (Task #2208)', () => {
  it('AC: scanForForbidden detects a synthetic direct call', () => {
    const synthetic = [
      '// File-level comment',
      "import { x } from 'y';",
      'function naughty() {',
      '  return writeBaseline(workDir, baseline);',
      '}',
    ].join('\n');
    const hits = scanForForbidden(synthetic);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 4);
    assert.match(hits[0].text, /writeBaseline\(/);
  });

  it('AC: scanForForbidden detects regenerateMainFromTree calls', () => {
    const hits = scanForForbidden('  await regenerateMainFromTree(opts);');
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /regenerateMainFromTree/);
  });

  it('AC: scanForForbidden detects kind-specific enforce*Floor calls', () => {
    const hits = scanForForbidden('  enforceMiFloor(rows);');
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /enforceMiFloor/);
  });

  it('AC: scanForForbidden ignores comment-only mentions', () => {
    const synthetic = [
      '// In Story #2199 we remove writeBaseline(...) entirely',
      ' * Once writeBaseline() is gone, this comment can be cleaned up.',
      '/* writeBaseline(legacy) */',
    ].join('\n');
    assert.deepEqual(scanForForbidden(synthetic), []);
  });

  it('AC: scanForForbidden returns [] on non-string input', () => {
    assert.deepEqual(scanForForbidden(null), []);
    assert.deepEqual(scanForForbidden(undefined), []);
    assert.deepEqual(scanForForbidden(42), []);
  });
});

describe('refresh-service invariant — repository scan', () => {
  it('AC: only allowlisted (pre-migration) files carry forbidden calls', () => {
    const entries = [];

    for (const root of SCAN_ROOTS) {
      const rootAbs = path.join(REPO_ROOT, root);
      try {
        if (!statSync(rootAbs).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const abs of listJsFiles(rootAbs)) {
        entries.push({ rel: relPosix(abs), source: readFileSync(abs, 'utf8') });
      }
    }
    assert.ok(entries.length > 0, 'the scan must read at least one file');
    const offenders = collectOffenders(entries);

    if (offenders.length > 0) {
      const summary = offenders
        .map(
          ({ file, hits }) =>
            `\n  ${file}:\n${hits
              .map((h) => `    line ${h.line}: ${h.text}`)
              .join('\n')}`,
        )
        .join('');
      assert.fail(
        `Found ${offenders.length} non-allowlisted file(s) with forbidden direct kind calls (AC-1). ` +
          `Route the call through refreshBaseline() from .agents/scripts/lib/baselines/refresh-service.js, or ` +
          `(if you're migrating a known site) update MIGRATION_ALLOWLIST in this test file.${summary}`,
      );
    }
  });

  it('refresh-service module is exempt from the scan', () => {
    const source = '  writeBaseline(workDir, baseline);';
    const elsewhere = '.agents/scripts/lib/not-allowlisted.js';
    assert.deepEqual(collectOffenders([{ rel: SERVICE_MODULE, source }]), []);
    const offenders = collectOffenders([{ rel: elsewhere, source }]);
    assert.deepEqual(
      offenders.map((o) => o.file),
      [elsewhere],
    );
  });

  it('migration allowlist is non-empty and references the expected pre-migration sites', () => {
    assert.ok(MIGRATION_ALLOWLIST.size > 0);
    assert.ok(
      MIGRATION_ALLOWLIST.has(
        '.agents/scripts/lib/orchestration/story-close/auto-refresh-runner.js',
      ),
      'Story #2199 (auto-refresh migration) allowlist entry must be present until that Story merges',
    );
    assert.ok(
      !MIGRATION_ALLOWLIST.has('.agents/scripts/epic-deliver-finalize.js'),
      'Story #2204 has migrated finalize; the allowlist entry MUST be removed',
    );
    assert.ok(
      !MIGRATION_ALLOWLIST.has('.agents/scripts/update-crap-baseline.js'),
      'Story #3658 has migrated update-crap-baseline.js; the allowlist entry MUST be removed',
    );
    assert.ok(
      !MIGRATION_ALLOWLIST.has('.agents/scripts/update-coverage-baseline.js'),
      'Story #3658 has migrated update-coverage-baseline.js; the allowlist entry MUST be removed',
    );
  });
});
