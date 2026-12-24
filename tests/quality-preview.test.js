import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeCrapFiles } from '../.agents/scripts/lib/baselines/kinds/_crap-codec.js';
import { envelopeExtras } from '../.agents/scripts/lib/baselines/kinds/crap.js';
import { runCrapPreview } from '../.agents/scripts/lib/baselines/preview-gates.js';
import {
  computeContentDigest,
  computeTreeDigest,
  writeCaptureStamp,
} from '../.agents/scripts/lib/coverage-capture.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  computeExitCode,
  foldEnvelope,
  parseChangedSinceArg,
  parseJsonFlag,
  parseStagedFlag,
  renderAdvisories,
  renderDiagnostics,
  renderTable,
  runCli,
} from '../.agents/scripts/quality-preview.js';
import {
  AHEAD_STAMP,
  writeAheadCrapBaseline,
} from './fixtures/baselines/crap-ahead.js';
import { seedGitIdentity } from './fixtures/git-fixture.js';

function makeCrapEnvelope({
  regressionViolations = [],
  newViolations = [],
} = {}) {
  return {
    kernelVersion: '1.0.0',
    escomplexVersion: 'x',
    summary: {
      total: regressionViolations.length + newViolations.length,
      regressions: regressionViolations.length,
      newViolations: newViolations.length,
      drifted: 0,
      removed: 0,
      skippedNoCoverage: 0,
      scope: 'diff',
      diffRef: 'HEAD',
    },
    violations: [...regressionViolations, ...newViolations],
  };
}

function makeStreamCapture() {
  return {
    lines: [],
    write(s) {
      this.lines.push(s);
    },
  };
}

function _makeTmpDir() {
  return makeTempDir('quality-preview-test-');
}

test('parseChangedSinceArg — returns ref when flag has value', () => {
  assert.equal(parseChangedSinceArg(['--changed-since', 'main']), 'main');
});

test('parseChangedSinceArg — returns "HEAD" when flag is bare', () => {
  assert.equal(parseChangedSinceArg(['--changed-since']), 'HEAD');
});

test('parseChangedSinceArg — returns null when absent', () => {
  assert.equal(parseChangedSinceArg(['--json']), null);
});

test('quality:preview npm script keeps quality-preview.js LAST (passthrough reachability)', () => {
  // Load-bearing ordering: for a compound
  // `A && B` npm script, `npm run <script> -- <args>` appends the passthrough
  // args to the LAST command ONLY.
  //
  // Any command appended AFTER quality-preview.js re-breaks this. Keep the
  // flag-consuming gate last.
  // fileURLToPath (not `new URL(...).pathname`) so the drive letter resolves
  // correctly on Windows — the raw pathname is `/D:/…`, and path.join would
  // yield a doubled-drive `D:\D:\…` that ENOENTs.
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const script = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).scripts[
    'quality:preview'
  ];
  const commands = script.split('&&').map((c) => c.trim());
  assert.ok(
    commands[commands.length - 1].includes('quality-preview.js'),
    `quality-preview.js must be the LAST command in the quality:preview script so ` +
      `npm's "--" passthrough reaches it; got: ${script}`,
  );
});

test('parseChangedSinceArg — last occurrence wins (npm-alias passthrough)', () => {
  // `npm run quality:preview -- --changed-since <base>` appends the
  // operator's flag AFTER any flag baked into the npm script.
  assert.equal(
    parseChangedSinceArg([
      '--changed-since',
      'HEAD',
      '--changed-since',
      'main',
    ]),
    'main',
  );
  assert.equal(
    parseChangedSinceArg([
      '--changed-since',
      'HEAD',
      '--json',
      '--changed-since',
      'cf90bea7',
    ]),
    'cf90bea7',
  );
  assert.equal(
    parseChangedSinceArg(['--changed-since', 'main', '--changed-since']),
    'HEAD',
  );
});

test('parseJsonFlag / parseStagedFlag — flag detection', () => {
  assert.equal(parseJsonFlag(['--json']), true);
  assert.equal(parseJsonFlag([]), false);
  assert.equal(parseStagedFlag(['--staged']), true);
  assert.equal(parseStagedFlag([]), false);
});

test('foldEnvelope — a clean envelope yields zero rows and clean totals', () => {
  const merged = foldEnvelope(makeCrapEnvelope());
  assert.deepEqual(merged.rows, []);
  assert.equal(merged.totals.crapViolations, 0);
});

