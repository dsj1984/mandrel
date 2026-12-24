import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadFile } from '../../.agents/scripts/lib/baselines/reader.js';
import { refreshBaseline } from '../../.agents/scripts/lib/baselines/refresh-service.js';
import {
  write as writeEnvelope,
  writeFile as writeEnvelopeFile,
} from '../../.agents/scripts/lib/baselines/writer.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  AHEAD_STAMP,
  RUNNING_STAMP,
  writeAheadCrapBaseline,
} from '../fixtures/baselines/crap-ahead.js';

const TEN_ROW_PRIOR_ROWS = [
  { path: 'src/a.js', lines: 50, branches: 100, functions: 100 },
  { path: 'src/b.js', lines: 55, branches: 100, functions: 100 },
  { path: 'src/c.js', lines: 60, branches: 100, functions: 100 },
  { path: 'src/d.js', lines: 65, branches: 100, functions: 100 },
  { path: 'src/e.js', lines: 70, branches: 100, functions: 100 },
  { path: 'src/f.js', lines: 75, branches: 100, functions: 100 },
  { path: 'src/g.js', lines: 80, branches: 100, functions: 100 },
  { path: 'src/h.js', lines: 85, branches: 100, functions: 100 },
  { path: 'src/i.js', lines: 90, branches: 100, functions: 100 },
  { path: 'src/j.js', lines: 95, branches: 100, functions: 100 },
];

function makeScorer(rows) {
  return (_files, _opts) => rows;
}

function seedPriorBaseline(writePath, rows, kind = 'coverage') {
  mkdirSync(path.dirname(writePath), { recursive: true });
  // Round-trip through the writer so the seeded rows carry the canonical
  // projection and sort the service will produce on the next refresh.
  // Hand-rolled rows would diverge and defeat the structural-equality
  // short-circuit assertions below.
  const envelope = writeEnvelope({ kind, rows });
  writeEnvelopeFile(writePath, envelope);
  return envelope;
}

