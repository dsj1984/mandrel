import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

/**
 * Pinned transpiler stamp — the environment half of the crap envelope,
 * fixed so the envelope does not vary with the installed compiler.
 *
 * `kinds/crap.js#envelopeExtras` stamps every crap envelope with
 * `resolveTsTranspilerVersion()`, which `require()`s the whole TypeScript
 * compiler to read `ts.version` — 108 MB of resident memory, in a unit test
 * that writes a two-row envelope and asserts its `$schema` and one row path.
 * Pinning it keeps this file's assertions identical and its footprint honest;
 * the real stamp (and its drift axis) is covered where it belongs, in
 * `tests/baselines/writer.test.js`, `crap-compat-axes.test.js`,
 * `reader.test.js` and `baselines-byte-identical-js-only.test.js`.
 */
const PINNED_TS_VERSION = '5.9.3';

const TRANSPILE_URL = new URL(
  '../../.agents/scripts/lib/transpile.js',
  import.meta.url,
).href;

// Only the version stamp is replaced: `transpileIfNeeded` /
// `prepareSourceForScoring` are re-exported from the real module, so the
// coverage scoring the default-scorer test drives is untouched. The
// mock is installed before `refresh-service.js` is imported — a static
// import would be hoisted above it and would resolve the real module.
const realTranspile = await import(TRANSPILE_URL);
mock.module(TRANSPILE_URL, {
  namedExports: {
    ...realTranspile,
    resolveTsTranspilerVersion: () => PINNED_TS_VERSION,
  },
});

const refreshServiceModule = await import(
  '../../.agents/scripts/lib/baselines/refresh-service.js'
);
const { refreshBaseline } = refreshServiceModule;

/** An Istanbul entry for one covered single-statement function. */
function coverageEntry(file) {
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 20 } };
  return {
    path: file,
    fnMap: { 0: { name: 'fn', decl: loc, loc, line: 1 } },
    f: { 0: 1 },
    statementMap: { 0: loc },
    s: { 0: 1 },
    branchMap: {},
    b: {},
  };
}

function makeStaticScorer(staticRows) {
  return (_files, _opts) => staticRows;
}

describe('refreshBaseline — module shape (Task #2203 AC: named ESM export)', () => {
  it('exports refreshBaseline as a named ESM export', () => {
    assert.equal(typeof refreshServiceModule.refreshBaseline, 'function');
    assert.equal(refreshBaseline, refreshServiceModule.refreshBaseline);
  });

  it('does not expose a default export', () => {
    assert.equal(refreshServiceModule.default, undefined);
  });
});

describe('refreshBaseline — option-bag validation', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-api-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('AC: throws when kind is unknown', async () => {
    await assert.rejects(
      () =>
        refreshBaseline({
          kind: 'bogus',
          writePath: path.join(workDir, 'baselines', 'bogus.json'),
          fullScope: true,
          scorer: makeStaticScorer([]),
        }),
      /unknown kind "bogus"/,
    );
  });

  it('throws when writePath is missing', async () => {
    await assert.rejects(
      () =>
        refreshBaseline({
          kind: 'coverage',
          fullScope: true,
          scorer: makeStaticScorer([]),
        }),
      /writePath is required/,
    );
  });

  it('throws when scopeFiles is neither null nor an array', async () => {
    await assert.rejects(
      () =>
        refreshBaseline({
          kind: 'coverage',
          writePath: path.join(workDir, 'm.json'),
          scopeFiles: 'src/a.js',
          scorer: makeStaticScorer([]),
        }),
      /scopeFiles must be null or an array/,
    );
  });

  it('throws when fullScope=true is combined with an explicit scopeFiles array', async () => {
    await assert.rejects(
      () =>
        refreshBaseline({
          kind: 'coverage',
          writePath: path.join(workDir, 'm.json'),
          fullScope: true,
          scopeFiles: ['src/a.js'],
          scorer: makeStaticScorer([]),
        }),
      /fullScope=true is incompatible/,
    );
  });

  it('uses the registered default scorer when no scorer is injected (Story #3658)', async () => {
    const files = ['a.js', 'b.js'].map((f) => path.join(workDir, 'src', f));
    mkdirSync(path.join(workDir, 'coverage'));
    writeFileSync(
      path.join(workDir, 'coverage', 'coverage-final.json'),
      JSON.stringify(
        Object.fromEntries(files.map((f) => [f, coverageEntry(f)])),
      ),
    );
    const writePath = path.join(workDir, 'c.json');
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      fullScope: true,
      cwd: workDir,
    });
    assert.equal(result.kind, 'coverage');
    assert.equal(result.scope.mode, 'full');
    assert.equal(result.wrote, true);

    // The registered default really scored the artifact at the call's cwd,
    // not one from whatever tree the test happened to run in.
    const rows = result.envelope?.rows ?? [];
    assert.deepEqual(
      rows.map((r) => r.path),
      ['src/a.js', 'src/b.js'],
    );
    for (const row of rows) {
      assert.equal(row.lines, 100, `row ${row.path} must carry its score`);
    }
    assert.deepEqual(
      JSON.parse(readFileSync(writePath, 'utf8')).rows.map((r) => r.path),
      ['src/a.js', 'src/b.js'],
    );
  });
});