test('foldEnvelope — a failure surfaces worstCrapDelta and new-method count', () => {
  const crap = makeCrapEnvelope({
    regressionViolations: [
      {
        file: 'lib/b.js',
        method: 'doX',
        startLine: 1,
        cyclomatic: 5,
        coverage: 0.5,
        crap: 30,
        baseline: 18,
        ceiling: 30,
        kind: 'regression',
        fixGuidance: {},
      },
    ],
    newViolations: [
      {
        file: 'lib/b.js',
        method: 'doY',
        startLine: 100,
        cyclomatic: 12,
        coverage: 0.1,
        crap: 50,
        baseline: null,
        ceiling: 30,
        kind: 'new',
        fixGuidance: {},
      },
    ],
  });
  const merged = foldEnvelope(crap);
  assert.equal(merged.rows.length, 1);
  const [row] = merged.rows;
  assert.equal(row.file, 'lib/b.js');
  // worstCrapDelta = max(crap-baseline=12, crap-ceiling=20) = 20
  assert.equal(row.worstCrapDelta, 20);
  // new-method with cyclomatic=12 (>8) → 1 over ceiling.
  assert.equal(row.newOverCeilingMethods, 1);
  assert.equal(merged.totals.crapViolations, 2);
});

test('foldEnvelope — rows are one per file, sorted by path', () => {
  const violation = (file, crap) => ({
    file,
    cyclomatic: 9,
    crap,
    baseline: null,
    ceiling: 30,
    kind: 'new',
  });
  const { rows } = foldEnvelope(
    makeCrapEnvelope({
      newViolations: [
        violation('lib/b.js', 35),
        violation('lib/a.js', 31),
        violation('lib/b.js', 33),
      ],
    }),
  );
  assert.deepEqual(rows, [
    { file: 'lib/a.js', worstCrapDelta: 1, newOverCeilingMethods: 1 },
    { file: 'lib/b.js', worstCrapDelta: 5, newOverCeilingMethods: 2 },
  ]);
});

test('foldEnvelope — a null envelope is treated as empty', () => {
  const merged = foldEnvelope(null);
  assert.deepEqual(merged.rows, []);
  assert.equal(merged.totals.crapViolations, 0);
});

test('computeExitCode — clean → 0', () => {
  const merged = { rows: [], totals: { crapViolations: 0 } };
  assert.equal(computeExitCode(merged, 0), 0);
});

test('computeExitCode — non-zero gate exit → 1 even with no rows', () => {
  const merged = { rows: [], totals: { crapViolations: 0 } };
  assert.equal(computeExitCode(merged, 1), 1);
});

test('computeExitCode — violation rows → 1', () => {
  const merged = {
    rows: [
      {
        file: 'a.js',
        worstCrapDelta: 1,
        newOverCeilingMethods: 0,
      },
    ],
    totals: { crapViolations: 1 },
  };
  assert.equal(computeExitCode(merged, 0), 1);
});

test('renderTable — header columns match the AC verbatim', () => {
  const merged = foldEnvelope(makeCrapEnvelope());
  const out = renderTable(merged);
  assert.match(
    out,
    /\| file \| worst CRAP delta \| new-method count over c=8 \|/,
  );
  assert.match(out, /no per-file regressions/);
});

test('foldEnvelope — the over-ceiling count uses the supplied cyclomaticFlag', () => {
  const crap = makeCrapEnvelope({
    newViolations: [
      {
        file: 'lib/b.js',
        cyclomatic: 6,
        crap: 35,
        baseline: null,
        ceiling: 30,
        kind: 'new',
      },
    ],
  });
  assert.equal(foldEnvelope(crap).rows[0].newOverCeilingMethods, 0);
  const tuned = foldEnvelope(crap, {
    cyclomaticFlag: 5,
  });
  assert.equal(tuned.rows[0].newOverCeilingMethods, 1);
  assert.equal(tuned.cyclomaticFlag, 5);
});

test('renderTable — the header names the flag the count was taken against', () => {
  const merged = foldEnvelope(makeCrapEnvelope(), {
    cyclomaticFlag: 5,
  });
  assert.match(renderTable(merged), /new-method count over c=5/);
});

test('renderTable — a merge result with no flag falls back to the default', () => {
  assert.match(
    renderTable({ rows: [], totals: { crapViolations: 0 } }),
    /new-method count over c=8/,
  );
});

test('foldEnvelope — a non-numeric flag falls back to the framework default', () => {
  const crap = makeCrapEnvelope({
    newViolations: [
      {
        file: 'lib/b.js',
        cyclomatic: 9,
        crap: 35,
        baseline: null,
        ceiling: 30,
        kind: 'new',
      },
    ],
  });
  const merged = foldEnvelope(crap, {
    cyclomaticFlag: 'not-a-number',
  });
  assert.equal(merged.cyclomaticFlag, 8);
  assert.equal(merged.rows[0].newOverCeilingMethods, 1);
});

test('foldEnvelope — an unusable CRAP delta never becomes a worst delta', () => {
  const crap = makeCrapEnvelope({
    regressionViolations: [
      {
        file: 'lib/b.js',
        cyclomatic: 3,
        crap: Number.NaN,
        baseline: 4,
        ceiling: 30,
        kind: 'regression',
      },
    ],
  });
  const merged = foldEnvelope(crap);
  assert.equal(merged.rows[0].worstCrapDelta, 0);
});