describe('refreshBaseline — out-of-scope row preservation (Task #2209, AC-4)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-rows-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('AC: 10 rows, scope of 3, the 7 out-of-scope rows are byte-identical pre/post', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorEnvelope = seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
    const priorByPath = new Map(priorEnvelope.rows.map((r) => [r.path, r]));

    const inScope = ['src/a.js', 'src/b.js', 'src/c.js'];
    const freshRows = [
      { path: 'src/a.js', lines: 99, branches: 100, functions: 100 },
      { path: 'src/b.js', lines: 11, branches: 100, functions: 100 },
      { path: 'src/c.js', lines: 22, branches: 100, functions: 100 },
    ];

    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: inScope,
      scorer: makeScorer(freshRows),
    });

    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    const byPath = new Map(parsed.rows.map((r) => [r.path, r]));

    for (const p of [
      'src/d.js',
      'src/e.js',
      'src/f.js',
      'src/g.js',
      'src/h.js',
      'src/i.js',
      'src/j.js',
    ]) {
      assert.deepEqual(
        byPath.get(p),
        priorByPath.get(p),
        `out-of-scope row ${p} must be byte-identical to prior`,
      );
    }
    assert.equal(byPath.get('src/a.js').lines, 99);
    assert.equal(byPath.get('src/b.js').lines, 11);
    assert.equal(byPath.get('src/c.js').lines, 22);
  });

  it('AC: out-of-scope rows whose paths are absent from the scorer are still preserved', async () => {
    // The scorer only knows about in-scope files — it has no responsibility
    // to enumerate out-of-scope rows. The service must surface them from
    // the prior on its own.
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: ['src/a.js'],
      scorer: makeScorer([
        { path: 'src/a.js', lines: 100, branches: 100, functions: 100 },
      ]),
    });
    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    assert.equal(parsed.rows.length, 10);
    const paths = parsed.rows.map((r) => r.path);
    assert.deepEqual(paths, [
      'src/a.js',
      'src/b.js',
      'src/c.js',
      'src/d.js',
      'src/e.js',
      'src/f.js',
      'src/g.js',
      'src/h.js',
      'src/i.js',
      'src/j.js',
    ]);
  });

  it('AC: when no in-scope row changed value, the file is preserved byte-for-byte', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorBytes = (() => {
      seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
      return readFileSync(writePath);
    })();

    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: ['src/a.js'],
      scorer: makeScorer([
        { path: 'src/a.js', lines: 50, branches: 100, functions: 100 },
      ]), // same as prior
    });

    const afterBytes = readFileSync(writePath);
    assert.equal(
      afterBytes.equals(priorBytes),
      true,
      'no-op refresh must preserve the prior envelope bytes',
    );
    assert.equal(result.wrote, false);
    assert.deepEqual(result.envelope, JSON.parse(priorBytes.toString('utf8')));
  });

  it('explicit empty scope: no rows are re-scored; the entire prior is preserved verbatim', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorBytes = (() => {
      seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
      return readFileSync(writePath);
    })();
    const result = await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: [],
      scorer: makeScorer([]),
    });
    assert.equal(result.wrote, false);
    assert.equal(readFileSync(writePath).equals(priorBytes), true);
  });

  it('full-scope: out-of-scope preservation is INTENTIONALLY bypassed (only --full-scope=true)', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
    await refreshBaseline({
      kind: 'coverage',
      writePath,
      fullScope: true,
      scorer: makeScorer([
        {
          path: 'src/only-this-one.js',
          lines: 42,
          branches: 100,
          functions: 100,
        },
      ]),
    });
    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].path, 'src/only-this-one.js');
    assert.equal(parsed.rows[0].lines, 42);
  });

  it('diff-scope path: out-of-scope rows survive the same as explicit scope', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorEnvelope = seedPriorBaseline(writePath, TEN_ROW_PRIOR_ROWS);
    const priorByPath = new Map(priorEnvelope.rows.map((r) => [r.path, r]));

    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: null,
      fullScope: false,
      baseRef: 'origin/main',
      headRef: 'HEAD',
      gitDiff: async () => ['src/a.js'],
      scorer: makeScorer([
        { path: 'src/a.js', lines: 99, branches: 100, functions: 100 },
      ]),
    });

    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    const byPath = new Map(parsed.rows.map((r) => [r.path, r]));
    for (const p of [
      'src/b.js',
      'src/c.js',
      'src/d.js',
      'src/e.js',
      'src/f.js',
      'src/g.js',
      'src/h.js',
      'src/i.js',
      'src/j.js',
    ]) {
      assert.deepEqual(byPath.get(p), priorByPath.get(p));
    }
    assert.equal(byPath.get('src/a.js').lines, 99);
  });
});

