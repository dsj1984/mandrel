import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it, test } from 'node:test';
import {
  resolveTestConcurrency,
  TEST_CONCURRENCY_MAX,
  TEST_CONCURRENCY_MIN,
  TEST_RUNNER_FLAGS,
} from '../../.agents/scripts/lib/test-runner-contract.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { FULL_TIER_GLOBS } from '../../.agents/scripts/lib/test-tiers.js';
import { buildNodeTestArgs } from '../../.agents/scripts/run-tests.js';
import { judgeMeasuredCoverage } from '../../scripts/lib/measured-coverage.js';
import {
  buildCoverageTestArgs,
  parseCoverageArgv,
  runCoveragePipeline,
} from '../../scripts/run-coverage.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../fixtures/git-fixture.js';

const GREEN = async () => ({ status: 0, lines: ['verdict: PASS'] });

test('buildCoverageTestArgs carries the shared runner flags, not a literal 8', () => {
  const args = buildCoverageTestArgs();

  for (const flag of TEST_RUNNER_FLAGS) {
    assert.ok(
      args.includes(flag),
      `coverage argv must include shared runner flag ${flag}`,
    );
  }

  const flag = args.find((a) => a.startsWith('--test-concurrency='));
  assert.ok(flag, 'coverage argv must carry --test-concurrency=N');
  assert.notEqual(
    flag,
    '--test-concurrency=8',
    'coverage argv must not pin the historical literal 8',
  );
});

test('buildCoverageTestArgs runs the full tier and ignores positional file arguments', () => {
  const baseline = buildCoverageTestArgs();

  for (const glob of FULL_TIER_GLOBS) {
    assert.ok(
      baseline.includes(glob),
      `coverage argv must run the full tier glob ${glob}`,
    );
  }

  // Positionals reaching this process (npm forwards everything after `--`)
  // must not alter the argv. Node's runner treats a path as a test file to
  // EXECUTE, not a filter: forwarding a source file would run it as a
  // trivially-passing test, skip the real suite, and hand a near-empty
  // coverage artifact to the coverage baseline and the CRAP join.
  const argvBefore = process.argv;
  try {
    process.argv = [
      ...argvBefore.slice(0, 2),
      '.agents/scripts/coverage-capture.js',
      'scripts/run-coverage.js',
    ];
    assert.deepEqual(
      buildCoverageTestArgs(),
      baseline,
      'coverage argv must not change when positional file arguments are present — ' +
        'honouring them would execute those source files as tests instead of running the suite',
    );
  } finally {
    process.argv = argvBefore;
  }
});

test('buildCoverageTestArgs concurrency equals the shared resolver output and is clamped', () => {
  const args = buildCoverageTestArgs();
  const flag = args.find((a) => a.startsWith('--test-concurrency='));
  const value = Number(flag.split('=')[1]);

  assert.equal(value, resolveTestConcurrency());

  assert.ok(
    value >= TEST_CONCURRENCY_MIN && value <= TEST_CONCURRENCY_MAX,
    `--test-concurrency=${value} is outside [${TEST_CONCURRENCY_MIN},${TEST_CONCURRENCY_MAX}]`,
  );
});

test('buildCoverageTestArgs honours an injected clamped runner-flag set', () => {
  // Inject a flag set whose concurrency sits at the upper bound to prove the
  // builder reflects the resolver's clamp rather than hardcoding a value.
  const injected = [
    '--experimental-test-module-mocks',
    '--test',
    `--test-concurrency=${resolveTestConcurrency(TEST_CONCURRENCY_MAX + 99)}`,
  ];
  const args = buildCoverageTestArgs({ runnerFlags: injected });
  assert.ok(args.includes(`--test-concurrency=${TEST_CONCURRENCY_MAX}`));
  assert.ok(!args.includes('--test-concurrency=8'));
});

test('buildCoverageTestArgs targets every full-tier glob after the runner flags', () => {
  const args = buildCoverageTestArgs();
  assert.ok(args.includes('--test'));

  assert.deepEqual(args.slice(-FULL_TIER_GLOBS.length), [...FULL_TIER_GLOBS]);

  const firstGlobIdx = args.indexOf(FULL_TIER_GLOBS[0]);
  assert.equal(firstGlobIdx, args.length - FULL_TIER_GLOBS.length);
});