test('runCli — counts against the fixed cyclomatic flag, whatever the config says (Story #5382)', async () => {
  // `delivery.quality.codingGuardrails.cyclomaticFlag` was folded into the
  // `CODING_GUARDRAILS` constant; a leftover key tunes nothing.
  const root = makeTempDir('quality-preview-flag-');
  fs.writeFileSync(
    path.join(root, '.agentrc.json'),
    JSON.stringify({
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
      delivery: { quality: { codingGuardrails: { cyclomaticFlag: 4 } } },
    }),
  );
  const out = makeStreamCapture();
  const { merged } = await runCli({
    argv: [],
    cwd: root,
    stdout: out,
    stderr: makeStreamCapture(),
    runCrap: makeCrapStub(makeCrapEnvelope()),
  });
  assert.equal(merged.cyclomaticFlag, 8);
  assert.match(out.lines.join(''), /new-method count over c=8/);
  fs.rmSync(root, { recursive: true, force: true });
});

function makeCrapStub(envelope, exitCode = 0) {
  return async () => ({ exitCode, envelope });
}

test('runCli — an unreadable config does not stop the report', async () => {
  // `quality:preview` is a developer-facing report: a tree whose `.agentrc.json`
  // cannot be parsed still renders its table at the framework flag.
  const root = makeTempDir('quality-preview-badcfg-');
  fs.writeFileSync(path.join(root, '.agentrc.json'), '{ not json');
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  const { merged, exitCode } = await runCli({
    argv: [],
    cwd: root,
    stdout: out,
    stderr: err,
    runCrap: makeCrapStub(makeCrapEnvelope()),
  });
  assert.equal(exitCode, 0);
  assert.equal(merged.cyclomaticFlag, 8);
  assert.match(out.lines.join(''), /new-method count over c=8/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('runCli — a clean run returns no rows and exits 0', async () => {
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  const { exitCode, merged } = await runCli({
    argv: ['--changed-since', 'HEAD'],
    cwd: process.cwd(),
    stdout: out,
    stderr: err,
    runCrap: makeCrapStub(makeCrapEnvelope()),
  });
  assert.equal(exitCode, 0);
  assert.equal(merged.rows.length, 0);
  const joined = out.lines.join('');
  assert.match(joined, /quality:preview/);
  assert.match(joined, /file \| worst CRAP delta/);
});

test('runCli — a CRAP failure flips exit to 1 and prints the offending row', async () => {
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  const { exitCode, merged } = await runCli({
    argv: ['--changed-since', 'HEAD'],
    cwd: process.cwd(),
    stdout: out,
    stderr: err,
    runCrap: makeCrapStub(
      makeCrapEnvelope({
        newViolations: [
          {
            file: 'lib/b.js',
            cyclomatic: 12,
            crap: 50,
            baseline: null,
            ceiling: 30,
            kind: 'new',
          },
        ],
      }),
      1,
    ),
  });
  assert.equal(exitCode, 1);
  assert.equal(merged.rows.length, 1);
  assert.equal(merged.rows[0].file, 'lib/b.js');
  assert.match(out.lines.join(''), /lib\/b\.js/);
  assert.match(err.lines.join(''), /gate exit: crap=1/);
});

test('runCli — --json mode emits structured envelope to stdout', async () => {
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  const { exitCode } = await runCli({
    argv: ['--changed-since', 'HEAD', '--json'],
    cwd: process.cwd(),
    stdout: out,
    stderr: err,
    runCrap: makeCrapStub(makeCrapEnvelope()),
  });
  assert.equal(exitCode, 0);
  const payload = JSON.parse(out.lines.join(''));
  assert.equal(payload.ref, 'HEAD');
  assert.equal('mi' in payload, false);
  assert.deepEqual(payload.crap, { exit: 0, envelope: makeCrapEnvelope() });
  assert.deepEqual(payload.merged.rows, []);
});

test('runCli — --staged forwards staged mode to preview runners', async () => {
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  let crapOpts;
  const { exitCode } = await runCli({
    argv: ['--staged'],
    cwd: process.cwd(),
    stdout: out,
    stderr: err,
    runCrap: async (opts) => {
      crapOpts = opts;
      return { exitCode: 0, envelope: makeCrapEnvelope() };
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(crapOpts.staged, true);
  assert.equal(crapOpts.changedSinceRef, null);
  assert.match(out.lines.join(''), /scope=staged \(git diff --cached\)/);
});

test('runCli — --changed-since without --staged keeps ref-based diff mode', async () => {
  const out = makeStreamCapture();
  const err = makeStreamCapture();
  let crapOpts;
  await runCli({
    argv: ['--changed-since', 'main'],
    cwd: process.cwd(),
    stdout: out,
    stderr: err,
    runCrap: async (opts) => {
      crapOpts = opts;
      return { exitCode: 0, envelope: makeCrapEnvelope() };
    },
  });
  assert.equal(crapOpts.staged, false);
  assert.equal(crapOpts.changedSinceRef, 'main');
  assert.match(out.lines.join(''), /scope=diff ref=main/);
});

// The CRAP preview against a real fixture tree. The pre-commit preview is not
// the authoritative gate (`check-baselines` gates the merge), so a baseline it
// cannot compare fails it OPEN with one named diagnostic.

/**
 * Build a minimal but real consumer tree the CRAP preview can run against.
 *
 * `withCoverage: false` omits the coverage artifact entirely —
 * the shape of a freshly initialized story worktree, whose first commit must
 * not be failed on files it never touched.
 */
function makeCrapFixture({
  methodCount,
  baselineRows,
  scoringSemantics,
  // Write the previous `rows[]` layout instead of the grouped `files` one.
  legacyLayout = false,
  withCoverage = true,
  cyclomaticPerMethod = 1,
}) {
  const dir = fs.realpathSync(makeTempDir('crap_preview_'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'baselines'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.agentrc.json'),
    JSON.stringify({
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      delivery: { quality: { gates: { crap: { targetDirs: ['src'] } } } },
    }),
  );

  // One method per line keeps the fixture's coordinates trivially readable.
  // `cyclomaticPerMethod: 2` adds a branch so the row clears the c=1
  // regression exemption and a real CRAP regression can actually be observed.
  const lines = [];
  for (let i = 0; i < methodCount; i += 1) {
    lines.push(
      cyclomaticPerMethod > 1
        ? `export function m${i}(x) { return x ? x + ${i} : ${i}; }`
        : `export function m${i}(x) { return x + ${i}; }`,
    );
  }
  const absSrc = path.join(dir, 'src', 'mod.js');
  fs.writeFileSync(absSrc, `${lines.join('\n')}\n`);

  const fnMap = {};
  const statementMap = {};
  const f = {};
  const s = {};
  for (let i = 0; i < methodCount; i += 1) {
    const line = i + 1;
    fnMap[String(i)] = {
      name: `m${i}`,
      decl: { start: { line, column: 0 } },
      loc: { start: { line, column: 0 }, end: { line, column: 60 } },
    };
    f[String(i)] = 1;
    statementMap[String(i)] = {
      start: { line, column: 0 },
      end: { line, column: 60 },
    };
    s[String(i)] = 1;
  }
  if (withCoverage) {
    fs.writeFileSync(
      path.join(dir, 'coverage', 'coverage-final.json'),
      JSON.stringify({
        [absSrc]: {
          path: absSrc,
          fnMap,
          f,
          statementMap,
          s,
          branchMap: {},
          b: {},
        },
      }),
    );
  }

  fs.writeFileSync(
    path.join(dir, 'baselines', 'crap.json'),
    JSON.stringify({
      $schema: '.agents/schemas/baselines/crap.schema.json',
      kernelVersion: '0.1.0',
      scoringSemantics:
        scoringSemantics === undefined
          ? envelopeExtras().scoringSemantics
          : scoringSemantics,
      ...(legacyLayout
        ? { rows: baselineRows }
        : { files: encodeCrapFiles(baselineRows) }),
    }),
  );
  if (withCoverage) stampCoverage(dir);
  return dir;
}

/** Vouch for the planted artifact, as a capture does. */
function stampCoverage(cwd) {
  const coveragePath = 'coverage/coverage-final.json';
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git('init', '-q');
  git('add', 'src');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed');
  writeCaptureStamp({
    cwd,
    coveragePath,
    digest: computeContentDigest(cwd, ['src']),
    treeDigest: computeTreeDigest(cwd, coveragePath),
  });
}

function rmFixture(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

function baselineRowsFor(methodCount, crap = 1) {
  const rows = [];
  for (let i = 0; i < methodCount; i += 1) {
    rows.push({ path: 'src/mod.js', method: `m${i}`, crap });
  }
  return rows;
}

describe('runCrapPreview — persisted keys carry no line (#5971)', () => {
  it('reports a per-method regression by key, with nothing drifted', async () => {
    const methodCount = 25;
    const dir = makeCrapFixture({
      methodCount,
      cyclomaticPerMethod: 2,
      baselineRows: baselineRowsFor(methodCount, 0),
    });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(envelope.summary.drifted, 0);
      assert.equal(envelope.summary.provenanceMismatched, 0);
      assert.equal(envelope.diagnostics, undefined);
      assert.ok(envelope.summary.regressions > 0);
      assert.equal(envelope.violations[0].kind, 'regression');
      assert.equal(exitCode, 1);
    } finally {
      rmFixture(dir);
    }
  });

  it('leaves an exactly-keyed comparison reporting normally', async () => {
    const methodCount = 25;
    const dir = makeCrapFixture({
      methodCount,
      baselineRows: baselineRowsFor(methodCount, 0),
    });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(envelope.summary.drifted, 0);
      assert.equal(envelope.diagnostics, undefined);
      // c=1 methods are exempt from the regression arm, so this fixture is
      // clean — what matters is that no diagnostic replaced the verdicts.
      assert.equal(exitCode, 0);
      assert.equal(envelope.summary.total, methodCount);
    } finally {
      rmFixture(dir);
    }
  });
});

describe('runCrapPreview — absent coverage is not zero coverage (#4871)', () => {
  it('reports methods unscorable instead of scoring them at 0% (AC-5, AC-7)', async () => {
    // A freshly initialized story worktree has no coverage directory. Filling
    // an absent observation with 0% drives CRAP to c²+c and fails the first
    // commit on files the Story never touched.
    const methodCount = 25;
    const dir = makeCrapFixture({
      methodCount,
      cyclomaticPerMethod: 2,
      withCoverage: false,
      baselineRows: baselineRowsFor(methodCount, 0),
    });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0, 'a coverage-less worktree must not fail');
      assert.deepEqual(envelope.violations, []);
      assert.equal(envelope.summary.regressions, 0);
      assert.equal(envelope.summary.newViolations, 0);
      assert.match(
        envelope.diagnostics[0].message,
        /CRAP half did not run: no coverage artifact/,
        'the absence must be named, not silently passed',
      );
    } finally {
      rmFixture(dir);
    }
  });
});

describe('runCrapPreview — a baseline it cannot read', () => {
  it('fails open over a tree that would otherwise regress', async () => {
    const dir = makeCrapFixture({
      methodCount: 3,
      cyclomaticPerMethod: 2,
      baselineRows: baselineRowsFor(3, 0),
    });
    try {
      assert.equal((await runCrapPreview({ cwd: dir })).exitCode, 1);
      fs.writeFileSync(path.join(dir, 'baselines', 'crap.json'), '{ not json');
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0);
      assert.deepEqual(envelope.violations, []);
    } finally {
      rmFixture(dir);
    }
  });
});

describe('runCrapPreview — a baseline stamped ahead (#5991 AC-5)', () => {
  it('reports a skip, not a failure or schema error, on a rows-less envelope', async () => {
    const dir = makeCrapFixture({
      methodCount: 3,
      baselineRows: baselineRowsFor(3, 0, 0),
    });
    try {
      writeAheadCrapBaseline(path.join(dir, 'baselines', 'crap.json'));
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0);
      assert.deepEqual(envelope.violations, []);
      assert.equal(envelope.diagnostics[0].name, 'crap-baseline-ahead');
      assert.match(envelope.diagnostics[0].message, /skipped/);
      assert.match(envelope.diagnostics[0].message, new RegExp(AHEAD_STAMP));
      assert.equal(envelope.summary.total, 0);
    } finally {
      rmFixture(dir);
    }
  });
});

describe('runCrapPreview — compat check runs BEFORE the compare (AC-6)', () => {
  it('yields the named diagnostic instead of per-method regressions', async () => {
    const methodCount = 25;
    const dir = makeCrapFixture({
      methodCount,
      baselineRows: baselineRowsFor(methodCount, 0),
      scoringSemantics: 'coverage-join-v1',
    });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0);
      assert.deepEqual(envelope.violations, []);
      assert.equal(envelope.diagnostics[0].name, 'crap-baseline-incompatible');
      assert.match(
        envelope.diagnostics[0].message,
        /scoring semantics changed/,
      );
      // Nothing was compared: the incompatible envelope is refused before the
      // scan's rows ever meet it.
      assert.equal(envelope.summary.total, 0);
      assert.equal(envelope.summary.drifted, 0);
    } finally {
      rmFixture(dir);
    }
  });

  it('lets a compatible baseline through to the compare', async () => {
    const methodCount = 25;
    const dir = makeCrapFixture({
      methodCount,
      baselineRows: baselineRowsFor(methodCount, 0),
    });
    try {
      const { envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(envelope.summary.total, methodCount);
    } finally {
      rmFixture(dir);
    }
  });
});

describe('runCrapPreview — a previous-layout baseline is refused (AC-8)', () => {
  it('exits 0, suppresses verdicts, and names the re-seed remedy', async () => {
    const methodCount = 25;
    const baselineRows = baselineRowsFor(methodCount, 0).map((r, i) => ({
      ...r,
      startLine: i + 1,
    }));
    const dir = makeCrapFixture({
      methodCount,
      baselineRows,
      legacyLayout: true,
      scoringSemantics: 'method-identity-v4',
    });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0, 'the preview fails open, never closed');
      assert.deepEqual(envelope.violations, []);
      assert.equal(envelope.diagnostics[0].name, 'crap-baseline-incompatible');
      assert.match(
        envelope.diagnostics[0].message,
        /scoring semantics changed/,
      );
      assert.match(
        envelope.diagnostics[0].message,
        /crap:update -- --full-scope/,
      );
      assert.equal(envelope.summary.total, 0);
    } finally {
      rmFixture(dir);
    }
  });

  it('accepts a current TS baseline and actually compares it (#4986)', async () => {
    const methodCount = 25;
    const baselineRows = [
      ...baselineRowsFor(methodCount, 0),
      { path: 'src/legacy.tsx', method: 'render', crap: 2 },
    ];
    const dir = makeCrapFixture({ methodCount, baselineRows });
    try {
      const { exitCode, envelope } = await runCrapPreview({ cwd: dir });
      assert.equal(exitCode, 0);
      assert.deepEqual(
        envelope.diagnostics ?? [],
        [],
        'the pre-commit arm refused a baseline the authoritative gate accepts',
      );
      // The assertion that separates "accepted" from "silently suppressed":
      // a refused envelope reports zero rows compared, so only a non-zero
      // total proves the scan's rows actually met the baseline.
      assert.equal(envelope.summary.total, methodCount);
    } finally {
      rmFixture(dir);
    }
  });
});