describe('refreshBaseline — per-kind dispatch (Task #2203)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-disp-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('dispatches to the crap kind and writes an envelope-shape baseline', async () => {
    const writePath = path.join(workDir, 'baselines', 'crap.json');
    const result = await refreshBaseline({
      kind: 'crap',
      writePath,
      fullScope: true,
      scorer: makeStaticScorer([
        { path: 'src/a.js', method: 'fn', startLine: 1, crap: 5 },
      ]),
    });
    assert.equal(result.kind, 'crap');
    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    assert.equal(parsed.$schema, '.agents/schemas/baselines/crap.schema.json');
    assert.deepEqual(parsed.files, { 'src/a.js': { fn: 5 } });
  });

  it('dispatches to the coverage kind and writes an envelope-shape baseline', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      fullScope: true,
      scorer: makeStaticScorer([
        { path: 'src/b.js', lines: 80, branches: 80, functions: 100 },
        { path: 'src/a.js', lines: 90, branches: 80, functions: 100 },
      ]),
    });
    assert.equal(result.kind, 'coverage');
    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    assert.equal(
      parsed.$schema,
      '.agents/schemas/baselines/coverage.schema.json',
    );
    assert.equal(result.scope.mode, 'full');
    assert.equal(result.wrote, true);
    assert.deepEqual(
      parsed.rows.map((r) => r.path),
      ['src/a.js', 'src/b.js'],
    );
  });
});

describe('refreshBaseline — path canonicalization (AC-7)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-canon-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('AC: every output row path is canonicalized', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    // Scorer emits a mix of Windows-style backslashes, leading `./`, and a
    // worktree-prefixed absolute-ish path. After the service runs every
    // row's `path` must be canonical (POSIX, repo-relative).
    await refreshBaseline({
      kind: 'coverage',
      writePath,
      fullScope: true,
      scorer: makeStaticScorer([
        { path: 'src\\windows.js', lines: 70, branches: 100, functions: 100 },
        { path: './src/dotrel.js', lines: 75, branches: 100, functions: 100 },
        { path: '/abs/src/abs.js', lines: 80, branches: 100, functions: 100 },
      ]),
    });
    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    const paths = parsed.rows.map((r) => r.path);
    assert.deepEqual(paths.sort(), [
      'abs/src/abs.js',
      'src/dotrel.js',
      'src/windows.js',
    ]);
    for (const p of paths) {
      assert.equal(
        p.includes('\\'),
        false,
        `path "${p}" must not contain backslashes`,
      );
      assert.equal(
        p.startsWith('./'),
        false,
        `path "${p}" must not start with ./`,
      );
    }
  });
});