test('buildCoverageTestArgs restates no glob literal of its own', () => {
  // Injecting a sentinel glob set proves the builder has no hardcoded
  // fallback target: nothing but the injected globs reaches the argv tail.
  const args = buildCoverageTestArgs({ testGlobs: ['sentinel/**/*.test.js'] });
  assert.equal(args.at(-1), 'sentinel/**/*.test.js');
  assert.ok(
    !args.some((a) => a.includes('tests/**')),
    'coverage argv must not carry a hardcoded tests/** literal',
  );
});

test('buildCoverageTestArgs covers the colocated __tests__ roots', () => {
  const args = buildCoverageTestArgs();
  assert.ok(
    args.some((a) => a.startsWith('lib/') && a.includes('__tests__')),
    'coverage argv must reach the colocated lib/ __tests__ suites',
  );
  assert.ok(
    args.some(
      (a) => a.startsWith('.agents/scripts/') && a.includes('__tests__'),
    ),
    'coverage argv must reach the colocated .agents/scripts/ __tests__ suites',
  );
});

// ---------------------------------------------------------------------------
// The two full-tier runners must not diverge on a `node --test`
// flag. `--experimental-test-module-mocks` decides whether a `t.mock.module`
// suite can execute at all, and `npm run test:coverage` is the *required* CI
// job: a flag present in one runner and absent from the other turns a healthy
// test into a CI-only failure with no source defect. The assertion below is
// the tripwire that was missing — it fails if a flag is added to either
// runner alone.
// ---------------------------------------------------------------------------

function flagsOf(args) {
  return args.filter((a) => a.startsWith('-'));
}

test('both runners build the same node --test flag set', () => {
  const coverageFlags = flagsOf(buildCoverageTestArgs());
  const testFlags = flagsOf(buildNodeTestArgs({ tier: 'full' }));

  assert.deepEqual(
    coverageFlags,
    testFlags,
    'run-coverage.js and run-tests.js must spawn `node --test` with an ' +
      'identical flag set — a flag added to one runner only is exactly the ' +
      'divergence Story #4936 closes',
  );
  assert.deepEqual(coverageFlags, [...TEST_RUNNER_FLAGS]);
});

test('the shared flag set carries --experimental-test-module-mocks into both runners', () => {
  // The concrete regression: `tests/single-story-close-orchestration.test.js`
  // and its siblings use `t.mock.module`, which is inert without this flag.
  for (const args of [
    buildCoverageTestArgs(),
    buildNodeTestArgs({ tier: 'full' }),
  ]) {
    assert.ok(args.includes('--experimental-test-module-mocks'));
  }
});

test('neither runner restates a flag literal of its own', () => {
  // Inject a sentinel flag set into the coverage builder: if it carried a
  // hardcoded flag of its own, that flag would survive the injection.
  const injected = buildCoverageTestArgs({ runnerFlags: ['--sentinel'] });
  assert.deepEqual(flagsOf(injected), ['--sentinel']);

  const testSrc = fs.readFileSync(
    new URL('../../.agents/scripts/run-tests.js', import.meta.url),
    'utf8',
  );
  const coverageSrc = fs.readFileSync(
    new URL('../../scripts/run-coverage.js', import.meta.url),
    'utf8',
  );
  for (const [label, src] of [
    ['run-tests.js', testSrc],
    ['run-coverage.js', coverageSrc],
  ]) {
    assert.ok(
      !/^(?!.*import).*'--experimental-test-module-mocks'/m.test(src),
      `${label} must not restate the module-mock flag — it comes from ` +
        'lib/test-runner-contract.js',
    );
  }
});