test('renderDiagnostics — a suppressed gate is never silent', () => {
  assert.equal(renderDiagnostics(null), null);
  assert.equal(renderDiagnostics({}), null);
  const rendered = renderDiagnostics({
    diagnostics: [
      { name: 'crap-unsound-comparison-basis', message: 're-seed me' },
    ],
  });
  assert.match(rendered, /\[crap-unsound-comparison-basis\] re-seed me/);
});

test('runCli — prints the diagnostic even though the gate exits 0', async () => {
  // The gate fails open, so without this the operator would see a clean table
  // and no hint that the verdicts were suppressed.
  const out = [];
  const { exitCode } = await runCli({
    argv: [],
    cwd: process.cwd(),
    stdout: { write: (s) => out.push(s) },
    stderr: { write: () => {} },
    runCrap: async () => ({
      exitCode: 0,
      envelope: {
        violations: [],
        summary: { regressions: 0, newViolations: 0 },
        diagnostics: [
          {
            name: 'crap-unsound-comparison-basis',
            message: 'basis unsound; re-seed the baseline',
          },
        ],
      },
    }),
  });
  assert.equal(exitCode, 0);
  const printed = out.join('');
  assert.match(printed, /crap-unsound-comparison-basis/);
  assert.match(printed, /re-seed the baseline/);
});

