import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  deriveScopeFromDiff,
  fileFilterFor,
  refreshBaseline,
} from '../../.agents/scripts/lib/baselines/refresh-service.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function makeRecordingGitDiff(filesByRange) {
  const calls = [];
  const fn = async ({ baseRef, headRef, cwd }) => {
    calls.push({ baseRef, headRef, cwd });
    return filesByRange;
  };
  fn.calls = calls;
  return fn;
}

function makeRecordingScorer(staticRows) {
  const seen = [];
  const scorer = (files, opts) => {
    seen.push({ files: [...files], opts });
    return staticRows;
  };
  scorer.calls = seen;
  return scorer;
}

describe('refreshBaseline — diff-scope default (Task #2207)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-diff-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('AC: scopeFiles=null + fullScope=false triggers git diff invocation', async () => {
    const gitDiff = makeRecordingGitDiff([
      'src/alpha.js',
      'docs/README.md', // filtered out by coverage predicate
      'src/beta.ts',
    ]);
    const scorer = makeRecordingScorer([
      { path: 'src/alpha.js', lines: 80, branches: 100, functions: 100 },
      { path: 'src/beta.ts', lines: 85, branches: 100, functions: 100 },
    ]);
    const writePath = path.join(workDir, 'coverage.json');
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      baseRef: 'origin/main',
      headRef: 'HEAD',
      scopeFiles: null,
      fullScope: false,
      gitDiff,
      scorer,
    });
    assert.equal(
      gitDiff.calls.length,
      1,
      'git diff must be invoked exactly once',
    );
    assert.deepEqual(gitDiff.calls[0], {
      baseRef: 'origin/main',
      headRef: 'HEAD',
      cwd: process.cwd(),
    });
    assert.equal(result.scope.mode, 'diff');
    assert.equal(result.scope.ref, 'origin/main..HEAD');
    assert.deepEqual(result.scope.files, ['src/alpha.js', 'src/beta.ts']);
  });

  it('AC: fullScope=true bypasses diff and regenerates every row', async () => {
    const gitDiff = makeRecordingGitDiff(['should/not/be/seen.js']);
    const scorer = makeRecordingScorer([
      { path: 'src/everything.js', lines: 95, branches: 100, functions: 100 },
    ]);
    const writePath = path.join(workDir, 'coverage.json');
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      fullScope: true,
      gitDiff,
      scorer,
    });
    assert.equal(
      gitDiff.calls.length,
      0,
      'git diff MUST NOT be invoked when fullScope=true',
    );
    assert.equal(result.scope.mode, 'full');
    assert.deepEqual(result.scope.files, []);
    // The scorer should still receive an empty file list (full-scope owns
    // its own directory walk).
    assert.equal(scorer.calls.length, 1);
    assert.deepEqual(scorer.calls[0].files, []);
    assert.equal(scorer.calls[0].opts.fullScope, true);
  });

  it('AC: explicit scopeFiles array is used verbatim', async () => {
    const gitDiff = makeRecordingGitDiff(['unused.js']);
    const scorer = makeRecordingScorer([
      { path: 'lib/x.js', lines: 70, branches: 100, functions: 100 },
      { path: 'lib/y.js', lines: 75, branches: 100, functions: 100 },
    ]);
    const writePath = path.join(workDir, 'coverage.json');
    const explicit = ['lib/x.js', 'lib/y.js'];
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: explicit,
      gitDiff,
      scorer,
    });
    assert.equal(
      gitDiff.calls.length,
      0,
      'git diff MUST NOT be invoked with explicit scopeFiles',
    );
    assert.equal(result.scope.mode, 'explicit');
    assert.deepEqual(result.scope.files, ['lib/x.js', 'lib/y.js']);
    assert.deepEqual(scorer.calls[0].files, ['lib/x.js', 'lib/y.js']);
  });

  it('diff-scope uses execFile-style argument shape (no shell concatenation)', async () => {
    const writePath = path.join(workDir, 'coverage.json');
    const gitDiff = async (args) => {
      assert.equal(typeof args, 'object');
      assert.equal(typeof args.baseRef, 'string');
      assert.equal(typeof args.headRef, 'string');
      assert.equal(args.baseRef.includes(';'), false);
      assert.equal(args.headRef.includes(';'), false);
      return [];
    };
    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: null,
      fullScope: false,
      baseRef: 'origin/main',
      headRef: 'HEAD',
      gitDiff,
      scorer: makeRecordingScorer([]),
    });
  });

  it('keeps Story-owned new files in refreshed coverage and CRAP baselines', async () => {
    const newFile = '.agents/scripts/lib/new-story-owned-file.js';
    const cases = [
      {
        kind: 'coverage',
        rows: [{ path: newFile, lines: 88, branches: 100, functions: 100 }],
      },
      {
        kind: 'crap',
        rows: [
          { path: newFile, method: 'newStoryOwnedFile', startLine: 1, crap: 2 },
        ],
      },
    ];

    for (const { kind, rows } of cases) {
      const result = await refreshBaseline({
        kind,
        writePath: path.join(workDir, `${kind}.json`),
        scopeFiles: null,
        fullScope: false,
        gitDiff: makeRecordingGitDiff([newFile]),
        scorer: makeRecordingScorer(rows),
        requireRowsForScopeFiles: true,
        requiredScopeFilePredicate: (file) =>
          file.startsWith('.agents/scripts/'),
      });

      assert.equal(result.scope.mode, 'diff');
      assert.equal(
        result.envelope.rows.some((row) => row.path === newFile),
        true,
      );
    }
  });

  it('fails loudly when a required Story-owned scoped file produces no baseline row', async () => {
    const newFile = '.agents/scripts/lib/unscored-story-owned-file.js';

    await assert.rejects(
      () =>
        refreshBaseline({
          kind: 'coverage',
          writePath: path.join(workDir, 'coverage-missing.json'),
          scopeFiles: null,
          fullScope: false,
          gitDiff: makeRecordingGitDiff([newFile]),
          scorer: makeRecordingScorer([]),
          requireRowsForScopeFiles: true,
          requiredScopeFilePredicate: (file) =>
            file.startsWith('.agents/scripts/'),
        }),
      /produced no baseline rows: \.agents\/scripts\/lib\/unscored-story-owned-file\.js/,
    );
  });
});