describe('refreshBaseline — scoped refresh includes new files (Story #3695)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-new-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('AC-1 (explicit scope, coverage): a new file in scope lands in the baseline; out-of-scope rows untouched', async () => {
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorEnvelope = seedPriorBaseline(writePath, [
      { path: 'src/existing.js', lines: 50, branches: 100, functions: 100 },
      { path: 'src/untouched.js', lines: 72, branches: 100, functions: 100 },
    ]);
    const priorByPath = new Map(priorEnvelope.rows.map((r) => [r.path, r]));

    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: ['src/existing.js', 'src/brandNew.js'],
      scorer: makeScorer([
        { path: 'src/existing.js', lines: 61, branches: 100, functions: 100 },
        { path: 'src/brandNew.js', lines: 83, branches: 100, functions: 100 },
      ]),
    });

    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    const byPath = new Map(parsed.rows.map((r) => [r.path, r]));

    assert.ok(
      byPath.has('src/brandNew.js'),
      "new in-scope file 'src/brandNew.js' must get a baseline row",
    );
    assert.equal(byPath.get('src/brandNew.js').lines, 83);
    assert.equal(byPath.get('src/existing.js').lines, 61);
    assert.deepEqual(
      byPath.get('src/untouched.js'),
      priorByPath.get('src/untouched.js'),
    );
  });

  it('AC-2 (explicit scope, crap): a new covered file in scope lands in the CRAP baseline', async () => {
    const writePath = path.join(workDir, 'baselines', 'crap.json');
    const priorEnvelope = (() => {
      mkdirSync(path.dirname(writePath), { recursive: true });
      const env = writeEnvelope({
        kind: 'crap',
        rows: [
          { path: 'src/existing.js', method: 'f', crap: 5 },
          { path: 'src/untouched.js', method: 'g', crap: 7 },
        ],
      });
      writeEnvelopeFile(writePath, env);
      return env;
    })();
    const priorByKey = new Map(
      priorEnvelope.rows.map((r) => [`${r.path}::${r.method}`, r]),
    );

    await refreshBaseline({
      kind: 'crap',
      writePath,
      scopeFiles: ['src/existing.js', 'src/brandNew.js'],
      scorer: makeScorer([
        { path: 'src/existing.js', method: 'f', startLine: 1, crap: 6 },
        { path: 'src/brandNew.js', method: 'h', startLine: 3, crap: 8 },
      ]),
    });

    const parsed = loadFile(writePath, { kind: 'crap' });
    const paths = parsed.rows.map((r) => r.path);
    assert.ok(
      paths.includes('src/brandNew.js'),
      "new in-scope file 'src/brandNew.js' must get a CRAP row",
    );
    const newRow = parsed.rows.find((r) => r.path === 'src/brandNew.js');
    assert.equal(newRow.crap, 8);
    assert.equal(newRow.method, 'h');
    const untouched = parsed.rows.find((r) => r.path === 'src/untouched.js');
    assert.deepEqual(untouched, priorByKey.get('src/untouched.js::g'));
  });

  it('AC-1+AC-4 (diff-scope, worktree-rooted): new file lands and out-of-scope rows are preserved', async () => {
    // The exact #3685 reproduction shape: the diff and the scorer both emit
    // `.worktrees/<workspace>/...` paths (a refresh run from inside a
    // worktree). Before the fix, the new file's row was dropped because its
    // canonicalised row path (`src/brandNew.js`) never matched its
    // worktree-prefixed scope entry, AND the existing file kept its STALE
    // prior score because the in-scope regen row was discarded.
    const writePath = path.join(workDir, 'baselines', 'coverage.json');
    const priorEnvelope = seedPriorBaseline(writePath, [
      { path: 'src/existing.js', lines: 50, branches: 100, functions: 100 },
      { path: 'src/untouched.js', lines: 88, branches: 100, functions: 100 },
    ]);
    const priorByPath = new Map(priorEnvelope.rows.map((r) => [r.path, r]));

    await refreshBaseline({
      kind: 'coverage',
      writePath,
      scopeFiles: null,
      fullScope: false,
      baseRef: 'origin/main',
      headRef: 'HEAD',
      gitDiff: async () => [
        '.worktrees/story-3695/src/existing.js',
        '.worktrees/story-3695/src/brandNew.js',
      ],
      scorer: makeScorer([
        {
          path: '.worktrees/story-3695/src/existing.js',
          lines: 60,
          branches: 100,
          functions: 100,
        },
        {
          path: '.worktrees/story-3695/src/brandNew.js',
          lines: 80,
          branches: 100,
          functions: 100,
        },
      ]),
    });

    const parsed = JSON.parse(readFileSync(writePath, 'utf8'));
    const byPath = new Map(parsed.rows.map((r) => [r.path, r]));

    assert.ok(
      byPath.has('src/brandNew.js'),
      'worktree-rooted new file must land under its repo-relative key',
    );
    assert.equal(byPath.get('src/brandNew.js').lines, 80);
    assert.equal(byPath.get('src/existing.js').lines, 60);
    assert.deepEqual(
      byPath.get('src/untouched.js'),
      priorByPath.get('src/untouched.js'),
    );
    assert.ok(
      !parsed.rows.some((r) => r.path.startsWith('.worktrees/')),
      'no row may carry a .worktrees/ prefix',
    );
  });
});