// A method at cyclomatic 12 or above is an ADVISORY: reported,
// never a verdict. The ratchet in check-cyclomatic.js owns enforcement.

test('AC-9: foldEnvelope carries the scan advisories and computeExitCode ignores them', () => {
  const crap = {
    ...makeCrapEnvelope(),
    cyclomaticAdvisories: [
      { file: 'lib/a.js', method: 'branchy', startLine: 10, cyclomatic: 12 },
      { file: 'lib/b.js', method: 'worse', startLine: 3, cyclomatic: 19 },
    ],
  };
  const merged = foldEnvelope(crap);
  assert.equal(merged.rows.length, 0, 'an advisory is not a regression row');
  assert.deepEqual(
    merged.advisories.map((a) => a.cyclomatic),
    [12, 19],
  );
  assert.equal(computeExitCode(merged, 0), 0);
});

test('AC-9: runCli reports a c=12 method as an advisory and exits 0 on it', async () => {
  const out = makeStreamCapture();
  const { exitCode, merged } = await runCli({
    argv: ['--changed-since', 'HEAD'],
    cwd: process.cwd(),
    stdout: out,
    stderr: makeStreamCapture(),
    runCrap: makeCrapStub({
      ...makeCrapEnvelope(),
      cyclomaticAdvisories: [
        { file: 'lib/a.js', method: 'branchy', startLine: 10, cyclomatic: 12 },
      ],
    }),
  });
  assert.equal(exitCode, 0);
  assert.equal(merged.advisories.length, 1);
  const text = out.lines.join('');
  assert.match(text, /Advisory — 1 method\(s\) at cyclomatic 12 or above/);
  assert.match(text, /lib\/a\.js:10 branchy \(c=12\)/);
  assert.match(text, /reported, not a verdict/);
});