describe('deriveScopeFromDiff — direct invocation', () => {
  it('canonicalises raw paths before applying the predicate', async () => {
    const files = await deriveScopeFromDiff({
      baseRef: 'origin/main',
      headRef: 'HEAD',
      predicate: fileFilterFor('coverage'),
      gitDiff: async () => [
        'src\\windows.js',
        './src/dotrel.ts',
        'docs/README.md',
        '',
      ],
    });
    assert.deepEqual(files, ['src/windows.js', 'src/dotrel.ts']);
  });

  it('throws when predicate is not a function', async () => {
    await assert.rejects(
      () =>
        deriveScopeFromDiff({
          baseRef: 'a',
          headRef: 'b',
          predicate: 'not-a-fn',
          gitDiff: async () => [],
        }),
      /predicate must be a function/,
    );
  });
});

describe('fileFilterFor — per-kind predicate registry', () => {
  it('accepts every scorable extension for the JS-family kinds', () => {
    for (const kind of ['coverage', 'crap']) {
      const pred = fileFilterFor(kind);
      assert.equal(pred('src/a.jsx'), true);
      assert.equal(pred('src/a.cjs'), true);
      assert.equal(pred('src/a.cts'), true);
      assert.equal(pred('src/a.js'), true);
      assert.equal(pred('src/a.ts'), true);
      assert.equal(pred('src/a.mjs'), true);
      assert.equal(pred('src/a.tsx'), true);
      assert.equal(pred('docs/README.md'), false);
      assert.equal(pred('package.json'), false);
    }
  });

  it('throws on unknown kind', () => {
    // Duplication is scanned on both sides, never refreshed.
    for (const kind of ['bogus', 'duplication']) {
      assert.throws(() => fileFilterFor(kind), /no predicate registered/);
    }
  });
});