// The suite above pins what must NOT be rewritten. This pins what MUST be: a
// file the delivery actually edited. Preservation is scoped to files outside
// the refresh, and nothing else was asserting that — so a regression that
// widened preservation over in-scope files would leave every edited file's
// coordinates frozen at their prior values, and the comparator would keep
// pairing live methods against rows describing where they used to be.

describe('refreshBaseline — an in-scope file is re-scored, not preserved (#4969)', () => {
  let workDir;

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-rescore-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('replaces an in-scope file rows wholesale — identities and scores', async () => {
    const writePath = path.join(workDir, 'baselines', 'crap.json');
    const priorEnvelope = seedPriorBaseline(
      writePath,
      [
        // `edited.js` gained a function above these two and `host` got
        // worse; a stale method left with the edit.
        { path: 'src/edited.js', method: '<anon host/(x)#0>', crap: 4 },
        { path: 'src/edited.js', method: 'host', crap: 3 },
        { path: 'src/edited.js', method: 'gone', crap: 9 },
        { path: 'src/untouched.js', method: 'stable', crap: 1 },
      ],
      'crap',
    );
    const priorByKey = new Map(
      priorEnvelope.rows.map((r) => [`${r.path}::${r.method}`, r]),
    );

    await refreshBaseline({
      kind: 'crap',
      writePath,
      scopeFiles: ['src/edited.js'],
      scorer: makeScorer([
        {
          path: 'src/edited.js',
          method: '<anon host/(x)#0>',
          anonymous: true,
          startLine: 24,
          crap: 4,
        },
        { path: 'src/edited.js', method: 'host', startLine: 22, crap: 5 },
        {
          path: 'src/edited.js',
          method: '<anon inserted/(y)#0>',
          anonymous: true,
          startLine: 12,
          crap: 2,
        },
      ]),
    });

    const parsed = loadFile(writePath, { kind: 'crap' });
    const byKey = new Map(
      parsed.rows.map((r) => [`${r.path}::${r.method}`, r]),
    );

    assert.equal(byKey.get('src/edited.js::<anon host/(x)#0>').crap, 4);
    assert.equal(byKey.get('src/edited.js::host').crap, 5);
    assert.ok(!byKey.has('src/edited.js::gone'));
    assert.ok(
      byKey.has('src/edited.js::<anon inserted/(y)#0>'),
      'a method the re-scan discovered must land in the baseline',
    );

    assert.deepEqual(
      byKey.get('src/untouched.js::stable'),
      priorByKey.get('src/untouched.js::stable'),
    );
  });
});

describe('refreshBaseline — a CRAP baseline stamped ahead (#5991 AC-3)', () => {
  let workDir;
  let writePath;
  let bytes;
  const scorer = () => [
    { path: 'src/a.js', method: 'run', startLine: 1, crap: 2 },
  ];

  beforeEach(() => {
    workDir = makeTempDir('mandrel-refresh-ahead-');
    writePath = path.join(workDir, 'crap.json');
    bytes = writeAheadCrapBaseline(writePath);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('a diff-scoped refresh writes nothing and reports ahead', async () => {
    let scored = false;
    const result = await refreshBaseline({
      kind: 'crap',
      writePath,
      cwd: workDir,
      gitDiff: async () => ['src/a.js'],
      scorer: () => {
        scored = true;
        return scorer();
      },
    });
    assert.equal(result.wrote, false);
    assert.equal(scored, false);
    assert.equal(result.ahead.baseline, AHEAD_STAMP);
    assert.equal(result.ahead.running, RUNNING_STAMP);
    assert.equal(readFileSync(writePath, 'utf8'), bytes);
  });

  it('a full-scope update still overwrites it at the running stamp', async () => {
    const result = await refreshBaseline({
      kind: 'crap',
      writePath,
      cwd: workDir,
      fullScope: true,
      scorer,
    });
    assert.equal(result.wrote, true);
    const written = JSON.parse(readFileSync(writePath, 'utf8'));
    assert.equal(written.scoringSemantics, RUNNING_STAMP);
    assert.deepEqual(written.files, { 'src/a.js': { run: 2 } });
  });
});