test('renderAdvisories is silent without advisories and tolerates a missing list', () => {
  assert.equal(renderAdvisories([]), null);
  assert.equal(renderAdvisories(undefined), null);
  assert.deepEqual(foldEnvelope(makeCrapEnvelope()).advisories, []);
});

describe('runCli — --only', () => {
  const failing = makeCrapEnvelope({
    newViolations: [
      {
        file: 'lib/b.js',
        cyclomatic: 9,
        crap: 35,
        baseline: null,
        ceiling: 30,
        kind: 'new',
      },
    ],
  });
  const run = async (argv, runCrap = makeCrapStub(failing, 1)) => {
    let calls = 0;
    const out = makeStreamCapture();
    const err = makeStreamCapture();
    const result = await runCli({
      argv,
      cwd: process.cwd(),
      stdout: out,
      stderr: err,
      runCrap: (opts) => {
        calls += 1;
        return runCrap(opts);
      },
    });
    return {
      ...result,
      calls,
      out: out.lines.join(''),
      err: err.lines.join(''),
    };
  };

  it('--only crap scores what the default run scores', async () => {
    const scope = ['--changed-since', 'origin/main'];
    const plain = await run(scope);
    const only = await run(['--only', 'crap', ...scope]);
    assert.equal(plain.exitCode, 1);
    assert.equal(only.exitCode, 1);
    assert.equal(only.calls, 1);
    assert.equal(only.out, plain.out);
    assert.deepEqual(
      only.merged.rows.map((r) => r.file),
      ['lib/b.js'],
    );
    const clean = await run(
      ['--only', 'crap'],
      makeCrapStub(makeCrapEnvelope()),
    );
    assert.equal(clean.exitCode, 0);
  });

  it('--json keeps naming the selection beside an unchanged crap object', async () => {
    const { out } = await run(['--only', 'crap', '--json']);
    const payload = JSON.parse(out);
    assert.equal(payload.only, 'crap');
    assert.deepEqual(payload.crap, { exit: 1, envelope: failing });
  });

  it('refuses the retired --only mi with exit 2, says so, and runs nothing', async () => {
    const { exitCode, calls, err } = await run(['--only', 'mi']);
    assert.equal(exitCode, 2);
    assert.equal(calls, 0);
    assert.match(err, /maintainability preview was retired/);
  });

  it('refuses any other name with exit 2 and runs nothing', async () => {
    const { exitCode, calls, err } = await run(['--only', 'both']);
    assert.equal(exitCode, 2);
    assert.equal(calls, 0);
    assert.match(err, /--only takes crap/);
  });
});