test('the coverage pipeline runs the full-tier preflight before anything else', async () => {
  const repoRoot = makeTempDir('coverage-pipeline-');
  const order = [];
  const status = await runCoveragePipeline({
    repoRoot,
    judge: GREEN,
    writeErr: () => {},
    preflight: (opts) => {
      order.push(`preflight:${opts.tier}`);
      return 0;
    },
    spawn: (_cmd, args) => {
      order.push(args.includes('report') ? 'report' : args[0]);
      return { status: 0 };
    },
    cleanup: () => order.push('cleanup'),
  });

  assert.equal(status, 0);
  assert.equal(order[0], 'preflight:full', 'the preflight must run first');
  assert.ok(order.includes('cleanup'));
  assert.ok(fs.existsSync(path.join(repoRoot, 'coverage', 'tmp')));
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('a refused coverage preflight aborts before the suite is spawned', async () => {
  const repoRoot = makeTempDir('coverage-refused-');
  let spawned = false;
  const status = await runCoveragePipeline({
    repoRoot,
    preflight: () => 2,
    spawn: () => {
      spawned = true;
      return { status: 0 };
    },
    cleanup: () => {},
  });

  assert.equal(status, 2, 'the refusal code must propagate');
  assert.equal(spawned, false, 'no measured run may start behind a refusal');
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'coverage', 'tmp')),
    false,
    'a refused preflight must not have created the coverage tree',
  );
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('the coverage suite spawn carries NODE_V8_COVERAGE and the shared argv', async () => {
  const repoRoot = makeTempDir('coverage-argv-');
  const spawns = [];
  await runCoveragePipeline({
    repoRoot,
    judge: GREEN,
    writeErr: () => {},
    preflight: () => 0,
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { status: 0 };
    },
    cleanup: () => {},
  });

  const suiteRun = spawns[0];
  assert.deepEqual(suiteRun.args, buildCoverageTestArgs());
  assert.equal(
    suiteRun.opts.env.NODE_V8_COVERAGE,
    path.join(repoRoot, 'coverage', 'tmp'),
  );
  assert.ok(spawns[1].args.includes('report'));
  assert.equal(spawns.length, 2, 'the verdict is read in process');
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('the pipeline returns the test status ahead of the report and verdict statuses', async () => {
  // Diagnostic ordering guard: a failing TEST must be what the exit code
  // reports, even though the coverage table and the verdict print after it.
  const repoRoot = makeTempDir('coverage-status-');
  let call = 0;
  const written = [];
  const status = await runCoveragePipeline({
    repoRoot,
    judge: async () => ({ status: 4, lines: ['verdict: FAIL'] }),
    writeErr: (line) => written.push(line),
    preflight: () => 0,
    spawn: () => {
      call += 1;
      return { status: call === 1 ? 9 : 0 };
    },
    cleanup: () => {},
  });
  assert.equal(status, 9);
  assert.match(written.join(''), /The test suite failed too/);
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('a red verdict after a green suite sets the exit code and says the suite passed', async () => {
  const repoRoot = makeTempDir('coverage-gate-');
  const written = [];
  const status = await runCoveragePipeline({
    repoRoot,
    judge: async () => ({ status: 4, lines: ['src/a.js: lines 98 → 80'] }),
    writeErr: (line) => written.push(line),
    preflight: () => 0,
    spawn: () => ({ status: 0 }),
    cleanup: () => {},
  });
  assert.equal(status, 4);
  assert.match(
    written.join(''),
    /src\/a\.js: lines 98 → 80\n.*The test suite passed; only the coverage verdict above is red\.\n$/,
  );
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

test('a failed c8 report is never judged: the file on disk is not its own', async () => {
  const repoRoot = makeTempDir('coverage-report-red-');
  let judged = false;
  const status = await runCoveragePipeline({
    repoRoot,
    judge: async () => {
      judged = true;
      return { status: 0, lines: [] };
    },
    writeErr: () => {},
    preflight: () => 0,
    spawn: (_cmd, args) => ({ status: args.includes('report') ? 3 : 0 }),
    cleanup: () => {},
  });
  assert.equal(status, 3);
  assert.equal(judged, false);
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// CI shards the suite and scores the merged dumps once.
// ---------------------------------------------------------------------------

async function recordPipeline(argv, { seedDumps = false } = {}) {
  const repoRoot = makeTempDir('coverage-mode-');
  const v8Tmp = path.join(repoRoot, 'coverage', 'tmp');
  if (seedDumps) {
    fs.mkdirSync(v8Tmp, { recursive: true });
    fs.writeFileSync(path.join(v8Tmp, '1-coverage-1.json'), '{}');
  }
  const steps = [];
  const spawns = [];
  const errors = [];
  const status = await runCoveragePipeline({
    argv,
    repoRoot,
    preflight: () => {
      steps.push('preflight');
      return 0;
    },
    spawn: (_cmd, args, opts) => {
      spawns.push({ args, opts });
      steps.push(args.includes('report') ? 'report' : 'suite');
      return { status: steps.at(-1) === 'suite' ? 5 : 0 };
    },
    judge: () => {
      steps.push('verdict');
      return GREEN();
    },
    cleanup: () => steps.push('cleanup'),
    writeErr: (line) => errors.push(line),
  });
  const dumpsLeft = fs.existsSync(v8Tmp) ? fs.readdirSync(v8Tmp) : [];
  fs.rmSync(repoRoot, { recursive: true, force: true });
  return { status, steps, spawns, errors, dumpsLeft, v8Tmp };
}

test('--shard runs preflight and the sharded suite only, exiting with its status', async () => {
  const run = await recordPipeline(['--shard', '2/3']);
  assert.deepEqual(run.steps, ['preflight', 'suite', 'cleanup']);
  assert.equal(run.status, 5);
  const suite = run.spawns[0];
  assert.ok(suite.args.includes('--test-shard=2/3'));
  assert.equal(suite.opts.env.NODE_V8_COVERAGE, run.v8Tmp);
  assert.deepEqual(
    suite.args.filter((a) => a !== '--test-shard=2/3'),
    buildCoverageTestArgs(),
  );
});

test('--report-only scores existing dumps with the bare pipeline report argv', async () => {
  const bare = await recordPipeline([]);
  const run = await recordPipeline(['--report-only'], { seedDumps: true });
  assert.deepEqual(run.steps, ['report', 'verdict']);
  assert.equal(run.status, 0);
  assert.deepEqual(run.dumpsLeft, ['1-coverage-1.json']);
  const reportArgs = (r) =>
    r.spawns
      .find((s) => s.args.includes('report'))
      .args.map((a) => (a === r.v8Tmp ? '<tmp>' : a));
  assert.deepEqual(reportArgs(run), reportArgs(bare));
  assert.ok(reportArgs(run).includes('--temp-directory'));
});

test('--report-only with no dumps spawns nothing and names the directory', async () => {
  const run = await recordPipeline(['--report-only']);
  assert.equal(run.status, 1);
  assert.deepEqual(run.steps, []);
  assert.match(run.errors.join(''), /no V8 dumps in .*coverage/);
});

test('a bare run still runs preflight, suite, report and verdict in order', async () => {
  const run = await recordPipeline([]);
  assert.deepEqual(run.steps, [
    'preflight',
    'suite',
    'cleanup',
    'report',
    'verdict',
  ]);
  assert.equal(run.status, 5, 'the suite status still wins');
  assert.ok(!run.spawns[0].args.some((a) => a.startsWith('--test-shard')));
});

for (const argv of [
  ['--shard', '4/3'],
  ['--shard', '0/3'],
  ['--shard=x/3'],
  ['--shard'],
  ['--shard', '1/3', '--report-only'],
  ['--report-onyl'],
]) {
  test(`refuses ${argv.join(' ')} without spawning anything`, async () => {
    const run = await recordPipeline(argv);
    assert.equal(run.status, 2);
    assert.deepEqual(run.steps, []);
    assert.match(run.errors.join(''), /\[run-coverage\]/);
  });
}

test('parseCoverageArgv accepts the run-tests shard grammar and ignores positionals', () => {
  assert.deepEqual(parseCoverageArgv(['--shard=1/2', 'a.js']), {
    shard: { index: 1, total: 2 },
    reportOnly: false,
  });
  assert.deepEqual(parseCoverageArgv(['--report-only']), {
    shard: null,
    reportOnly: true,
  });
});

// ---------------------------------------------------------------------------
// The verdict, read from the file c8 just wrote, in a real repository.
// ---------------------------------------------------------------------------

const AXES = ['lines', 'branches', 'functions'];

/** An Istanbul entry of 1000 statements, branches and functions, `pct` hit. */
function istanbulEntry(row) {
  const hits = (pct) =>
    Array.from({ length: 1000 }, (_, i) => (i < pct * 10 ? 1 : 0));
  return {
    s: { ...hits(row.lines) },
    b: { 0: hits(row.branches) },
    f: { ...hits(row.functions) },
  };
}

const rowOf = (file, lines, branches = lines, functions = lines) => ({
  path: file,
  lines,
  branches,
  functions,
});
const envelopeOf = (rows) =>
  `${JSON.stringify({ $schema: 'coverage.schema.json', kernelVersion: '1.0.0', rows }, null, 2)}\n`;

const SOURCES = ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'];
const COVERAGE_GATE = {
  floors: { '*': { lines: 90, branches: 85, functions: 90 } },
  tolerance: { kind: 'absolute', value: 6 },
  newFileMinimum: { '*': { lines: 90, branches: 80, functions: 90 } },
};

describe('the measured coverage verdict (real git)', () => {
  let template;
  const repos = [];

  before(() => {
    template = makeGitTemplate({
      prefix: 'measured-coverage-',
      files: {
        '.gitignore': 'coverage/\n',
        '.agentrc.json': JSON.stringify({
          project: {
            baseBranch: 'main',
            paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
          },
          github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
          delivery: { quality: { gates: { coverage: COVERAGE_GATE } } },
        }),
        '.c8rc.cjs':
          "module.exports = { include: ['src/**'], exclude: ['src/skip/**'] };\n",
        'baselines/coverage.json': envelopeOf(
          SOURCES.map((file) => rowOf(file, 98)),
        ),
        ...Object.fromEntries(SOURCES.map((f) => [f, 'export const v = 1;\n'])),
      },
    });
  });

  after(() => {
    for (const dir of [template, ...repos]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A branch off `main` that commits `files`. */
  function branch(files) {
    const cwd = fs.realpathSync(copyGitRepo(template));
    repos.push(cwd);
    runGit(cwd, 'checkout', '-q', '-b', 'feature');
    commit(cwd, 'feat: change', files);
    return cwd;
  }

  function commit(cwd, subject, files) {
    writeFiles(cwd, files);
    runGit(cwd, 'add', '-A');
    runGit(cwd, 'commit', '-q', '-m', subject);
  }

  /** `coverage-final.json` with every source at 98 except `measured`. */
  function measure(cwd, ...measured) {
    const rows = new Map(SOURCES.map((file) => [file, rowOf(file, 98)]));
    for (const row of measured) rows.set(row.path, row);
    writeFiles(cwd, {
      'coverage/coverage-final.json': JSON.stringify(
        Object.fromEntries(
          [...rows].map(([file, row]) => [
            path.join(cwd, file),
            istanbulEntry(row),
          ]),
        ),
      ),
    });
  }

  const judge = (cwd, env = {}) => judgeMeasuredCoverage({ cwd, env });
  const EDIT = { 'src/a.js': 'export const v = 2;\n' };
  const ADD = { 'src/new.js': 'export const v = 3;\n' };

  it('fails a measured total below a floor while the committed rows look fine', async () => {
    const cwd = branch({ 'README.md': 'x\n' });
    measure(cwd, ...SOURCES.map((file) => rowOf(file, 98, 98, 89)));
    const { status, lines } = await judge(cwd);
    assert.equal(status, 1);
    assert.match(lines.join('\n'), /\*\.functions: 89 < floor 90/);
    const waived = await judge(cwd, { COVERAGE_REFRESH: '1' });
    assert.equal(waived.status, 1, 'a floor is never waived');
  });

  it('counts only the c8 scope in the totals', async () => {
    const cwd = branch({ 'src/skip/x.js': 'export {};\n' });
    measure(cwd, rowOf('src/skip/x.js', 0), rowOf('other/y.js', 0));
    assert.equal((await judge(cwd)).status, 0);
  });

  for (const axis of AXES) {
    it(`fails a new file a tenth of a point under its ${axis} minimum`, async () => {
      const cwd = branch(ADD);
      const minimum = COVERAGE_GATE.newFileMinimum['*'];
      const at = { path: 'src/new.js', ...minimum };
      measure(cwd, at);
      assert.equal((await judge(cwd)).status, 0, 'at the minimum passes');
      measure(cwd, { ...at, [axis]: minimum[axis] - 0.1 });
      const { status, lines } = await judge(cwd);
      assert.equal(status, 4);
      assert.match(lines.join('\n'), /src\/new\.js \(new, under the minimum\)/);
    });
  }

  it('judges a new file that is not committed yet', async () => {
    const cwd = branch(EDIT);
    writeFiles(cwd, ADD);
    measure(cwd, rowOf('src/new.js', 50, 80, 90));
    assert.equal((await judge(cwd)).status, 4);
  });

  it('fails a touched file that fell by the tolerance, and passes just under it', async () => {
    const cwd = branch(EDIT);
    measure(cwd, rowOf('src/a.js', 98, 92.1));
    assert.equal((await judge(cwd)).status, 0);
    measure(cwd, rowOf('src/a.js', 98, 92));
    const { status, lines } = await judge(cwd);
    assert.equal(status, 4);
    assert.match(lines.join('\n'), /src\/a\.js: branches 98 → 92/);
  });

  it('never fails for a file the change did not touch', async () => {
    const cwd = branch(EDIT);
    measure(cwd, rowOf('src/b.js', 80));
    assert.equal((await judge(cwd)).status, 0);
  });

  it('does not count a file only the base changed since the fork as touched', async () => {
    const cwd = branch(EDIT);
    runGit(cwd, 'checkout', '-q', 'main');
    commit(cwd, 'feat: base moves', { 'src/b.js': 'export const v = 9;\n' });
    runGit(cwd, 'checkout', '-q', 'feature');
    measure(cwd, rowOf('src/b.js', 80));
    assert.equal((await judge(cwd)).status, 0);
    assert.equal((await judge(cwd, { BASELINE_REF: 'main' })).status, 0);
  });

  it('compares a renamed file with the row of its old path', async () => {
    const cwd = branch(EDIT);
    runGit(cwd, 'mv', 'src/c.js', 'src/moved.js');
    runGit(cwd, 'commit', '-q', '-m', 'refactor: move');
    measure(cwd, rowOf('src/moved.js', 91, 98, 98));
    const { status, lines } = await judge(cwd);
    assert.equal(status, 4);
    assert.match(lines.join('\n'), /moved\.js \(renamed from src\/c\.js\)/);
  });

  it('passes a drop COVERAGE_REFRESH or a tagged rewrite of that row accepts', async () => {
    const cwd = branch(EDIT);
    measure(cwd, rowOf('src/a.js', 98, 70));
    assert.equal((await judge(cwd)).status, 4);
    assert.equal((await judge(cwd, { COVERAGE_REFRESH: '1' })).status, 0);

    const rewritten = (file) =>
      envelopeOf(SOURCES.map((f) => rowOf(f, 98, f === file ? 70 : 98)));
    commit(cwd, 'chore: baseline-refresh: other row', {
      'baselines/coverage.json': rewritten('src/b.js'),
    });
    assert.equal((await judge(cwd)).status, 4, 'another row was rewritten');
    commit(cwd, 'chore: baseline-refresh: accept a.js', {
      'baselines/coverage.json': rewritten('src/a.js'),
    });
    assert.equal((await judge(cwd)).status, 0);
  });

  it('fails when the measured file is missing or the base cannot be resolved', async () => {
    const cwd = branch(EDIT);
    const missing = await judge(cwd);
    assert.equal(missing.status, 1);
    assert.match(missing.lines.join('\n'), /not reached/);
    measure(cwd);
    const noBase = await judge(cwd, { BASELINE_REF: 'origin/mian' });
    assert.equal(noBase.status, 3);
    assert.match(noBase.lines.join('\n'), /origin\/mian does not resolve/);
  });

  for (const argv of [[], ['--report-only']]) {
    it(`fails ${argv[0] ?? 'a bare run'} by name and leaves baselines/ unchanged`, async () => {
      const cwd = branch(EDIT);
      const baseline = path.join(cwd, 'baselines', 'coverage.json');
      const committed = fs.readFileSync(baseline, 'utf8');
      writeFiles(cwd, { 'coverage/tmp/1.json': '{}' });
      const written = [];
      const status = await runCoveragePipeline({
        argv,
        repoRoot: cwd,
        preflight: () => 0,
        cleanup: () => {},
        spawn: (_cmd, args) => {
          if (args.includes('report')) measure(cwd, rowOf('src/a.js', 98, 70));
          return { status: 0 };
        },
        writeErr: (line) => written.push(line),
      });
      assert.equal(status, 4);
      assert.match(written.join(''), /src\/a\.js: branches 98 → 70/);
      assert.match(
        written.join(''),
        argv.length === 0
          ? /The test suite passed; only/
          : /No test failed: .* Only the coverage verdict above is red/,
      );
      assert.equal(fs.readFileSync(baseline, 'utf8'), committed);
      assert.equal(runGit(cwd, 'status', '--porcelain'), '');
    });
  }
});
