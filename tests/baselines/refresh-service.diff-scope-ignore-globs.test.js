/**
 * refresh-service.diff-scope-ignore-globs.test.js — regression contract for
 * the diff-scoped CRAP refresh honouring `ignoreGlobs`.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getKindModule } from '../../.agents/scripts/lib/baselines/kernel.js';
import { refreshBaseline } from '../../.agents/scripts/lib/baselines/refresh-service.js';

// Persisted paths are canonicalized against the repository root, so the fixture
// project lives under the worktree's gitignored `temp/` dir.
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const TEMP_ROOT = path.join(REPO_ROOT, 'temp');

// A small, clean function.
const KEPT_SOURCE = 'export function add(a, b) {\n  return a + b;\n}\n';

// A tangled function, whose score is far above KEPT_SOURCE's. If this
// (ignored) file leaks into the rows it becomes the rollup max.
const IGNORED_SOURCE = `export function tangled(x) {
  let total = 0;
  for (let i = 0; i < x; i += 1) {
    if (i % 2 === 0) { total += i; } else if (i % 3 === 0) { total -= i; }
    else if (i % 5 === 0) { total *= 2; } else { total += 1; }
    while (total > 100) { total -= 7; if (total < 0) { break; } }
    switch (i % 4) {
      case 0: total += 1; break;
      case 1: total += 2; break;
      case 2: total += 3; break;
      default: total += 4;
    }
  }
  return total > 50 ? total : (total < 0 ? -total : 0);
}
`;

/** An Istanbul record for a file whose one function never ran. */
function uncoveredFunction(file, name, lastLine) {
  const loc = {
    start: { line: 1, column: 0 },
    end: { line: lastLine, column: 1 },
  };
  const body = { start: { line: 2, column: 2 }, end: { line: 2, column: 10 } };
  return {
    [file]: {
      path: file,
      fnMap: { 0: { name, decl: loc, loc, line: 1 } },
      f: { 0: 0 },
      statementMap: { 0: body },
      s: { 0: 0 },
      branchMap: {},
      b: {},
    },
  };
}

describe('refreshBaseline — diff-scope CRAP honours ignoreGlobs', () => {
  let projectDir;
  let writePath;

  const KEPT_REL = 'src/kept.js';
  const IGNORED_REL = 'src/config-settings-schema.js';

  beforeEach(() => {
    mkdirSync(TEMP_ROOT, { recursive: true });
    projectDir = mkdtempSync(path.join(TEMP_ROOT, 'mandrel-ignoreglobs-crap-'));
    mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    mkdirSync(path.join(projectDir, 'baselines'), { recursive: true });

    mkdirSync(path.join(projectDir, 'coverage'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'coverage', 'coverage-final.json'),
      JSON.stringify({
        ...uncoveredFunction(path.join(projectDir, KEPT_REL), 'add', 3),
        ...uncoveredFunction(path.join(projectDir, IGNORED_REL), 'tangled', 15),
      }),
    );

    writeFileSync(path.join(projectDir, KEPT_REL), KEPT_SOURCE);
    writeFileSync(path.join(projectDir, IGNORED_REL), IGNORED_SOURCE);

    writeFileSync(
      path.join(projectDir, '.agentrc.json'),
      JSON.stringify({
        project: {
          paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        },
        github: { owner: 'o', repo: 'r', operatorHandle: '@x' },
        delivery: {
          quality: {
            gates: {
              crap: {
                targetDirs: ['src'],
                ignoreGlobs: ['src/config-settings-schema*.js'],
              },
            },
          },
        },
      }),
    );

    writePath = path.join(projectDir, 'baselines', 'crap.json');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('excludes an ignoreGlobs-listed changed file from rows AND the derived rollup max', async () => {
    // Arrange — a genuinely diff-scoped refresh: scopeFiles=null + an injected
    // gitDiff that reports BOTH changed files. The kind predicate admits both
    // (.js), so the only thing that can keep the ignored file out is the
    // ignoreGlobs application under test.
    const gitDiff = async () => [KEPT_REL, IGNORED_REL];

    // Act — drive the REAL default CRAP scorer (no opts.scorer).
    const result = await refreshBaseline({
      kind: 'crap',
      scopeFiles: null,
      fullScope: false,
      writePath,
      cwd: projectDir,
      gitDiff,
    });

    // Sanity: the scope was resolved as a diff (not explicit/full), so the
    // diff-scope branch under test is the one exercised.
    assert.equal(result.scope.mode, 'diff');

    const basenames = result.envelope.rows.map((r) =>
      path.posix.basename(r.path),
    );

    assert.ok(
      basenames.includes('kept.js'),
      'fixture sanity: the non-ignored kept file must be scored',
    );

    assert.equal(
      basenames.includes('config-settings-schema.js'),
      false,
      `${IGNORED_REL} leaked into envelope.rows — diff-scope ignoreGlobs not applied`,
    );

    // The envelope carries no rollup, so derive it the way the floors phase
    // does.
    const { max } = getKindModule('crap').rollup(result.envelope.rows, [])['*'];
    assert.ok(
      max < 10,
      `rollup["*"].max is ${max}; the ignored high-CRAP file poisoned the rollup max`,
    );
  });
});