describe('runCli — --coverage-artifact scores a named artifact read-only', () => {
  const methodCount = 5;
  function artifactFixture() {
    const dir = makeCrapFixture({
      methodCount,
      cyclomaticPerMethod: 2,
      baselineRows: baselineRowsFor(methodCount, 0),
    });
    fs.appendFileSync(path.join(dir, 'src', 'mod.js'), '// touched\n');
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'touch'],
      {
        cwd: dir,
        stdio: 'ignore',
      },
    );
    fs.mkdirSync(path.join(dir, 'ci'));
    fs.copyFileSync(
      path.join(dir, 'coverage', 'coverage-final.json'),
      path.join(dir, 'ci', 'coverage-final.json'),
    );
    return dir;
  }
  const run = async (dir, argv) => {
    const out = makeStreamCapture();
    const err = makeStreamCapture();
    const result = await runCli({ argv, cwd: dir, stdout: out, stderr: err });
    return { ...result, out: out.lines.join(''), err: err.lines.join('') };
  };
  function hashTree(root) {
    const hashes = {};
    for (const rel of fs.readdirSync(root, { recursive: true })) {
      const abs = path.join(root, rel);
      if (rel.split(path.sep)[0] === '.git' || !fs.statSync(abs).isFile()) {
        continue;
      }
      hashes[rel] = createHash('sha256')
        .update(fs.readFileSync(abs))
        .digest('hex');
    }
    return hashes;
  }

  it('AC-1/AC-4: scores the named artifact with the configured one absent', async () => {
    const dir = artifactFixture();
    try {
      fs.rmSync(path.join(dir, 'coverage'), { recursive: true });
      const argv = ['--only', 'crap', '--changed-since', 'HEAD~1'];
      const named = ['--coverage-artifact', 'ci/coverage-final.json'];
      const json = await run(dir, [...argv, ...named, '--json']);
      assert.equal(json.exitCode, 1);
      const payload = JSON.parse(json.out);
      assert.equal(
        payload.coverageArtifact,
        path.join(dir, 'ci', 'coverage-final.json'),
      );
      assert.equal(payload.crap.envelope.diagnostics, undefined);
      assert.equal(payload.crap.envelope.summary.total, methodCount);
      assert.ok(payload.crap.envelope.summary.regressions > 0);
      const text = await run(dir, [...argv, ...named]);
      assert.match(
        text.out,
        /scope=diff ref=HEAD~1\ncoverage=ci\/coverage-final\.json \(named artifact; capture stamp not checked\)\n/,
      );
    } finally {
      rmFixture(dir);
    }
  });

  it('AC-2: leaves every file outside .git byte-identical', async () => {
    const dir = artifactFixture();
    try {
      const before = hashTree(dir);
      assert.ok(Object.keys(before).some((f) => f.includes('.capture-stamp')));
      await run(dir, [
        '--changed-since',
        'HEAD~1',
        '--coverage-artifact',
        'ci/coverage-final.json',
      ]);
      assert.deepEqual(hashTree(dir), before);
    } finally {
      rmFixture(dir);
    }
  });

  it('AC-3: a bare flag or an unloadable file exits 2 before anything runs', async () => {
    const dir = artifactFixture();
    try {
      fs.writeFileSync(path.join(dir, 'ci', 'bad.json'), '[1]');
      for (const tail of [
        [],
        ['ci/missing.json'],
        ['ci/bad.json'],
        ['--json'],
      ]) {
        const calls = [];
        const err = makeStreamCapture();
        const { exitCode } = await runCli({
          argv: ['--coverage-artifact', ...tail],
          cwd: dir,
          stdout: makeStreamCapture(),
          stderr: err,
          runCrap: async () => {
            calls.push('crap');
            return { exitCode: 0, envelope: null };
          },
        });
        assert.equal(exitCode, 2);
        assert.deepEqual(calls, []);
        assert.match(
          err.lines.join(''),
          /\[quality:preview\] --coverage-artifact/,
        );
      }
    } finally {
      rmFixture(dir);
    }
  });

  it('AC-5: without the flag an unstamped configured artifact is not run and the envelope gains no key', async () => {
    const dir = artifactFixture();
    try {
      const coverageDir = path.join(dir, 'coverage');
      for (const f of fs.readdirSync(coverageDir)) {
        if (f.startsWith('.capture-stamp'))
          fs.rmSync(path.join(coverageDir, f));
      }
      const { exitCode, out } = await run(dir, [
        '--only',
        'crap',
        '--changed-since',
        'HEAD~1',
        '--json',
      ]);
      assert.equal(exitCode, 0);
      const payload = JSON.parse(out);
      assert.equal('coverageArtifact' in payload, false);
      assert.equal(
        payload.crap.envelope.diagnostics[0].name,
        'crap-coverage-not-fresh',
      );
    } finally {
      rmFixture(dir);
    }
  });
});

describe('quality-preview CLI — piped --json past 64 KiB (Story #5686)', () => {
  // Only a real pipe shows it: stdout is synchronous on a file or TTY.
  const PIPE_BUFFER = 64 * 1024;
  const FILE_COUNT = 250;
  const CLI = fileURLToPath(
    new URL('../.agents/scripts/quality-preview.js', import.meta.url),
  );
  // Drop `GIT_*`: under a pre-push hook GIT_DIR points at the main gitdir.
  const CLEAN_ENV = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );

  /** An Istanbul entry for the file's one function, never called. */
  function uncovered(file, i) {
    const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 60 } };
    return {
      path: file,
      fnMap: { 0: { name: `f${i}`, decl: loc, loc } },
      f: { 0: 0 },
      statementMap: { 0: loc },
      s: { 0: 0 },
      branchMap: {},
      b: {},
    };
  }

  function setupRegressedRepo(root) {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: root,
        stdio: 'pipe',
        encoding: 'utf-8',
        env: CLEAN_ENV,
      }).trim();
    git('init', '-q', '-b', 'main');
    seedGitIdentity(root);
    // A detached auto-maintenance after the commit races the rmSync cleanup.
    git('config', 'maintenance.auto', 'false');
    git('config', 'gc.auto', '0');
    git('commit', '-q', '--allow-empty', '-m', 'root');
    const base = git('rev-parse', 'HEAD');
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'baselines'));
    const rows = [];
    const coverage = {};
    for (let i = 0; i < FILE_COUNT; i += 1) {
      const rel = `src/module-with-a-long-name-${String(i).padStart(4, '0')}.js`;
      fs.writeFileSync(
        path.join(root, rel),
        `export function f${i}(a) { return a ? ${i} : a; }\n`,
      );
      rows.push({ path: rel, method: `f${i}`, crap: 0 });
      coverage[path.join(root, rel)] = uncovered(path.join(root, rel), i);
    }
    fs.writeFileSync(
      path.join(root, 'baselines', 'crap.json'),
      JSON.stringify({
        $schema: '.agents/schemas/baselines/crap.schema.json',
        kernelVersion: '0.1.0',
        scoringSemantics: envelopeExtras().scoringSemantics,
        files: encodeCrapFiles(rows),
      }),
    );
    fs.writeFileSync(
      path.join(root, 'coverage-final.json'),
      JSON.stringify(coverage),
    );
    fs.writeFileSync(
      path.join(root, '.agentrc.json'),
      JSON.stringify({
        project: {
          paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        },
        github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
        delivery: {
          quality: { gates: { crap: { targetDirs: ['src'] } } },
        },
      }),
    );
    git('add', '-A');
    git('commit', '-q', '-m', 'files');
    return base;
  }

  it('delivers the whole report through a pipe and exits 1', () => {
    const root = fs.realpathSync(makeTempDir('quality-preview-pipe-'));
    try {
      const base = setupRegressedRepo(root);
      const result = spawnSync(
        process.execPath,
        [
          CLI,
          '--json',
          '--changed-since',
          base,
          '--coverage-artifact',
          'coverage-final.json',
        ],
        {
          cwd: root,
          env: CLEAN_ENV,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      assert.ok(
        Buffer.byteLength(result.stdout, 'utf8') > PIPE_BUFFER,
        `fixture must exceed one pipe buffer (stderr: ${result.stderr})`,
      );
      const report = JSON.parse(result.stdout);
      assert.equal(report.crap.envelope.summary.regressions, FILE_COUNT);
      assert.equal(result.status, 1, 'the violation exit code propagates');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
