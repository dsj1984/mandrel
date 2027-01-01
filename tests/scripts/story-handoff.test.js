// the story-worker's tail is one deterministic command. The
// engine runs base merge → preflight → credited run → seat → post-capture →
// push → held review, prints one envelope, hands fixable failures back as
// `fix-required` (exit 2) and blocks (exit 1) only on what the worker cannot
// change by editing the branch. Every seam is injected: no real git, suite or
// provider runs here.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCheckBaselines } from '../../.agents/scripts/check-baselines.js';
import { runCli as runBudgetCheck } from '../../.agents/scripts/check-context-budget.js';
import { runCli as runCyclomaticCheck } from '../../.agents/scripts/check-cyclomatic.js';
import { runCli as runDeadExportsCheck } from '../../.agents/scripts/check-dead-exports.js';
import {
  parseWrapperArgs,
  runEvidenceGate,
  splitOnDashDash,
} from '../../.agents/scripts/evidence-gate.js';
import { __resetForTests as forgetBaseReads } from '../../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { SeatRefusal } from '../../.agents/scripts/lib/baselines/seat-missing.js';
import { spawnStreamAsync } from '../../.agents/scripts/lib/child-exec.js';
import { createLockEventChannel } from '../../.agents/scripts/lib/close-lock-events.js';
import { applyChangedFileScope } from '../../.agents/scripts/lib/close-validation/commands.js';
import {
  buildDefaultGates,
  resolveCreditedDepositor,
} from '../../.agents/scripts/lib/close-validation/gates.js';
import { signalsFile } from '../../.agents/scripts/lib/config/temp-paths.js';
import { AGENTRC_SCHEMA } from '../../.agents/scripts/lib/config-settings-schema.js';
import { withFullSuiteLockAsync } from '../../.agents/scripts/lib/full-suite-lock.js';
import { syncBranchFromBase } from '../../.agents/scripts/lib/git/sync-from-base.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';
import { validateSignal } from '../../.agents/scripts/lib/observability/signal-validator.js';
import {
  checkedIdentity,
  readReadyHandoff,
} from '../../.agents/scripts/lib/orchestration/handoff-state.js';
import { LIGHT_RECEIPT_MARKER } from '../../.agents/scripts/lib/orchestration/light-suitability.js';
import { runBaseSyncPhase } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/base-sync.js';
import { runBranchCheckPhase } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/branch-check.js';
import { pushStoryBranch } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/push.js';
import { runStoryHandoff } from '../../.agents/scripts/lib/orchestration/story-handoff.js';
import { STANDALONE_RATCHETS } from '../../.agents/scripts/lib/standalone-ratchets.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  contentDigests,
  digestFor,
  hashCommandConfig,
  recordPass,
  shouldSkip,
} from '../../.agents/scripts/lib/validation-evidence.js';
import { runStoryHandoffCli } from '../../.agents/scripts/story-handoff.js';
import {
  copyGitRepo,
  installStrictCommitMsgHook,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../fixtures/git-fixture.js';

const CLI = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '.agents',
  'scripts',
  'story-handoff.js',
);

const STORY = 5518;
const HEAD = 'a'.repeat(40);
const SEATED_HEAD = 'b'.repeat(40);
const CAPTURE_SCRIPTS = { test: 'x', 'test:coverage': 'y' };

let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-story-handoff-');
});
afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const configFor = (overrides = {}) => ({
  project: { baseBranch: 'main', paths: { tempRoot } },
  ...overrides,
});

/**
 * A git double over a tiny mutable world: HEAD, the remote branch sha, and
 * whether the tree is dirty (the seat scripts dirty it). `lsRemoteFails` is
 * `true` (every read fails) or a predicate over the 0-based read index.
 */
function gitWorld({
  head = HEAD,
  remote = null,
  lsRemoteFails = false,
  branch = `story-${STORY}`,
  firstParent = [],
  ancestor = true,
  mergeBase = null,
  added = [],
  // Commit → { code, baselines }; an absent commit has content of its own.
  contents = {},
} = {}) {
  const world = {
    head,
    remote,
    dirty: [],
    calls: [],
    lsRemoteReads: 0,
    contents,
  };
  const contentOf = (sha) =>
    world.contents[sha] ?? { code: `code-${sha}`, baselines: 'rows' };
  const readFails =
    typeof lsRemoteFails === 'function' ? lsRemoteFails : () => lsRemoteFails;
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  world.git = (_cwd, ...args) => {
    world.calls.push(args);
    const [verb] = args;
    if (verb === 'branch') return ok(`${branch}\n`);
    if (verb === 'ls-tree') {
      const content = contentOf(args[2] === 'HEAD' ? world.head : args[2]);
      return ok(
        `040000 tree ${content.baselines}\tbaselines\n040000 tree ${content.code}\tsrc`,
      );
    }
    if (verb === 'rev-parse') return ok(`${world.head}\n`);
    if (verb === 'status') {
      // gitSpawn trims stdout, so the first ` M` line loses its space.
      return ok(
        world.dirty
          .map((p) => ` M ${p}`)
          .join('\n')
          .trim(),
      );
    }
    if (verb === 'ls-remote') {
      if (readFails(world.lsRemoteReads++)) {
        return { status: 128, stdout: '', stderr: 'Could not resolve host' };
      }
      return ok(world.remote ? `${world.remote}\trefs/heads/${branch}\n` : '');
    }
    if (verb === 'add') return ok();
    if (verb === 'diff' && args.includes('--diff-filter=A')) {
      return ok(added.join('\n'));
    }
    if (verb === 'rev-list') return ok(firstParent.join('\n'));
    if (verb === 'merge-base' && !args.includes('--is-ancestor')) {
      return mergeBase ? ok(`${mergeBase}\n`) : { status: 1, stdout: '' };
    }
    if (verb === 'merge-base') return { status: ancestor ? 0 : 1 };
    if (verb === 'commit') {
      const { code, baselines } = contentOf(world.head);
      const rowsOnly = world.dirty.every((p) => p.startsWith('baselines/'));
      world.contents[SEATED_HEAD] = rowsOnly
        ? { code, baselines: `${baselines}+seated` }
        : { code: `${code}+edited`, baselines };
      world.head = SEATED_HEAD;
      world.dirty = [];
      return ok();
    }
    return { status: 1, stdout: '', stderr: `unexpected git ${verb}` };
  };
  return world;
}

/**
 * A child-process double keyed on the script (or binary) each step spawns.
 * `outputs[key]` is `{ status, stdout }`, or an array answered per call;
 * the default is a clean pass.
 */
function commandKey(cmd, args) {
  if (cmd !== 'node') return cmd;
  const script = path.basename(args[0]);
  // A non-`test` evidence-gate deposit is keyed by its gate (`lint`, `format`).
  const at = args.indexOf('--gate');
  const gate = at === -1 ? null : args[at + 1];
  if (script === 'evidence-gate.js' && gate !== 'test') return gate;
  if (script === 'quality-preview.js' && args.includes('crap')) {
    return 'quality-preview.js --only crap';
  }
  if (script === 'check-baselines.js')
    return gate ? `${script} ${gate}` : script;
  return `${script}${args.includes('--production') ? ' --production' : ''}`;
}

/** Format is scoped out unless a test opts in; lint passes through. */
const scopeOutFormat = ({ gate }) =>
  gate.skip || gate.changedFileScope
    ? { gate, skip: true }
    : { gate, cmd: gate.cmd, args: gate.args, skip: false };

function commandDouble(world, outputs = {}) {
  const calls = [];
  const defaults = {
    lint: { status: 0, stdout: 'lint clean' },
    'quality-preview.js': { status: 0, stdout: 'preview clean' },
    'coverage-capture.js': {
      status: 0,
      stdout: '[coverage-capture] Wrote content-digest capture stamp.',
    },
    'evidence-gate.js': { status: 0, stdout: '[evidence-gate] ✓ test passed' },
    'update-crap-baseline.js': { status: 0, stdout: 'seated: 0' },
    'update-coverage-baseline.js': { status: 0, stdout: 'seated: 0' },
    git: { status: 0, stdout: '' },
  };
  const run = async (cmd, args, opts) => {
    const key = commandKey(cmd, args);
    const nth = calls.filter((c) => c.key === key).length;
    calls.push({ key, cmd, args, opts });
    const given = outputs[key];
    const out = (Array.isArray(given) ? given[nth] : given) ??
      defaults[key] ?? { status: 0, stdout: '' };
    if (key === 'git' && out.status === 0 && !out.keepRemote) {
      world.remote = world.head;
    }
    if (/seated: [1-9]/.test(out.stdout ?? '')) {
      world.dirty = ['baselines/crap.json'];
    }
    return { status: out.status, stdout: out.stdout ?? '', stderr: '' };
  };
  run.calls = calls;
  return run;
}

function harness({
  world = gitWorld(),
  outputs,
  scripts = CAPTURE_SCRIPTS,
  sync = { synced: true, kind: 'merge-commit', changedPaths: ['x.js'] },
  heldDeposit = null,
  deposit = {
    halted: false,
    severity: { critical: 0, high: 0, medium: 1, suggestion: 2 },
  },
  config = configFor(),
  cwd = '/work',
  // `null` is an unreadable change set: no incremental skip is predicted.
  changed = null,
  // The review history the round cap counts; never the shared temp tree.
  history = { runs: [], overridden: [] },
  contract = { acceptance: ['AC-1 holds'], verify: [] },
} = {}) {
  const runCommand = commandDouble(world, outputs);
  const blocks = [];
  const reviews = [];
  const frictions = [];
  const deps = {
    emitFriction: async (record) => {
      frictions.push(record);
      return true;
    },
    git: world.git,
    runCommand,
    syncFromBase: async () => sync,
    probeReview: () => ({ deposit: heldDeposit }),
    computeReview: async (input) => {
      reviews.push(input);
      return { written: true, path: '/tmp/story-review.json', deposit };
    },
    readPackageScriptsFn: () => scripts,
    readReviewHistoryFn: () => history,
    getChangedFilesFn: () => changed,
    block: async (args) => {
      blocks.push(args);
    },
    logDir: path.join(tempRoot, 'orchestration'),
    // The transient-failure backoff: no test waits on a real one.
    retrySleep: async () => {},
    now: () => 0,
    evidenceCwd: tempRoot,
    scopeGate: scopeOutFormat,
    presentBaselines: [],
    // No test reads a real Story body or screen: neither asks for anything.
    readContract: async () => contract,
    resolveAppCheck: () => ({ required: false, reason: 'no verify skill' }),
    // No test reads a real branch: the scan finds nothing unless a test says so.
    scanTestWeakening: () => ({ findings: [], declared: [], scanned: [] }),
  };
  const run = () => runStoryHandoff({ storyId: STORY, cwd, config }, deps);
  return {
    run,
    runCommand,
    blocks,
    reviews,
    frictions,
    world,
    deps,
  };
}

const statePathOf = () =>
  path.join(tempRoot, 'orchestration', `story-handoff-${STORY}.json`);
const readRecord = () => JSON.parse(readFileSync(statePathOf(), 'utf8'));
/** The state file's record of `key`'s last pass, `undefined` when none. */
const resultFor = (key) => readRecord().state.results[key];
/** What `gate` reads of the commit `sha` in `world`. */
const digestAt = (world, sha, gate) =>
  digestFor(gate, contentDigests('/work', world.git, sha));
const npmRun = (script) =>
  hashCommandConfig({ cmd: 'npm', args: ['run', script], cwd: '/work' });
/** Would a push hook that replays `gate` at `sha` skip it? */
const hookSkips = (world, sha, gate) =>
  shouldSkip(
    {
      storyId: STORY,
      gateName: gate,
      digest: digestAt(world, sha, gate),
      configHash: npmRun(gate),
    },
    { cwd: tempRoot, standalone: true },
  ).skip;

const stepNames = (envelope) => envelope.steps.map((s) => s.name);
/** The step the envelope stopped on; a started review may trail it. */
const stopStep = (envelope) =>
  envelope.steps.findLast((s) => s.name === envelope.failedStep);
const reviewStep = (envelope) =>
  envelope.steps.find((s) => s.name === 'review');
const spawned = (runCommand) => runCommand.calls.map((c) => c.key);

describe('story-handoff — the happy path (AC-1)', () => {
  test('runs every step in order and settles ready with the pushed head and tally', async () => {
    const h = harness();
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(stepNames(envelope), [
      'base-merge',
      'seat-static',
      'preflight',
      'bank-lower-baselines',
      'credited-run',
      'seat',
      'post-capture',
      'push',
      'review',
    ]);
    assert.equal(envelope.headSha, HEAD);
    assert.equal(h.world.remote, HEAD, 'the pushed ref equals HEAD');
    assert.deepEqual(envelope.review, {
      critical: 0,
      high: 0,
      medium: 1,
      suggestion: 2,
    });
    assert.deepEqual(spawned(h.runCommand), [
      'typecheck',
      'lint',
      'quality-preview.js',
      'coverage-capture.js',
      'update-crap-baseline.js',
      'quality-preview.js --only crap',
      'check-baselines.js',
      'git',
    ]);
    assert.equal(h.reviews.length, 1, 'the held review is computed once');
    assert.equal(h.blocks.length, 0);
  });

  test('the preflight scores against origin/<base> and the capture runs in the worktree', async () => {
    const h = harness();
    await h.run();
    const preview = h.runCommand.calls.find(
      (c) => c.key === 'quality-preview.js',
    );
    assert.deepEqual(preview.args.slice(1), [
      '--changed-since',
      'origin/main',
      '--crap-floor',
    ]);
    const capture = h.runCommand.calls.find(
      (c) => c.key === 'coverage-capture.js',
    );
    assert.deepEqual(capture.args.slice(1), ['--cwd', '/work']);
  });

  test('seated rows are committed as a baseline-refresh and the capture credit survives the seat commit', async () => {
    const h = harness({
      outputs: {
        'update-crap-baseline.js': { status: 0, stdout: 'seated: 3' },
      },
    });
    const { envelope } = await h.run();
    const add = h.world.calls.find((c) => c[0] === 'add');
    assert.deepEqual(add, ['add', '--', 'baselines/crap.json']);
    const commit = h.world.calls.find((c) => c[0] === 'commit');
    assert.match(
      commit.join(' '),
      /chore\(baselines\): baseline-refresh: seat rows for new methods \(refs #5518\)/,
    );
    assert.equal(envelope.headSha, SEATED_HEAD);
    assert.equal(envelope.status, 'ready');
  });

  test('a failed seat commit is fix-required with its git output as evidence', async () => {
    const h = harness({
      outputs: {
        'update-crap-baseline.js': { status: 0, stdout: 'seated: 1' },
      },
    });
    const git = h.world.git;
    h.deps.git = (cwd, ...args) =>
      args[0] === 'commit'
        ? { status: 1, stdout: '', stderr: 'hook rejected' }
        : git(cwd, ...args);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'seat');
    assert.match(stopStep(envelope).detail, /hook rejected/);
    assert.equal(readFileSync(envelope.evidencePath, 'utf8'), 'hook rejected');
  });

  test('on the evidence-gate path the seat runs before the suite so its commit cannot void the tree-keyed credit', async () => {
    const h = harness({ scripts: { test: 'x' } });
    const { envelope } = await h.run();
    assert.deepEqual(stepNames(envelope).slice(4, 6), ['seat', 'credited-run']);
    const gate = h.runCommand.calls.find((c) => c.key === 'evidence-gate.js');
    assert.deepEqual(gate.args.slice(1), [
      '--standalone',
      '--scope-id',
      '5518',
      '--gate',
      'test',
      '--worktree',
      '/work',
      '--',
      'npm',
      'test',
    ]);
  });

  test('the evidence-gate run wraps project.commands.test, close test gate argv (#5582)', async () => {
    const h = harness({
      scripts: { test: 'x' },
      config: configFor({
        project: {
          baseBranch: 'main',
          paths: { tempRoot },
          commands: { test: 'python3 scripts/validation.py' },
        },
      }),
    });
    await h.run();
    const gate = h.runCommand.calls.find((c) => c.key === 'evidence-gate.js');
    assert.deepEqual(gate.args.slice(-3), [
      '--',
      'python3',
      'scripts/validation.py',
    ]);
  });
});

describe('story-handoff — children resolve config from the worktree (#5729)', () => {
  const CRAP_UPDATER = path.join(path.dirname(CLI), 'update-crap-baseline.js');

  /** A stale parent value — the main checkout's config root. */
  const staleEnv = () => ({ ...process.env, AP_AGENTRC_CWD: '/main-checkout' });

  test('AC-1: the seat and every other child get AP_AGENTRC_CWD = the worktree, overriding the inherited value', async () => {
    const h = harness({ cwd: '/work' });
    h.deps.env = staleEnv();
    await h.run();
    const seat = h.runCommand.calls.find(
      (c) => c.key === 'update-crap-baseline.js',
    );
    assert.equal(seat.opts.env.AP_AGENTRC_CWD, '/work');
    assert.equal(seat.opts.cwd, '/work');
    const credited = h.runCommand.calls.find(
      (c) => c.key === 'coverage-capture.js',
    );
    assert.equal(credited.opts.env.AP_AGENTRC_CWD, '/work');
    for (const call of h.runCommand.calls) {
      assert.equal(call.opts.env.AP_AGENTRC_CWD, '/work', call.key);
    }
  });

  test('AC-3: update-crap-baseline.js run with the seat env resolves the worktree crap.coveragePath', async () => {
    const worktree = path.join(tempRoot, 'wt-config');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      path.join(worktree, '.agentrc.json'),
      JSON.stringify({
        project: {
          baseBranch: 'main',
          paths: {
            agentRoot: '.agents',
            docsRoot: 'docs',
            tempRoot: path.join(worktree, 'tmp'),
          },
        },
        delivery: {
          quality: {
            gates: {
              crap: {
                coveragePath: 'worktree-cov/coverage-final.json',
                targetDirs: ['src'],
              },
            },
          },
        },
      }),
    );
    const h = harness({ cwd: worktree });
    h.deps.env = staleEnv();
    await h.run();
    const seat = h.runCommand.calls.find(
      (c) => c.key === 'update-crap-baseline.js',
    );
    // The refresh mode logs its coverage source, then refuses on the
    // missing artifact — nothing is written.
    const child = spawnSync(process.execPath, [CRAP_UPDATER], {
      cwd: seat.opts.cwd,
      env: seat.opts.env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const output = `${child.stdout}${child.stderr}`;
    assert.match(
      output,
      /Coverage source: worktree-cov\/coverage-final\.json/,
      output,
    );
  });
});

describe('story-handoff — the preflight runs the standalone ratchets (#5528)', () => {
  const RATCHET_BASELINES = {
    'check-dead-exports.js': 'dead-exports.json',
    'check-dead-exports.js --production': 'dead-exports-production.json',
    'check-arch-cycles.js': 'arch-cycles.json',
    'check-cyclomatic.js': 'cyclomatic.json',
  };

  function seededWorktree(keys = Object.keys(RATCHET_BASELINES)) {
    const cwd = path.join(tempRoot, 'wt');
    mkdirSync(path.join(cwd, 'baselines'), { recursive: true });
    for (const key of keys) {
      writeFileSync(
        path.join(cwd, 'baselines', RATCHET_BASELINES[key]),
        '{}',
        'utf8',
      );
    }
    return cwd;
  }

  const ratchetCalls = (runCommand) =>
    spawned(runCommand).filter((k) => k in RATCHET_BASELINES);

  test('every seeded ratchet runs in the worktree after lint and quality-preview', async () => {
    const h = harness({ cwd: seededWorktree() });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.deepEqual(spawned(h.runCommand).slice(0, 7), [
      'typecheck',
      'lint',
      'quality-preview.js',
      ...Object.keys(RATCHET_BASELINES),
    ]);
    const preflight = envelope.steps.find((st) => st.name === 'preflight');
    assert.match(preflight.detail, /dead-exports-production/);
  });

  test('a test-only export ends fix-required at preflight with the production evidence, before the suite or the push (AC-1)', async () => {
    const h = harness({
      cwd: seededWorktree(),
      outputs: {
        'check-dead-exports.js --production': {
          status: 1,
          stdout:
            '+ lib/x.js: onlyForTests\n[dead-exports:production] added=1 removed=0 (gate fail)',
        },
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.match(envelope.evidencePath, /preflight-dead-exports-production/);
    assert.match(stopStep(envelope).detail, /lib\/x\.js: onlyForTests/);
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('coverage-capture.js'), 'no credited run');
    assert.ok(!keys.includes('git'), 'no push');
  });

  const failing = [
    [
      'an added import cycle',
      'check-arch-cycles.js',
      '+ a.js -> b.js -> a.js\n[arch-cycles] added=1 removed=0 (gate fail)',
      /arch-cycles ratchet finding: \+ a\.js -> b\.js -> a\.js/,
    ],
    [
      'a worsened over-ceiling function',
      'check-cyclomatic.js',
      '! lib/y.js: worst function c=20 (recorded 14)\n[cyclomatic] ceiling=12 added=0 worsened=1 improved=0 removed=0 (gate fail)',
      /cyclomatic ratchet finding: ! lib\/y\.js/,
    ],
  ];
  for (const [label, key, stdout, detail] of failing) {
    test(`${label} is fix-required at preflight with that ratchet's evidence (AC-2)`, async () => {
      const h = harness({
        cwd: seededWorktree(),
        outputs: { [key]: { status: 1, stdout } },
      });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.equal(envelope.failedStep, 'preflight');
      assert.ok(envelope.evidencePath, 'names the evidence log');
      assert.match(stopStep(envelope).detail, detail);
    });
  }

  test('a `(gate fail)` line is a finding even on exit 0', async () => {
    const h = harness({
      cwd: seededWorktree(),
      outputs: {
        'check-dead-exports.js': {
          status: 0,
          stdout: '[dead-exports] added=1 removed=0 (gate fail)',
        },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.failedStep, 'preflight');
  });

  test('a ratchet whose baseline is absent is not run (AC-3)', async () => {
    const h = harness({ cwd: seededWorktree(['check-cyclomatic.js']) });
    await h.run();
    assert.deepEqual(ratchetCalls(h.runCommand), ['check-cyclomatic.js']);
    const bare = harness();
    await bare.run();
    assert.deepEqual(ratchetCalls(bare.runCommand), []);
  });

  test('a clean branch reaches ready and an unchanged HEAD skips the ratchets on re-run (AC-3)', async () => {
    const h = harness({
      cwd: seededWorktree(),
      sync: { synced: true, kind: 'noop-already-current' },
    });
    const first = await h.run();
    assert.equal(first.envelope.status, 'ready');
    h.runCommand.calls.length = 0;
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.steps[0].outcome, 'skipped');
    assert.deepEqual(ratchetCalls(h.runCommand), []);
  });
});

describe('story-handoff — ratchets covered by a whole-tree lint (Story #5964)', () => {
  const RATCHET_KEYS = {
    'check-dead-exports.js': 'dead-exports',
    'check-dead-exports.js --production': 'dead-exports-production',
    'check-arch-cycles.js': 'arch-cycles',
    'check-cyclomatic.js': 'cyclomatic',
  };
  const COVERED = ['dead-exports', 'dead-exports-production', 'cyclomatic'];

  /** Every standalone ratchet's baseline committed in a fresh worktree. */
  function allBaselines() {
    const cwd = path.join(tempRoot, 'wt');
    for (const r of STANDALONE_RATCHETS) {
      mkdirSync(path.dirname(path.join(cwd, r.baseline)), { recursive: true });
      writeFileSync(path.join(cwd, r.baseline), '{}', 'utf8');
    }
    return cwd;
  }

  /** A harness whose config lists `coveredByLint`, recording progress lines. */
  function coveredHarness(coveredByLint = COVERED, opts = {}) {
    return ratchetsHarness({ coveredByLint }, opts);
  }

  function ratchetsHarness(ratchets, opts = {}) {
    const h = harness({
      cwd: allBaselines(),
      config: configFor({ delivery: { quality: { ratchets } } }),
      ...opts,
    });
    h.lines = [];
    h.deps.progress = (_tag, msg) => h.lines.push(msg);
    return h;
  }

  const ratchetCalls = (runCommand) =>
    spawned(runCommand).filter((k) => k in RATCHET_KEYS);
  const coveredLines = (h) =>
    h.lines.filter((m) =>
      / covered by lint \(delivery\.quality\.ratchets\.coveredByLint\)$/.test(
        m,
      ),
    );

  test('AC-4/AC-8: a clean whole-tree lint skips the covered ratchets, runs the rest and reaches ready', async () => {
    const h = coveredHarness();
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(ratchetCalls(h.runCommand), ['check-arch-cycles.js']);
    assert.deepEqual(
      coveredLines(h),
      COVERED.map(
        (k) =>
          `⏭ ${k} covered by lint (delivery.quality.ratchets.coveredByLint)`,
      ),
    );
    const preflight = envelope.steps.find((st) => st.name === 'preflight');
    assert.match(
      preflight.detail,
      /arch-cycles clean; covered by lint: dead-exports, dead-exports-production, cyclomatic$/,
    );
    assert.doesNotMatch(preflight.detail.split(';')[0], /cyclomatic/);
  });

  test('AC-5: a lint credited from fresh evidence covers the ratchets the same way', async () => {
    const h = coveredHarness(COVERED, {
      outputs: {
        lint: { status: 0, stdout: '[evidence-gate] ⏭ lint skipped (fresh)' },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(ratchetCalls(h.runCommand), ['check-arch-cycles.js']);
    assert.equal(coveredLines(h).length, 3);
  });

  test('AC-6: a scoped-out lint covers nothing', async () => {
    const scopedOut = coveredHarness();
    scopedOut.deps.scopeGate = ({ gate }) =>
      gate.name === 'lint' || gate.skip || gate.changedFileScope
        ? { gate, skip: true }
        : { gate, cmd: gate.cmd, args: gate.args, skip: false };
    await scopedOut.run();
    assert.ok(!spawned(scopedOut.runCommand).includes('lint'));
    assert.deepEqual(
      ratchetCalls(scopedOut.runCommand),
      Object.keys(RATCHET_KEYS),
    );
  });

  test('AC-6: a lint narrowed to changed files covers nothing', async () => {
    const narrowed = coveredHarness();
    narrowed.deps.scopeGate = ({ gate }) =>
      gate.skip || gate.changedFileScope
        ? { gate, skip: true }
        : {
            gate,
            cmd: gate.cmd,
            args: gate.name === 'lint' ? [...gate.args, 'a.js'] : gate.args,
            skip: false,
          };
    await narrowed.run();
    assert.deepEqual(
      ratchetCalls(narrowed.runCommand),
      Object.keys(RATCHET_KEYS),
    );
    assert.equal(coveredLines(narrowed).length, 0);
  });

  test('AC-7: a failing lint is fix-required with its evidence and no covered ratchet spawns', async () => {
    const h = coveredHarness(COVERED, {
      outputs: {
        lint: { status: 1, stdout: 'lib/x.js: onlyForTests is unused' },
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.match(envelope.evidencePath, /preflight-lint/);
    assert.match(stopStep(envelope).detail, /^lint finding/);
    assert.deepEqual(ratchetCalls(h.runCommand), ['check-arch-cycles.js']);
    assert.equal(coveredLines(h).length, 0);
  });

  test('AC-3: listing every key the schema accepts covers every ratchet the preflight can run', async () => {
    const accepted =
      AGENTRC_SCHEMA.properties.delivery.properties.quality.properties.ratchets
        .properties.coveredByLint.items.enum;
    const h = coveredHarness([...accepted]);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(ratchetCalls(h.runCommand), []);
    assert.equal(coveredLines(h).length, STANDALONE_RATCHETS.length);
  });

  const ciLines = (h) =>
    h.lines.filter((m) =>
      / covered by CI \(delivery\.quality\.ratchets\.coveredByCi\)$/.test(m),
    );
  const CI = ['dead-exports', 'arch-cycles'];

  test('coveredByCi AC-1/AC-2: listed ratchets never spawn, each prints one line and the summary names them apart', async () => {
    const h = ratchetsHarness({ coveredByCi: CI });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(ratchetCalls(h.runCommand), [
      'check-dead-exports.js --production',
      'check-cyclomatic.js',
    ]);
    assert.deepEqual(
      ciLines(h),
      CI.map(
        (k) => `⏭ ${k} covered by CI (delivery.quality.ratchets.coveredByCi)`,
      ),
    );
    const preflight = envelope.steps.find((st) => st.name === 'preflight');
    assert.match(
      preflight.detail,
      /; covered by CI: dead-exports, arch-cycles$/,
    );
    assert.doesNotMatch(preflight.detail.split(';')[0], /arch-cycles/);
  });

  test("coveredByCi AC-1: the skip holds whatever this pass's lint did", async () => {
    const h = ratchetsHarness(
      { coveredByCi: CI },
      { outputs: { lint: { status: 1, stdout: 'lib/x.js: unused' } } },
    );
    const { exitCode } = await h.run();
    assert.equal(exitCode, 2);
    for (const call of ['check-dead-exports.js', 'check-arch-cycles.js']) {
      assert.ok(!ratchetCalls(h.runCommand).includes(call));
    }
    assert.equal(ciLines(h).length, CI.length);
  });

  for (const [label, ratchets] of [
    ['unset', {}],
    ['empty', { coveredByCi: [] }],
  ]) {
    test(`coveredByCi AC-3: ${label} runs every seeded ratchet`, async () => {
      const h = ratchetsHarness(ratchets);
      await h.run();
      assert.deepEqual(ratchetCalls(h.runCommand), Object.keys(RATCHET_KEYS));
      assert.equal(ciLines(h).length, 0);
    });
  }

  test('coveredByCi AC-3: a key in both lists is skipped as CI-covered', async () => {
    const both = ratchetsHarness({
      coveredByLint: COVERED,
      coveredByCi: ['cyclomatic'],
    });
    const { envelope } = await both.run();
    assert.deepEqual(ratchetCalls(both.runCommand), ['check-arch-cycles.js']);
    assert.deepEqual(ciLines(both), [
      '⏭ cyclomatic covered by CI (delivery.quality.ratchets.coveredByCi)',
    ]);
    assert.equal(coveredLines(both).length, 2);
    const preflight = envelope.steps.find((st) => st.name === 'preflight');
    assert.match(
      preflight.detail,
      /; covered by lint: dead-exports, dead-exports-production; covered by CI: cyclomatic$/,
    );
  });
});

describe('story-handoff — one depositor predicate (AC-2)', () => {
  test('coverage or CRAP on + the capture script → coverage capture; anything else → the evidence-gate test run', async () => {
    const gatesOff = (gates) => configFor({ delivery: { quality: { gates } } });
    const crapOff = gatesOff({ crap: { enabled: false } });
    const bothOff = gatesOff({
      crap: { enabled: false },
      coverage: { enabled: false },
    });
    for (const [scripts, config, depositor, script] of [
      [CAPTURE_SCRIPTS, configFor(), 'coverage-capture', 'coverage-capture.js'],
      [{ test: 'x' }, configFor(), 'test', 'evidence-gate.js'],
      [CAPTURE_SCRIPTS, crapOff, 'coverage-capture', 'coverage-capture.js'],
      [CAPTURE_SCRIPTS, bothOff, 'test', 'evidence-gate.js'],
    ]) {
      const h = harness({ scripts, config });
      const { envelope } = await h.run();
      assert.equal(envelope.depositor, depositor);
      assert.ok(spawned(h.runCommand).includes(script));
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
    }
  });

  test('close registers the gate that credits the same depositor', () => {
    const names = (config, scripts) =>
      buildDefaultGates({ config, packageScripts: scripts }).map((g) => g.name);
    assert.ok(names({}, CAPTURE_SCRIPTS).includes('coverage-capture'));
    assert.ok(!names({}, CAPTURE_SCRIPTS).includes('test'));
    assert.ok(names({}, { test: 'x' }).includes('test'));
    assert.ok(!names({}, { test: 'x' }).includes('coverage-capture'));
  });
});

describe('story-handoff — a predicted incremental skip is never the depositor', () => {
  // Default `crap.targetDirs` is `['src']`; none of these sit under it.
  const OUTSIDE_TARGETS = ['site/index.tsx', 'docs/decisions.md'];

  test('a diff with no file under crap.targetDirs deposits via the evidence-gate test run', async () => {
    const h = harness({ changed: OUTSIDE_TARGETS });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.depositor, 'test');
    assert.ok(spawned(h.runCommand).includes('evidence-gate.js'));
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
    const step = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(step.outcome, 'ran');
  });

  test('close and the handoff resolve the same depositor from the one predicate', async () => {
    for (const [changed, expected] of [
      [OUTSIDE_TARGETS, 'test'],
      [['src/app.js', ...OUTSIDE_TARGETS], 'coverage-capture'],
    ]) {
      const getChangedFilesImpl = () => changed;
      const predicate = resolveCreditedDepositor({
        config: configFor(),
        scripts: CAPTURE_SCRIPTS,
        cwd: '/work',
        baseBranch: 'main',
        getChangedFilesImpl,
      });
      assert.equal(predicate.depositor, expected);
      assert.equal(predicate.skipBranch, expected === 'test');
      const gates = buildDefaultGates({
        config: configFor(),
        packageScripts: CAPTURE_SCRIPTS,
        cwd: '/work',
        baseBranch: 'main',
        getChangedFilesImpl,
        presentBaselines: [],
      });
      const capture = gates.find((g) => g.name === 'coverage-capture');
      const closeDepositor =
        gates.some((g) => g.name === 'test') && capture?.skip
          ? 'test'
          : 'coverage-capture';
      assert.equal(closeDepositor, expected);
      const h = harness({ changed });
      const { envelope } = await h.run();
      assert.equal(envelope.depositor, expected);
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
    }
  });

  test('a capture that printed only a no-change skip is fix-required, not credit', async () => {
    for (const stdout of [
      '[coverage-capture] Affected mode: no changed files under [src] vs main — skipping capture.',
      '[coverage-capture] No changed files under [src] — skipping capture.',
    ]) {
      const h = harness({
        outputs: { 'coverage-capture.js': { status: 0, stdout } },
      });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2, stdout);
      assert.equal(envelope.failedStep, 'credited-run');
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
    }
  });
});

describe('story-handoff — the skip-branch scoped `test` deposit (Story #5961)', () => {
  const MERGE_BASE = '7'.repeat(40);
  const TEST_CHANGED = 'pnpm vitest run --changed $MANDREL_CHANGED_SINCE';
  const DOCS_ONLY = ['docs/decisions.md'];
  const scopedConfig = (testChanged = TEST_CHANGED, coverage = undefined) =>
    configFor({
      project: {
        baseBranch: 'main',
        paths: { tempRoot },
        commands: { test: 'npm test', testChanged },
      },
      ...(coverage ? { delivery: { quality: { gates: { coverage } } } } : {}),
    });
  const testRun = (h) =>
    h.runCommand.calls.find(
      (c) => c.key === 'evidence-gate.js' && c.args.includes('test'),
    );

  test('AC-1: spawns testChanged --changed-since the merge-base and names it in the step', async () => {
    const h = harness({
      changed: DOCS_ONLY,
      config: scopedConfig(),
      world: gitWorld({ mergeBase: MERGE_BASE }),
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.depositor, 'test');
    const { args } = testRun(h);
    const tail = args.slice(args.indexOf('--changed-since'));
    assert.deepEqual(tail, [
      '--changed-since',
      MERGE_BASE,
      '--',
      'pnpm',
      'vitest',
      'run',
      '--changed',
      '$MANDREL_CHANGED_SINCE',
    ]);
    const step = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(step.outcome, 'ran');
    assert.match(
      step.detail,
      new RegExp(`testChanged since ${MERGE_BASE.slice(0, 12)}`),
    );
    assert.ok(
      h.world.calls.some((a) => a.join(' ') === 'merge-base origin/main HEAD'),
    );
  });

  test('AC-4: an unset testChanged or an unreadable merge-base runs the full suite, naming why', async () => {
    for (const [config, world, reason] of [
      [
        scopedConfig(null),
        gitWorld({ mergeBase: MERGE_BASE }),
        /no `project\.commands\.testChanged`/,
      ],
      [scopedConfig(), gitWorld(), /merge-base unreadable/],
    ]) {
      const h = harness({ changed: DOCS_ONLY, config, world });
      const lines = [];
      h.deps.progress = (tag, msg) => lines.push({ tag, msg });
      const { envelope } = await h.run();
      const { args } = testRun(h);
      assert.ok(!args.includes('--changed-since'));
      assert.deepEqual(args.slice(args.indexOf('--') + 1), ['npm', 'test']);
      const step = envelope.steps.find((s) => s.name === 'credited-run');
      assert.match(step.detail, reason);
      assert.ok(lines.some((l) => reason.test(l.msg)));
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
    }
  });

  test('AC-5: an inactive capture keeps the full suite and an app Story the capture, whatever testChanged says', async () => {
    const inactive = harness({
      changed: DOCS_ONLY,
      scripts: { test: 'x' },
      config: scopedConfig(),
      world: gitWorld({ mergeBase: MERGE_BASE }),
    });
    await inactive.run();
    assert.ok(!testRun(inactive).args.includes('--changed-since'));
    rmSync(path.join(tempRoot, 'orchestration'), {
      recursive: true,
      force: true,
    });
    const app = harness({
      changed: ['src/app.js'],
      config: scopedConfig(),
      world: gitWorld({ mergeBase: MERGE_BASE }),
    });
    const { envelope } = await app.run();
    assert.equal(envelope.depositor, 'coverage-capture');
    assert.equal(testRun(app), undefined);
  });

  test('AC-8: a test depositor exit 76 defers under defer-to-ci, blocks under block, and 124 is a timeout', async () => {
    const over = { 'evidence-gate.js': { status: 76, stdout: '' } };
    const defer = harness({
      changed: DOCS_ONLY,
      config: scopedConfig(TEST_CHANGED, { onOverBudget: 'defer-to-ci' }),
      world: gitWorld({ mergeBase: MERGE_BASE }),
      outputs: over,
    });
    const deferred = await defer.run();
    assert.equal(deferred.exitCode, 0);
    assert.equal(deferred.envelope.status, 'ready');
    assert.deepEqual(deferred.envelope.coverage, {
      status: 'deferred',
      reason: 'over-budget',
      policy: 'defer-to-ci',
    });
    const step = deferred.envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(step.outcome, 'deferred');
    rmSync(path.join(tempRoot, 'orchestration'), {
      recursive: true,
      force: true,
    });

    const block = harness({
      changed: DOCS_ONLY,
      config: scopedConfig(),
      world: gitWorld({ mergeBase: MERGE_BASE }),
      outputs: over,
    });
    const blocked = await block.run();
    assert.equal(blocked.exitCode, 1);
    assert.equal(blocked.envelope.status, 'blocked');
    assert.match(blocked.envelope.reason, /onOverBudget/);
    assert.doesNotMatch(blocked.envelope.reason, /capture script/);
    rmSync(path.join(tempRoot, 'orchestration'), {
      recursive: true,
      force: true,
    });

    for (const coverage of [{ onOverBudget: 'defer-to-ci' }, undefined]) {
      const h = harness({
        changed: DOCS_ONLY,
        config: scopedConfig(TEST_CHANGED, coverage),
        world: gitWorld({ mergeBase: MERGE_BASE }),
        outputs: { 'evidence-gate.js': { status: 124, stdout: '' } },
      });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.match(stopStep(envelope).detail, /timed out/);
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
    }
  });
});

describe('story-handoff — idempotent re-run (AC-3)', () => {
  test('an unchanged tree runs no suite, seats nothing, pushes nothing, recomputes no review, and is still ready', async () => {
    const h = harness({ sync: { synced: true, kind: 'noop-already-current' } });
    await h.run();
    h.runCommand.calls.length = 0;
    h.reviews.length = 0;
    h.deps.probeReview = () => ({
      deposit: { halted: false, severity: { critical: 0 } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(spawned(h.runCommand), [], 'nothing is spawned');
    assert.equal(h.reviews.length, 0);
    assert.ok(envelope.steps.every((s) => s.outcome === 'skipped'));
  });

  test('a truncated state file is reported through progress and every step re-runs', async () => {
    const h = harness();
    const statePath = path.join(
      tempRoot,
      'orchestration',
      `story-handoff-${STORY}.json`,
    );
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, '{"state":{"creditHead":"');
    const lines = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    const warning = lines.find((l) => l.tag === 'STATE');
    assert.ok(warning, 'the corrupt state file is reported');
    assert.match(warning.msg, /ignoring corrupt .*story-handoff-5518\.json/);
    assert.ok(
      spawned(h.runCommand).includes('coverage-capture.js'),
      'no prior credit is trusted: the credited run spawns',
    );
    assert.equal(envelope.status, 'ready');
    // The run rewrites the state atomically: it parses again afterwards.
    assert.equal(
      JSON.parse(readFileSync(statePath, 'utf8')).envelope.status,
      'ready',
    );
  });

  test('a fresh capture stamp is judged by its signal, not the exit code', async () => {
    const h = harness({
      outputs: {
        'coverage-capture.js': {
          status: 0,
          stdout: '[coverage-capture] Coverage is fresh — skipping capture.',
        },
      },
    });
    const { envelope } = await h.run();
    const step = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(step.outcome, 'skipped');
  });

  test('exit 0 with no credit signal deposits nothing and is fix-required', async () => {
    const h = harness({
      outputs: { 'coverage-capture.js': { status: 0, stdout: 'silence' } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'credited-run');
  });
});

describe('story-handoff — fix-required hands the failure back (AC-4)', () => {
  const cases = [
    ['a lint finding', { outputs: { lint: { status: 1 } } }, 'preflight'],
    [
      'a quality-preview finding',
      { outputs: { 'quality-preview.js': { status: 1 } } },
      'preflight',
    ],
    [
      'a red suite',
      { outputs: { 'coverage-capture.js': { status: 1 } } },
      'credited-run',
      /red suite/,
    ],
    [
      'a suite deferred by the full-suite lock',
      { outputs: { 'coverage-capture.js': { status: 75 } } },
      'credited-run',
      /deferred/,
    ],
    [
      'a suite timeout',
      { outputs: { 'coverage-capture.js': { status: 124 } } },
      'credited-run',
      /timed out/,
    ],
    [
      'a seat refusal',
      { outputs: { 'update-crap-baseline.js': { status: 1 } } },
      'seat',
    ],
    ...['fetch first', 'non-fast-forward'].map((why) => [
      `a ${why} push rejection`,
      {
        outputs: {
          git: {
            status: 1,
            stdout: ` ! [rejected]        story-5518 -> story-5518 (${why})`,
          },
        },
      },
      'push',
      /git fetch origin story-\d+, git merge origin\/story-\d+/,
    ]),
    [
      'a failing pre-push hook',
      {
        outputs: {
          git: { status: 1, stdout: 'husky - pre-push script failed' },
        },
      },
      'push',
    ],
  ];
  for (const [label, opts, failedStep, detail] of cases) {
    test(`${label} → fix-required, exit 2, evidence path, labels untouched`, async () => {
      const h = harness(opts);
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.equal(envelope.status, 'fix-required');
      assert.equal(envelope.failedStep, failedStep);
      assert.ok(envelope.evidencePath, 'names the evidence log');
      if (detail) {
        assert.match(stopStep(envelope).detail, detail);
      }
      assert.equal(h.blocks.length, 0, 'no label is written');
    });
  }

  test('a non-ratchet preflight finding quotes its failure rows and keeps the evidence path (#5968 AC-1)', async () => {
    const h = harness({
      outputs: {
        lint: {
          status: 1,
          stdout:
            'src/a.js:3:1 lint/style/useConst ━━━━━━\nFound 1 error.\n[run-lint] ✗ biome exited 1',
        },
        'quality-preview.js': {
          status: 1,
          stdout:
            '| file | worst CRAP delta | n |\n| --- | --- | --- |\n| src/a.js | +4.00 | 0 |',
        },
      },
    });
    const { envelope } = await h.run();
    const [lint, preview] = stopStep(envelope).findings;
    assert.equal(
      lint.detail,
      'lint finding: src/a.js:3:1 lint/style/useConst; Found 1 error.; ✗ biome exited 1 — fix and commit, then re-run',
    );
    assert.ok(lint.evidencePath);
    assert.equal(
      preview.detail,
      'quality-preview finding: | src/a.js | +4.00 | 0 | — fix and commit, then re-run',
    );
  });

  test('a non-ratchet preflight finding with no parsed row keeps the fixed text (#5968 AC-1)', async () => {
    const h = harness({ outputs: { lint: { status: 1, stdout: 'boom' } } });
    const { envelope } = await h.run();
    assert.equal(
      stopStep(envelope).detail,
      'lint finding — fix and commit, then re-run',
    );
  });

  test('a lint finding on a change set that adds files names the seat-downgrade contract', async () => {
    const h = harness({
      world: gitWorld({ added: ['src/new.js'] }),
      outputs: { lint: { status: 1, stdout: 'boom' } },
    });
    const { envelope } = await h.run();
    const { detail } = stopStep(envelope);
    assert.match(
      detail,
      /^lint finding — fix and commit, then re-run\n {2}hint:/,
    );
    assert.match(detail, /MANDREL_HANDOFF_STEP=preflight/);
    assert.match(detail, /delivery\.handoff\.postSeatChecks/);
    const diff = h.world.calls.find((c) => c.includes('--diff-filter=A'));
    assert.deepEqual(diff, [
      'diff',
      '--name-only',
      '--diff-filter=A',
      'origin/main...HEAD',
    ]);
  });

  test('a lint finding on a change set that adds nothing carries no hint', async () => {
    const h = harness({
      world: gitWorld({ added: [] }),
      outputs: { lint: { status: 1, stdout: 'boom' } },
    });
    const { envelope } = await h.run();
    assert.equal(
      stopStep(envelope).detail,
      'lint finding — fix and commit, then re-run',
    );
  });

  test('lint and quality-preview both failing → one fix-required naming each, no suite', async () => {
    const h = harness({
      outputs: {
        lint: { status: 1 },
        'quality-preview.js': { status: 1 },
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    const step = stopStep(envelope);
    assert.deepEqual(
      step.findings.map((f) => f.check),
      ['lint', 'quality-preview'],
    );
    assert.deepEqual(
      step.detail.split('\n'),
      step.findings.map((f) => f.detail),
    );
    assert.ok(step.findings.every((f) => f.evidencePath));
    assert.notEqual(
      step.findings[0].evidencePath,
      step.findings[1].evidencePath,
    );
    assert.equal(envelope.evidencePath, step.findings[0].evidencePath);
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
  });

  test('a re-run at the same content repeats only what failed, and nothing after a clean pass', async () => {
    const outputs = { 'quality-preview.js': { status: 1 } };
    const h = harness({ outputs });
    await h.run();
    assert.ok(resultFor('lint'), 'lint passed');
    assert.equal(resultFor('quality-preview'), undefined);
    assert.equal(resultFor('preflight'), undefined);
    const firstSpawns = h.runCommand.calls.length;
    delete outputs['quality-preview.js'];
    const second = await h.run();
    const preflightSpawns = h.runCommand.calls
      .slice(firstSpawns)
      .map((c) => c.key)
      .filter((k) => ['typecheck', 'lint', 'quality-preview.js'].includes(k));
    assert.deepEqual(preflightSpawns, ['quality-preview.js']);
    assert.equal(second.envelope.status, 'ready');
    const third = await h.run();
    const pf = third.envelope.steps.find((s) => s.name === 'preflight');
    assert.equal(pf.outcome, 'skipped');
    assert.equal(pf.skippedByCredit, true);
  });

  test('a base-merge conflict names the conflicting files', async () => {
    const h = harness({
      sync: {
        synced: false,
        kind: 'conflict',
        conflictFiles: ['a.js', 'b.md'],
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'base-merge');
    assert.deepEqual(envelope.conflictFiles, ['a.js', 'b.md']);
    assert.deepEqual(stepNames(envelope), ['base-merge']);
    assert.deepEqual(spawned(h.runCommand), [], 'no preflight check spawns');
    assert.equal(h.blocks.length, 0);
  });

  test('an unclassified merge failure is fix-required with its stderr', async () => {
    const h = harness({
      sync: { synced: false, kind: 'merge-failed', stderr: 'boom ' },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'base-merge');
    assert.equal(stopStep(envelope).detail, 'merge failed: boom');
    assert.deepEqual(spawned(h.runCommand), []);
  });

  test('a baseline-only conflict the sync resolved proceeds and is named', async () => {
    const h = harness({
      sync: {
        synced: true,
        kind: 'merge-commit',
        changedPaths: ['baselines/coverage.json'],
        resolvedBaselineFiles: ['baselines/coverage.json'],
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    const merge = envelope.steps.find((s) => s.name === 'base-merge');
    assert.match(merge.detail, /baseline-only conflict resolved/);
    assert.match(merge.detail, /baselines\/coverage\.json/);
    assert.equal(h.blocks.length, 0);
  });

  test('a CRITICAL held review is fix-required with the deposit as evidence', async () => {
    const h = harness({
      deposit: { halted: true, severity: { critical: 1 } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.evidencePath, '/tmp/story-review.json');
    assert.equal(h.blocks.length, 0);
  });

  test('uncommitted work is refused before any step runs', async () => {
    const world = gitWorld();
    world.dirty = ['src/a.js'];
    const h = harness({ world });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'precheck');
    assert.deepEqual(spawned(h.runCommand), []);
  });

  test('a review provider throw is reported, never a stop', async () => {
    const h = harness();
    h.deps.computeReview = async () => {
      throw new Error('provider down');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.steps.at(-1).outcome, 'error');
  });
});

describe('story-handoff — blocked only on what the worker cannot change (AC-5)', () => {
  const cases = [
    [
      'a remote-rejected hook decline',
      {
        outputs: {
          git: {
            status: 1,
            stdout:
              ' ! [remote rejected] story-5518 -> story-5518 (pre-receive hook declined)',
          },
        },
      },
      'push-rejected',
    ],
    [
      'a permission denial',
      {
        outputs: {
          git: {
            status: 1,
            stdout:
              'remote: Permission to o/r.git denied to bot.\nfatal: unable to access: The requested URL returned error: 403',
          },
        },
      },
      'push-rejected',
    ],
    [
      'an unreachable remote',
      { world: gitWorld({ lsRemoteFails: true }) },
      'remote-unreachable',
    ],
    [
      'an unconfirmed base branch',
      { sync: { synced: false, kind: 'fetch-failed', stderr: 'no such ref' } },
      'base-branch-unconfirmed',
    ],
    [
      'an unregistered baseline merge driver',
      {
        sync: {
          synced: false,
          kind: 'merge-driver-missing',
          stderr: 'driver unset',
        },
      },
      'merge-driver-unregistered',
    ],
  ];
  for (const [label, opts, reason] of cases) {
    test(`${label} → blocked, exit 1, agent::blocked + friction`, async () => {
      const h = harness(opts);
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 1);
      assert.equal(envelope.status, 'blocked');
      assert.equal(envelope.reason, reason);
      assert.equal(h.blocks.length, 1);
      assert.equal(h.blocks[0].storyId, STORY);
      assert.equal(h.blocks[0].reason, reason);
    });
  }
});

describe('story-handoff — a ruleset-evaluation push failure is retried stepped (Story #5965)', () => {
  const RULESET = {
    status: 1,
    stdout:
      'remote: fatal error in commit_refs_rules\n ! [remote rejected] story-5518 -> story-5518 (failure)',
  };
  const shas = (n) =>
    Array.from({ length: n }, (_, i) => `${i + 1}`.repeat(40));
  const range = (n) => [...shas(n - 1), HEAD];
  const pushes = (h) =>
    h.runCommand.calls.filter((c) => c.key === 'git').map((c) => c.args);
  const steppedRun = (n, git, worldOpts = {}) =>
    harness({
      world: gitWorld({ firstParent: range(n), ...worldOpts }),
      outputs: { git },
    });

  test('AC-1/AC-2: steps every 3rd first-parent commit, then the branch, and settles ready', async () => {
    const h = steppedRun(8, [RULESET]);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    const push = envelope.steps.find((s) => s.name === 'push');
    assert.equal(push.outcome, 'ran');
    assert.match(push.detail, /stepped push of 3 step\(s\)/);
    const s = shas(7);
    assert.deepEqual(pushes(h), [
      ['push', '-u', 'origin', `story-${STORY}`],
      ['push', 'origin', `${s[2]}:refs/heads/story-${STORY}`],
      ['push', 'origin', `${s[5]}:refs/heads/story-${STORY}`],
      ['push', '-u', 'origin', `story-${STORY}`],
    ]);
    assert.equal(h.blocks.length, 0, 'no label or friction');
  });

  test('AC-2: a range of 3 or fewer pushes each commit before HEAD', async () => {
    const h = steppedRun(3, [RULESET]);
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.deepEqual(
      pushes(h)
        .slice(1, -1)
        .map((a) => a[2]),
      shas(2).map((sha) => `${sha}:refs/heads/story-${STORY}`),
    );
  });

  test('AC-2: the range excludes the base and the existing remote tip', async () => {
    const tip = 'c'.repeat(40);
    const h = steppedRun(2, [RULESET], { remote: tip });
    await h.run();
    const revList = h.world.calls.find((a) => a[0] === 'rev-list');
    assert.deepEqual(revList, [
      'rev-list',
      '--first-parent',
      '--reverse',
      'HEAD',
      '^origin/main',
      `^${tip}`,
    ]);
  });

  test('AC-2/AC-3: every push has its own evidence log and none skips hooks', async () => {
    const h = steppedRun(5, [RULESET]);
    await h.run();
    const dir = path.join(tempRoot, 'orchestration');
    for (const log of ['push', 'push-step-1', 'push-step-2']) {
      assert.ok(
        existsSync(path.join(dir, `story-handoff-${STORY}-${log}.log`)),
        log,
      );
    }
    for (const args of pushes(h)) {
      assert.ok(!args.some((a) => /no-verify|^-n$/.test(a)), args.join(' '));
    }
  });

  test('a pre-push remote read that fails once and then succeeds proceeds to the push', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: (n) => n === 0 }) });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.ok(pushes(h).length > 0, 'the push ran');
    assert.equal(h.world.lsRemoteReads, 3);
  });

  test('a post-push read still unreachable after the retries is fix-required, not blocked', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: (n) => n > 0 }) });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'push');
    assert.equal(h.blocks.length, 0);
    assert.equal(h.world.lsRemoteReads, 4);
  });

  test('the base merge hands its fetch the injected backoff', async () => {
    const h = harness();
    const seen = [];
    h.deps.syncFromBase = async (input) => {
      seen.push(input);
      return { synced: true, kind: 'noop-already-current', changedPaths: [] };
    };
    await h.run();
    assert.equal(seen[0].sleepFn, h.deps.retrySleep);
  });

  test('an unreachable remote is blocked only after three reads', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: true }) });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.reason, 'remote-unreachable');
    assert.equal(h.world.lsRemoteReads, 3);
  });

  test('AC-3: a stepped push the remote does not confirm is blocked push-unconfirmed', async () => {
    const kept = { status: 0, keepRemote: true };
    const h = steppedRun(2, [RULESET, kept, kept]);
    h.world.remote = null;
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.reason, 'push-unconfirmed');
  });

  test('AC-4: a step failing again with the ruleset error is fix-required with the recipe', async () => {
    const h = steppedRun(5, [RULESET, { status: 0 }, RULESET]);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.reason, 'ruleset-eval-failed');
    assert.match(envelope.evidencePath, /push-step-2\.log$/);
    const detail = stopStep(envelope).detail;
    for (const sha of range(5)) {
      assert.ok(
        detail.includes(`git push origin ${sha}:refs/heads/story-${STORY}`),
      );
    }
    assert.equal(h.blocks.length, 0, 'no label or friction');
  });

  const otherFailures = [
    [
      'a hook decline',
      ' ! [remote rejected] story-5518 -> story-5518 (pre-receive hook declined)',
      1,
      'blocked',
    ],
    [
      'a non-fast-forward',
      ' ! [rejected]        story-5518 -> story-5518 (non-fast-forward)',
      2,
      'fix-required',
    ],
  ];
  for (const [label, stdout, code, status] of otherFailures) {
    test(`AC-5: a step failing with ${label} routes as a first attempt would`, async () => {
      const h = steppedRun(2, [RULESET, { status: 1, stdout }]);
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, code);
      assert.equal(envelope.status, status);
      if (status === 'blocked') assert.equal(envelope.reason, 'push-rejected');
    });
  }

  test('AC-6: a remote tip that is not an ancestor of HEAD attempts no stepped push', async () => {
    const h = steppedRun(4, [RULESET], {
      remote: 'c'.repeat(40),
      ancestor: false,
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.match(
      stopStep(envelope).detail,
      /git fetch origin story-\d+, git merge origin\/story-\d+/,
    );
    assert.equal(pushes(h).length, 1);
  });

  const unchanged = [
    [' ! [remote rejected] story-5518 -> story-5518 (declined)', 1],
    ['fatal: unable to access: The requested URL returned error: 403', 1],
    ['fatal: Could not read from remote repository.', 1],
    [' ! [rejected]        story-5518 -> story-5518 (fetch first)', 2],
    ['husky - pre-push script failed', 2],
  ];
  for (const [stdout, code] of unchanged) {
    test(`AC-7: without the ruleset text no retry spawns (${stdout.trim().slice(0, 30)})`, async () => {
      const h = steppedRun(4, [{ status: 1, stdout }]);
      const { exitCode } = await h.run();
      assert.equal(exitCode, code);
      assert.equal(pushes(h).length, 1);
      assert.ok(!h.world.calls.some((a) => a[0] === 'rev-list'));
    });
  }
});

describe('story-handoff.js — the CLI', () => {
  test('refuses a missing --story', async () => {
    await assert.rejects(
      () => runStoryHandoffCli([], { resolveConfigImpl: () => ({}) }),
      /--story <id> is required/,
    );
  });

  test('prints the envelope on stdout and returns the exit code', async () => {
    const out = [];
    const seen = [];
    const { exitCode } = await runStoryHandoffCli(
      ['--story', '5518', '--cwd', '/work'],
      {
        resolveConfigImpl: () => ({ project: {} }),
        runHandoffImpl: async (input, deps) => {
          seen.push({ input, deps });
          return { envelope: { status: 'fix-required' }, exitCode: 2 };
        },
        stdout: { write: (s) => out.push(s) },
        stderr: { write: () => {} },
      },
    );
    assert.equal(exitCode, 2);
    assert.equal(JSON.parse(out.join('')).status, 'fix-required');
    assert.equal(seen[0].input.cwd, '/work');
    assert.equal(typeof seen[0].deps.computeReview, 'function');
  });

  test('--help prints the usage without running anything', () => {
    const res = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /ready \(exit 0\), fix-required \(exit 2\)/);
  });
});

describe('story-handoff — the default block writes the label and the friction comment', () => {
  test('a blocked settle flips agent::blocked through the canonical mutator and posts friction', async () => {
    const updates = [];
    const comments = [];
    const provider = {
      async getTicketComments() {
        return [];
      },
      async postComment(storyId, payload) {
        comments.push({ storyId, body: payload.body });
        return { id: 1 };
      },
      async deleteComment() {},
      async updateTicket(storyId, payload) {
        updates.push({ storyId, payload });
      },
    };
    const h = harness({ world: gitWorld({ lsRemoteFails: true }) });
    delete h.deps.block;
    h.deps.createProviderFn = () => provider;
    const { exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].payload.labels.add, ['agent::blocked']);
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /story-handoff blocked: remote-unreachable/);
  });

  test('a provider that fails to build degrades to a warning, keeping the block', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: true }) });
    delete h.deps.block;
    h.deps.createProviderFn = () => {
      throw new Error('no GitHub token');
    };
    const lines = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.ok(
      lines.some(
        (l) =>
          l.tag === 'BLOCK' && /create provider: no GitHub token/.test(l.msg),
      ),
    );
  });

  test('a refused comment and a refused label each warn, and the run stays blocked', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: true }) });
    delete h.deps.block;
    h.deps.createProviderFn = () => ({
      async getTicketComments() {
        return [];
      },
      async postComment() {
        throw new Error('comments refused');
      },
      async updateTicket() {
        throw new Error('labels refused');
      },
    });
    const lines = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    const warned = lines.filter((l) => l.tag === 'BLOCK').map((l) => l.msg);
    assert.match(warned.join('\n'), /friction comment: .*comments refused/);
    assert.match(warned.join('\n'), /flip agent::blocked: .*labels refused/);
  });

  test('a fix-required settle reads no comment and writes no label or comment', async () => {
    const touched = [];
    const h = harness({ outputs: { lint: { status: 1 } } });
    delete h.deps.block;
    h.deps.createProviderFn = () => ({
      async getTicketComments() {
        touched.push('read');
        return [];
      },
      async postComment(_id, payload) {
        touched.push(payload.type);
        return { id: 1 };
      },
      async updateTicket() {
        touched.push('label');
      },
    });
    const { exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.deepEqual(touched, []);
  });
});

describe('story-handoff — the story-progress record (Story #5553)', () => {
  const progressFile = () =>
    path.join(tempRoot, 'orchestration', `story-progress-${STORY}.json`);

  test('AC-2: rewrites the record with stage handoff and the step name before each step runs', async () => {
    const h = harness();
    const observed = [];
    const peek = () => {
      const record = JSON.parse(readFileSync(progressFile(), 'utf8'));
      assert.equal(record.stage, 'handoff');
      assert.equal(record.storyId, STORY);
      assert.equal(record.prNumber, null);
      if (observed.at(-1) !== record.phase) observed.push(record.phase);
    };
    const { runCommand, syncFromBase, computeReview } = h.deps;
    h.deps.runCommand = async (...args) => {
      peek();
      return runCommand(...args);
    };
    h.deps.pruneStaleCrap = async () => {
      peek();
      return { pruned: 0 };
    };
    h.deps.syncFromBase = async (...args) => {
      peek();
      return syncFromBase(...args);
    };
    h.deps.computeReview = async (...args) => {
      peek();
      return computeReview(...args);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    // the review computes during the credited run; the record
    // still names the review phase while the handoff awaits it.
    // The banking step has nothing to lower here, so it runs no child to peek at.
    const phases = stepNames(envelope).filter(
      (name) => name !== 'bank-lower-baselines',
    );
    assert.deepEqual(observed, phases.slice(0, -1));
    peek();
    assert.deepEqual(observed, phases);
  });

  test('the run is on record before its first read of the Story', async () => {
    const h = harness();
    let phase = null;
    h.deps.readContract = async () => {
      phase = JSON.parse(readFileSync(progressFile(), 'utf8')).phase;
      return null;
    };
    await h.run();
    assert.equal(phase, 'precheck');
  });

  test('AC-4: an unwritable progress target leaves the envelope and exit code unchanged', async () => {
    const baseline = await harness().run();
    rmSync(path.join(tempRoot, 'orchestration'), {
      recursive: true,
      force: true,
    });
    // A directory squatting on the target fails every rename, portably.
    mkdirSync(progressFile(), { recursive: true });
    const blocked = await harness().run();
    assert.equal(blocked.exitCode, baseline.exitCode);
    // Each run counts as one more handoff attempt; nothing else may differ.
    assert.deepEqual(
      { ...blocked.envelope, attempt: 1 },
      { ...baseline.envelope, attempt: 1 },
    );
  });
});

/**
 * the credited run's lock state streams live. The child writes
 * structured `lock-progress` events to the channel the handoff opened; the
 * handoff tails it while the child runs and forwards each event once as a
 * `LOCK` progress line. Child output is never read for lock state.
 */
describe('story-handoff — live lock progress for the credited run (Story #5662)', () => {
  const CHANNEL_ENV = 'MANDREL_CLOSE_LOCK_EVENTS_FILE';
  const HOLDER = { ownerId: 'pid-77-1', pid: 77, ageSeconds: 40 };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const progressEvent = (phase, waitedSeconds, extra = {}) => ({
    kind: 'lock-progress',
    phase,
    waitedSeconds,
    waitBudgetSeconds: 300,
    ...extra,
  });

  /**
   * Wraps the harness's command double: the credited run plays `script`
   * against the channel file from its env before resolving.
   */
  function liveHarness(script, options = {}) {
    const h = harness(options);
    const lines = [];
    const envs = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    h.deps.sleep = tick;
    h.deps.lockPollMs = 0;
    h.deps.env = { PARENT_ONLY: 'kept' };
    h.deps.runCommand = async (cmd, args, opts = {}) => {
      envs.push({ key: path.basename(args[0] ?? cmd), env: opts.env });
      if (path.basename(args[0] ?? '') !== 'coverage-capture.js') {
        return h.runCommand(cmd, args, opts);
      }
      const file = opts.env?.[CHANNEL_ENV];
      const emit = (event) =>
        writeFileSync(file, `${JSON.stringify(event)}\n`, { flag: 'a' });
      const result = await script({ emit, lines, file });
      return { stderr: '', ...result };
    };
    const lockLines = () =>
      lines.filter((l) => l.tag === 'LOCK').map((l) => l.msg);
    const waitForLock = async (count) => {
      for (let i = 0; i < 200 && lockLines().length < count; i += 1) {
        await tick();
      }
      return lockLines();
    };
    return { ...h, lines, envs, lockLines, waitForLock };
  }

  test('AC-1/AC-2/AC-3: waiting, still-waiting and acquired stream before the child exits, each once, in order', async () => {
    const seenWhileRunning = [];
    let channelFile;
    const h = liveHarness(async ({ emit, file }) => {
      channelFile = file;
      emit(progressEvent('waiting', 0, { holder: HOLDER, queueAhead: 1 }));
      seenWhileRunning.push([...(await h.waitForLock(1))]);
      emit(
        progressEvent('still-waiting', 25, { holder: HOLDER, queueAhead: 0 }),
      );
      seenWhileRunning.push([...(await h.waitForLock(2))]);
      emit(progressEvent('acquired', 31));
      seenWhileRunning.push([...(await h.waitForLock(3))]);
      return {
        status: 0,
        stdout: [
          '[full-suite-lock] ⏳ another full suite is already running on this host',
          '[full-suite-lock] ✅ acquired the full-suite lock (waited 31s).',
          '[coverage-capture] Wrote content-digest capture stamp.',
        ].join('\n'),
        stderr: 'suite stderr line',
      };
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(seenWhileRunning[0].length, 1, 'waiting shown mid-run');
    assert.match(
      seenWhileRunning[0][0],
      /^waiting for the full-suite lock \(waited 0s of a 300s budget; holder pid-77-1, pid 77, lock age 40s; 1 ahead in queue\)$/,
    );
    assert.equal(seenWhileRunning[1].length, 2, 'still-waiting shown mid-run');
    assert.match(
      seenWhileRunning[1][1],
      /^still waiting for the full-suite lock \(waited 25s of a 300s budget; holder pid-77-1, pid 77, lock age 40s; 0 ahead in queue\)$/,
    );
    assert.equal(seenWhileRunning[2].length, 3, 'acquired shown mid-run');
    const final = h.lockLines();
    assert.equal(final.length, 3, 'each event forwarded exactly once');
    assert.match(
      final[2],
      /^acquired the full-suite lock \(waited 31s of a 300s budget\)$/,
    );
    // AC-4: the evidence log still holds the child's whole combined output.
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    const evidence = readFileSync(credited.evidencePath, 'utf8');
    assert.equal(
      evidence,
      [
        '[full-suite-lock] ⏳ another full suite is already running on this host',
        '[full-suite-lock] ✅ acquired the full-suite lock (waited 31s).',
        '[coverage-capture] Wrote content-digest capture stamp.',
        'suite stderr line',
      ].join('\n'),
    );
    // The child got the parent env plus the channel; nothing else did.
    const creditedEnv = h.envs.find((e) => e.key === 'coverage-capture.js');
    assert.equal(creditedEnv.env.PARENT_ONLY, 'kept');
    assert.equal(creditedEnv.env[CHANNEL_ENV], channelFile);
    assert.ok(
      h.envs
        .filter((e) => e.key !== 'coverage-capture.js')
        .every((e) => e.env[CHANNEL_ENV] === undefined),
      'only the credited run opens a channel',
    );
    assert.throws(() => readFileSync(channelFile), /ENOENT/, 'disposed');
  });

  test('AC-3: an expiry streams its LOCK line and keeps the exit-75 guidance', async () => {
    const h = liveHarness(async ({ emit }) => {
      emit(progressEvent('waiting', 0, { holder: HOLDER }));
      emit(progressEvent('expired', 300, { holder: HOLDER, queueAhead: 0 }));
      return { status: 75, stdout: '[full-suite-lock] ⌛ gave up waiting' };
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    const lock = h.lockLines();
    assert.equal(lock.length, 2);
    assert.match(
      lock[1],
      /^gave up waiting for the full-suite lock \(waited 300s of a 300s budget; holder pid-77-1, pid 77, lock age 40s; 0 ahead in queue\)$/,
    );
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(
      credited.detail,
      'suite deferred (exit 75): another full suite holds the host lock — re-run the handoff once it frees',
    );
  });

  test('Story #5668: queued, admitted and completed render the blocking reason and split durations', async () => {
    const h = liveHarness(async ({ emit }) => {
      emit(
        progressEvent('waiting', 0, {
          blocking: { reason: 'capacity', used: 8, requested: 4, capacity: 10 },
        }),
      );
      emit(progressEvent('admitted', 12));
      emit(
        progressEvent('completed', 12, { waitMs: 12_000, executionMs: 13_466 }),
      );
      return {
        status: 0,
        stdout: '[coverage-capture] Wrote content-digest capture stamp.',
      };
    });
    await h.run();
    assert.deepEqual(h.lockLines(), [
      'waiting for the full-suite lock (waited 0s of a 300s budget; blocked: capacity 8/10 in use, 4 requested)',
      'admitted — suite running (waited 12s of a 300s budget)',
      'suite completed (waited 12s, ran 13s)',
    ]);
  });

  test('Story #5668: an exit-78 refusal says the declaration is wrong, not the suite', async () => {
    const h = liveHarness(async () => ({ status: 78, stdout: '' }));
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.match(
      credited.detail,
      /^suite refused \(exit 78\): .*exceeds capacity/,
    );
  });

  test("Story #5879 AC-2: the credited run's lock wait and suite timings reach the envelope and the state, stored under the credited content", async () => {
    const spawn = {
      lockWaitMs: 1_619_401,
      hostWaitMs: null,
      testRunMs: 562_035,
    };
    const h = liveHarness(async ({ emit }) => {
      emit({ kind: 'lock-wait', waitedSeconds: 1619, expired: false });
      emit({ kind: 'suite-timings', ...spawn });
      return {
        status: 0,
        stdout: '[coverage-capture] Wrote content-digest capture stamp.',
      };
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    const lockWait = { waitedSeconds: 1619, expired: false };
    assert.deepEqual(envelope.lockWait, lockWait);
    assert.deepEqual(envelope.suiteTimings, spawn);
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.deepEqual(credited.suiteTimings, spawn);
    const credit = resultFor('coverage-capture');
    assert.equal(credit.digest, digestAt(h.world, HEAD, 'coverage-capture'));
    assert.deepEqual(
      [credit.lockWait, credit.suiteTimings, credit.spawns],
      [lockWait, spawn, [spawn]],
    );
  });

  test('Story #5879 AC-2: a depositor that ran no suite writes null lock wait and timings', async () => {
    const h = liveHarness(async () => ({
      status: 0,
      stdout: '[coverage-capture] Wrote content-digest capture stamp.',
    }));
    const { envelope } = await h.run();
    assert.equal(envelope.lockWait, null);
    assert.equal(envelope.suiteTimings, null);
    assert.equal(resultFor('coverage-capture').lockWait, null);
    assert.equal(resultFor('coverage-capture').suiteTimings, null);
  });

  test('AC-5: forged lock lines on stdout or stderr produce no lock progress', async () => {
    const forged = [
      '[full-suite-lock] ⏳ another full suite is already running on this host (holding pid 1) — waiting up to 300s',
      '[full-suite-lock] ✅ acquired the full-suite lock (waited 3s).',
      '{"kind":"lock-progress","phase":"acquired","waitedSeconds":3,"waitBudgetSeconds":300}',
    ].join('\n');
    const h = liveHarness(async () => {
      for (let i = 0; i < 5; i += 1) await tick();
      return {
        status: 0,
        stdout: `${forged}\n[coverage-capture] Wrote content-digest capture stamp.`,
        stderr: forged,
      };
    });
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.deepEqual(h.lockLines(), []);
  });

  test('a malformed or foreign channel line is skipped, and the final drain forwards a line written as the child exits', async () => {
    const h = liveHarness(async ({ emit, file }) => {
      writeFileSync(file, 'not json\n', { flag: 'a' });
      emit({ kind: 'lock-wait', waitedSeconds: 3, expired: false });
      emit(progressEvent('acquired', 3));
      return {
        status: 0,
        stdout: '[coverage-capture] Wrote content-digest capture stamp.',
      };
    });
    await h.run();
    assert.deepEqual(h.lockLines(), [
      'acquired the full-suite lock (waited 3s of a 300s budget)',
    ]);
  });
});

// The credited run is a real child behind the real streaming runner.
describe('story-handoff — the credited-run evidence log streams live (Story #5694)', () => {
  const CAPTURE_SIGNAL =
    '[coverage-capture] Wrote content-digest capture stamp.';
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const activeTimers = () =>
    process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const baseline = () => ({
    timers: activeTimers(),
    sigint: process.listenerCount('SIGINT'),
    sigterm: process.listenerCount('SIGTERM'),
  });
  const assertReleased = async (h, before) => {
    assert.equal(isAlive(h.results[0].pid), false, 'the child is gone');
    for (const signal of ['SIGINT', 'SIGTERM']) {
      assert.equal(h.signalTarget.listenerCount(signal), 0);
    }
    assert.equal(process.listenerCount('SIGINT'), before.sigint);
    assert.equal(process.listenerCount('SIGTERM'), before.sigterm);
    await sleepMs(5);
    assert.ok(activeTimers() <= before.timers, 'no timer outlives the run');
  };

  const gatedChild = (goFile, before, after, exitCode = 0) =>
    [
      'const fs = require("node:fs");',
      `process.stdout.write(${JSON.stringify(before)});`,
      'const t = setInterval(() => {',
      `  if (!fs.existsSync(${JSON.stringify(goFile)})) return;`,
      '  clearInterval(t);',
      `  process.stdout.write(${JSON.stringify(after)});`,
      `  process.exitCode = ${exitCode};`,
      '}, 10);',
    ].join('\n');

  function streamHarness(script, options = {}) {
    const h = harness(options);
    const lines = [];
    const results = [];
    const signalTarget = new EventEmitter();
    const reraised = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    h.deps.sleep = () => new Promise((resolve) => setImmediate(resolve));
    h.deps.lockPollMs = 0;
    h.deps.signalTarget = signalTarget;
    h.deps.reraise = (signal) => reraised.push(signal);
    h.deps.runCommand = async (cmd, args, opts = {}) => {
      if (path.basename(args[0] ?? '') !== 'coverage-capture.js') {
        return h.runCommand(cmd, args, opts);
      }
      const res = await spawnStreamAsync(process.execPath, ['-e', script], {
        ...opts,
        cwd: tempRoot,
      });
      results.push(res);
      return res;
    };
    const announced = () =>
      lines
        .filter(
          (l) => l.tag === 'credited-run' && l.msg.startsWith('evidence '),
        )
        .map((l) => l.msg.slice('evidence '.length))[0];
    const waitFor = async (predicate) => {
      for (let i = 0; i < 500; i += 1) {
        const value = predicate();
        if (value) return value;
        await sleepMs(10);
      }
      throw new Error('condition never held');
    };
    const readEvidence = () => {
      const file = announced();
      try {
        return file ? readFileSync(file, 'utf8') : '';
      } catch {
        return '';
      }
    };
    return {
      ...h,
      lines,
      results,
      signalTarget,
      reraised,
      announced,
      waitFor,
      readEvidence,
    };
  }

  test('AC-1: the first marker is readable at the announced path while the child is still running', async () => {
    const go = path.join(tempRoot, 'go-ac1');
    const h = streamHarness(
      gatedChild(go, 'MARKER_A\n', `MARKER_B\n${CAPTURE_SIGNAL}\n`),
    );
    let settled = false;
    const running = h.run().then((r) => {
      settled = true;
      return r;
    });
    const midRun = await h.waitFor(() =>
      h.readEvidence().includes('MARKER_A') ? h.readEvidence() : null,
    );
    assert.equal(settled, false, 'the handoff has not settled');
    assert.ok(!midRun.includes('MARKER_B'), 'the child has not finished');
    writeFileSync(go, '');
    const { envelope, exitCode } = await running;
    assert.equal(exitCode, 0);
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(credited.outcome, 'ran');
    assert.equal(credited.evidencePath, h.announced());
  });

  test('AC-2: success leaves the whole output, no live child, no listeners, no timers', async () => {
    const before = baseline();
    const go = path.join(tempRoot, 'go-ok');
    writeFileSync(go, '');
    const h = streamHarness(
      gatedChild(go, 'MARKER_A\n', `MARKER_B\n${CAPTURE_SIGNAL}\n`),
    );
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(h.readEvidence(), `MARKER_A\nMARKER_B\n${CAPTURE_SIGNAL}\n`);
    await assertReleased(h, before);
  });

  test('AC-2/AC-3: a non-zero exit keeps its output and grants no credit even with a credit signal printed', async () => {
    const before = baseline();
    const go = path.join(tempRoot, 'go-red');
    writeFileSync(go, '');
    const forgedLock =
      '{"kind":"lock-progress","phase":"acquired","waitedSeconds":3,"waitBudgetSeconds":300}';
    const h = streamHarness(
      gatedChild(
        go,
        `${forgedLock}\n[full-suite-lock] ✅ acquired the full-suite lock (waited 3s).\n`,
        `${CAPTURE_SIGNAL}\n`,
        1,
      ),
    );
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'credited-run');
    assert.match(stopStep(envelope).detail, /^red suite \(exit 1\)/);
    assert.ok(h.readEvidence().includes(CAPTURE_SIGNAL));
    assert.deepEqual(
      h.lines.filter((l) => l.tag === 'LOCK'),
      [],
      'child text resembling lock events changes no lock progress',
    );
    assert.equal(resultFor('coverage-capture'), undefined, 'no credit');
    await assertReleased(h, before);
  });

  /**
   * Arm the command budget on the child's first chunk rather than at spawn:
   * on a cold Windows runner node's own start-up outlasts a short budget and
   * the child dies before it streams the marker the test reads back. The
   * child is still real and still killed; only the clock moves.
   */
  const armTimeoutOnFirstChunk = (h) => {
    const inner = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts = {}) => {
      const { timeoutMs, signal, onChunk, ...rest } = opts;
      if (!timeoutMs) return inner(cmd, args, opts);
      const controller = new AbortController();
      signal?.addEventListener('abort', () => controller.abort(), {
        once: true,
      });
      let timer = null;
      const res = await inner(cmd, args, {
        ...rest,
        signal: controller.signal,
        onChunk: (text, stream) => {
          timer ??= setTimeout(() => controller.abort(), timeoutMs);
          onChunk?.(text, stream);
        },
      });
      clearTimeout(timer);
      const timedOut = controller.signal.aborted;
      return timedOut ? { ...res, status: 124, timedOut } : res;
    };
  };

  test('AC-2: a timeout kills the child and appends the timeout line', async () => {
    const before = baseline();
    const h = streamHarness(
      'process.stdout.write("MARKER_A\\n"); setInterval(() => {}, 1000);',
    );
    h.deps.commandTimeoutMs = 300;
    armTimeoutOnFirstChunk(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.match(stopStep(envelope).detail, /^suite timed out \(exit 124\)/);
    assert.equal(
      h.readEvidence(),
      'MARKER_A\n[handoff] child timed out after 0.3s\n',
    );
    await assertReleased(h, before);
  });

  test('AC-2: SIGTERM to the handoff kills the child, appends the cancelled line and re-raises', async () => {
    const before = baseline();
    const h = streamHarness(
      'process.stdout.write("MARKER_A\\n"); setInterval(() => {}, 1000);',
    );
    const running = h.run();
    await h.waitFor(() => h.readEvidence().includes('MARKER_A'));
    h.signalTarget.emit('SIGTERM');
    const { envelope, exitCode } = await running;
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'credited-run');
    assert.equal(h.readEvidence(), 'MARKER_A\n[handoff] cancelled\n');
    assert.deepEqual(h.reraised, ['SIGTERM']);
    await assertReleased(h, before);
  });

  test('AC-4: a silent child gets elapsed heartbeats and the progress record carries phase and evidence path', async () => {
    const go = path.join(tempRoot, 'go-quiet');
    const h = streamHarness(gatedChild(go, '', `${CAPTURE_SIGNAL}\n`));
    h.deps.heartbeatMs = 20;
    const running = h.run();
    const heartbeat = /^running \d+s, last output \d+s ago$/;
    await h.waitFor(() =>
      h.lines.some((l) => l.tag === 'credited-run' && heartbeat.test(l.msg)),
    );
    const record = JSON.parse(
      readFileSync(
        path.join(tempRoot, 'orchestration', `story-progress-${STORY}.json`),
        'utf8',
      ),
    );
    assert.equal(record.phase, 'credited-run');
    assert.equal(record.evidencePath, h.announced());
    writeFileSync(go, '');
    const { exitCode } = await running;
    assert.equal(exitCode, 0);
    const creditedLines = h.lines
      .filter((l) => l.tag === 'credited-run')
      .map((l) => l.msg);
    assert.ok(
      creditedLines.every(
        (m) =>
          heartbeat.test(m) ||
          m.startsWith('evidence ') ||
          m.startsWith('node ') ||
          m.startsWith('ran — '),
      ),
      `no synthesised counts: ${creditedLines.join(' | ')}`,
    );
  });

  test('an evidence file that cannot be opened degrades to the completion-only write', async () => {
    const go = path.join(tempRoot, 'go-degrade');
    writeFileSync(go, '');
    const h = streamHarness(
      gatedChild(go, 'MARKER_A\n', `${CAPTURE_SIGNAL}\n`),
    );
    h.deps.evidenceFs = {
      openSync: () => {
        throw new Error('EACCES');
      },
      writeFileSync,
    };
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(h.readEvidence(), `MARKER_A\n${CAPTURE_SIGNAL}`);
  });

  test('an evidence log whose every write and close fails never fails the run', async () => {
    const go = path.join(tempRoot, 'go-all-fail');
    writeFileSync(go, '');
    const h = streamHarness(
      gatedChild(go, 'MARKER_A\n', `${CAPTURE_SIGNAL}\n`),
    );
    const fail = () => {
      throw new Error('EIO');
    };
    h.deps.evidenceFs = {
      openSync: () => 99,
      writeSync: fail,
      closeSync: fail,
      writeFileSync: fail,
    };
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
  });
});

/**
 * the held review starts with the credited run, and a CRITICAL
 * that lands mid-run aborts the run instead of waiting it out.
 */
describe('story-handoff — the review runs beside the credited run (Story #5905)', () => {
  const HALTED = { halted: true, severity: { critical: 1 } };

  test('AC-1: the review is in flight while the credited run is in flight', async () => {
    const h = harness();
    const review = { started: false, settled: false };
    let overlapped = false;
    const { runCommand, computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      review.started = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
      review.settled = true;
      return computeReview(input);
    };
    h.deps.runCommand = async (cmd, args, opts) => {
      if (path.basename(args[0] ?? '') === 'coverage-capture.js') {
        overlapped = review.started && !review.settled;
      }
      return runCommand(cmd, args, opts);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(
      overlapped,
      true,
      'the review was running when the suite spawned',
    );
    assert.equal(review.settled, true);
  });

  test('AC-2: a CRITICAL mid-run aborts the child, credits nothing, pushes nothing and frees the lock', async () => {
    const lockPath = path.join(tempRoot, 'full-suite.lock');
    const h = harness({ deposit: HALTED });
    let childStarted;
    const started = new Promise((resolve) => {
      childStarted = resolve;
    });
    let heldDuringRun = false;
    const { runCommand, computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      await started;
      return computeReview(input);
    };
    h.deps.runCommand = async (cmd, args, opts) => {
      if (path.basename(args[0] ?? '') !== 'coverage-capture.js') {
        return runCommand(cmd, args, opts);
      }
      return withFullSuiteLockAsync({ cwd: tempRoot, lockPath }, () =>
        spawnStreamAsync(
          process.execPath,
          [
            '-e',
            'process.stdout.write("RUNNING\\n"); setInterval(() => {}, 1000);',
          ],
          {
            ...opts,
            cwd: tempRoot,
            onChunk: (text) => {
              opts.onChunk(text);
              heldDuringRun = existsSync(lockPath);
              childStarted();
            },
          },
        ),
      );
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.evidencePath, '/tmp/story-review.json');
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(credited.outcome, 'aborted');
    assert.match(readFileSync(credited.evidencePath, 'utf8'), /aborted\n$/);
    assert.deepEqual(stepNames(envelope).slice(-2), ['credited-run', 'review']);
    assert.ok(!spawned(h.runCommand).includes('git'), 'nothing was pushed');
    assert.equal(h.world.remote, null);
    assert.equal(resultFor('coverage-capture'), undefined, 'no credit');
    assert.equal(heldDuringRun, true, 'the child held the lock');
    assert.equal(existsSync(lockPath), false, 'the lock is free afterwards');
  });

  test('AC-3: a run that finishes first awaits the review and settles as the sequential order did', async () => {
    const h = harness({ deposit: HALTED });
    let runDone;
    const done = new Promise((resolve) => {
      runDone = resolve;
    });
    const { runCommand, computeReview } = h.deps;
    h.deps.runCommand = async (cmd, args, opts) => {
      const res = await runCommand(cmd, args, opts);
      if (path.basename(args[0] ?? '') === 'coverage-capture.js') runDone();
      return res;
    };
    h.deps.computeReview = async (input) => {
      await done;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return computeReview(input);
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'review');
    assert.deepEqual(stepNames(envelope), [
      'base-merge',
      'seat-static',
      'preflight',
      'bank-lower-baselines',
      'credited-run',
      'seat',
      'post-capture',
      'push',
      'review',
    ]);
    assert.equal(envelope.steps[4].outcome, 'ran');
    assert.ok(resultFor('coverage-capture'), 'the finished run is credited');
  });

  test('AC-5: the envelope reports the review duration beside the suite timings', async () => {
    const h = harness();
    let t = 1_000;
    h.deps.now = () => {
      t += 250;
      return t;
    };
    const { envelope } = await h.run();
    assert.ok(Number.isInteger(envelope.reviewMs) && envelope.reviewMs > 0);
    assert.equal(reviewStep(envelope).durationMs, envelope.reviewMs);
    assert.ok('suiteTimings' in envelope);
  });

  test('a stop before the review settles still awaits it, so no provider is orphaned', async () => {
    const h = harness({ outputs: { 'coverage-capture.js': { status: 1 } } });
    let settled = false;
    const { computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      settled = true;
      return computeReview(input);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.failedStep, 'credited-run');
    assert.equal(settled, true);
    assert.deepEqual(stepNames(envelope).slice(-2), ['credited-run', 'review']);
  });
});

describe('story-handoff — the review starts after a clean preflight', () => {
  const HALTED = { halted: true, severity: { critical: 1 } };
  const MERGED = 'c'.repeat(40);
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Records each probe's pinned sha; the merge moves HEAD to MERGED. */
  function mergingHarness(opts = {}) {
    const h = harness(opts);
    const shas = [];
    h.deps.syncFromBase = async () => {
      h.world.head = MERGED;
      return { synced: true, kind: 'merge-commit', changedPaths: ['x.js'] };
    };
    h.deps.probeReview = ({ sha }) => {
      shas.push(sha);
      return { deposit: null };
    };
    return { ...h, shas };
  }
  /** Delays the lint spawn and reports whether `busy()` held while it ran. */
  function slowLint(h, busy) {
    const { runCommand } = h.deps;
    const seen = { during: false };
    h.deps.runCommand = async (cmd, args, opts) => {
      if (commandKey(cmd, args) === 'lint') {
        await delay(20);
        seen.during = busy();
      }
      return runCommand(cmd, args, opts);
    };
    return seen;
  }

  test('AC-1: the provider is called after preflight and before the credited run, pinned to the post-merge HEAD', async () => {
    const h = mergingHarness();
    const review = { started: false };
    const { computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      review.started = true;
      return computeReview(input);
    };
    const startedAt = {};
    const { runCommand } = h.deps;
    h.deps.runCommand = async (cmd, args, opts) => {
      startedAt[commandKey(cmd, args)] ??= review.started;
      return runCommand(cmd, args, opts);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(startedAt.typecheck, false, 'not before typecheck');
    assert.equal(startedAt['quality-preview.js'], false, 'not mid-preflight');
    assert.equal(startedAt['coverage-capture.js'], true, 'before the run');
    assert.deepEqual(h.shas, [MERGED]);
    assert.equal(h.reviews.length, 1);
  });

  test('AC-2: no review starts on a precheck refusal or any non-synced base-merge', async () => {
    const syncs = [
      { synced: false, kind: 'conflict', conflictFiles: ['a.js'] },
      { synced: false, kind: 'fetch-failed', stderr: 'offline' },
      { synced: false, kind: 'merge-driver-missing', stderr: 'no driver' },
      { synced: false, kind: 'other', stderr: 'boom' },
    ];
    for (const sync of syncs) {
      const h = harness({ sync });
      let probed = false;
      h.deps.probeReview = () => {
        probed = true;
        return { deposit: null };
      };
      const { envelope } = await h.run();
      assert.equal(envelope.failedStep, 'base-merge', sync.kind);
      assert.equal(probed, false, `${sync.kind}: never probed`);
      assert.equal(h.reviews.length, 0, `${sync.kind}: provider never called`);
      assert.deepEqual(stepNames(envelope), ['base-merge']);
    }
    const world = gitWorld();
    world.dirty = ['src/a.js'];
    const refused = harness({ world });
    await refused.run();
    assert.equal(refused.reviews.length, 0);
  });

  for (const [depositor, scripts] of [
    ['coverage-capture', CAPTURE_SCRIPTS],
    ['test', { test: 'x' }],
  ]) {
    test(`AC-3: a review halted before the run stops the ${depositor} handoff with no seat, run, lock, credit or push`, async () => {
      const h = harness({ deposit: HALTED, scripts });
      let channels = 0;
      h.deps.createLockChannel = () => {
        channels += 1;
        return createLockEventChannel();
      };
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.equal(envelope.status, 'fix-required');
      assert.equal(envelope.failedStep, 'review');
      assert.equal(envelope.evidencePath, '/tmp/story-review.json');
      assert.deepEqual(stepNames(envelope), [
        'base-merge',
        'seat-static',
        'preflight',
        'review',
      ]);
      const keys = spawned(h.runCommand);
      for (const key of [
        'coverage-capture.js',
        'evidence-gate.js',
        'update-crap-baseline.js',
        'update-coverage-baseline.js',
        'git',
      ]) {
        assert.ok(!keys.includes(key), `${key} never spawns`);
      }
      assert.equal(channels, 0, 'no lock is queued or held');
      assert.equal(resultFor('coverage-capture'), undefined, 'no credit');
      assert.equal(h.world.remote, null, 'nothing pushed');
    });
  }

  test('AC-4: a preflight finding spawns no review, so the review cannot lead it', async () => {
    const h = harness({
      deposit: HALTED,
      outputs: { lint: { status: 1, stdout: 'lint finding' } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(h.reviews.length, 0, 'provider never called');
    assert.ok(!stepNames(envelope).includes('review'));
  });

  test('AC-5: a CRITICAL settles only after every preflight check ran', async () => {
    const h = harness({ deposit: HALTED });
    let halted = false;
    const { computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      const out = await computeReview(input);
      halted = true;
      return out;
    };
    const seen = slowLint(h, () => halted);
    const { envelope } = await h.run();
    assert.equal(seen.during, false, 'no review ran beside lint');
    const preflight = envelope.steps.find((s) => s.name === 'preflight');
    assert.equal(preflight.outcome, 'ran');
    const keys = spawned(h.runCommand);
    assert.ok(keys.includes('lint'));
    assert.ok(keys.includes('quality-preview.js'), 'later checks still ran');
    assert.equal(envelope.failedStep, 'review');
  });

  test('AC-7: a review error after a stop is recorded once and stays non-blocking', async () => {
    const h = harness({
      outputs: { 'coverage-capture.js': { status: 1, stdout: 'red suite' } },
    });
    h.deps.computeReview = async () => {
      throw new Error('provider down');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'credited-run');
    assert.equal(
      envelope.steps.filter((s) => s.name === 'review').length,
      1,
      'recorded once',
    );
    assert.equal(envelope.steps.at(-1).outcome, 'error');
  });

  test('AC-7: a halted review appended after a blocked stop leaves the status blocked', async () => {
    const h = harness({
      deposit: HALTED,
      world: gitWorld({ lsRemoteFails: true }),
    });
    let runDone;
    const done = new Promise((resolve) => {
      runDone = resolve;
    });
    const { runCommand, computeReview } = h.deps;
    h.deps.runCommand = async (cmd, args, opts) => {
      const res = await runCommand(cmd, args, opts);
      if (path.basename(args[0] ?? '') === 'coverage-capture.js') runDone();
      return res;
    };
    h.deps.computeReview = async (input) => {
      await done;
      await delay(10);
      return computeReview(input);
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.failedStep, 'push');
    assert.deepEqual(stepNames(envelope).slice(-2), ['push', 'review']);
    assert.equal(envelope.steps.at(-1).outcome, 'failed');
  });

  test('AC-8: on the test depositor the review is computed once against the pre-seat head', async () => {
    const h = mergingHarness({
      scripts: { test: 'x' },
      outputs: {
        'update-crap-baseline.js': { status: 0, stdout: 'seated: 1' },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.headSha, SEATED_HEAD, 'the seat committed');
    assert.deepEqual(h.shas, [MERGED]);
    assert.equal(
      h.reviews.length,
      1,
      'the seat commit starts no second review',
    );
    assert.equal(envelope.steps.filter((s) => s.name === 'review').length, 1);
  });
});

describe('story-handoff — close-identity deposits and post-capture scoring (Story #5937)', () => {
  const callFor = (h, key) => h.runCommand.calls.find((c) => c.key === key);
  test('AC-2: lint deposits through evidence-gate with close lint argv and command hash', async () => {
    const h = harness();
    await h.run();
    const lint = callFor(h, 'lint');
    const closeLint = buildDefaultGates({
      config: configFor(),
      baseBranch: 'main',
      cwd: '/work',
      packageScripts: CAPTURE_SCRIPTS,
    }).find((g) => g.name === 'lint');
    assert.deepEqual(lint.args.slice(1), [
      '--standalone',
      '--scope-id',
      String(STORY),
      '--gate',
      'lint',
      '--worktree',
      '/work',
      '--cwd',
      tempRoot,
      '--',
      closeLint.cmd,
      ...closeLint.args,
    ]);
    assert.deepEqual(resultFor('lint'), {
      digest: digestAt(h.world, HEAD, 'lint'),
      command: npmRun('lint'),
    });
  });

  test('AC-3: typecheck deposits first, with close typecheck argv and command hash', async () => {
    const h = harness();
    await h.run();
    assert.equal(spawned(h.runCommand)[0], 'typecheck');
    const closeTypecheck = buildDefaultGates({
      config: configFor(),
      baseBranch: 'main',
      cwd: '/work',
      packageScripts: CAPTURE_SCRIPTS,
    }).find((g) => g.name === 'typecheck');
    assert.deepEqual(callFor(h, 'typecheck').args.slice(-4), [
      '--',
      closeTypecheck.cmd,
      ...closeTypecheck.args,
    ]);
    assert.deepEqual(resultFor('typecheck'), {
      digest: digestAt(h.world, HEAD, 'typecheck'),
      command: npmRun('typecheck'),
    });
  });

  test('AC-4: a failing typecheck is fix-required naming typecheck, before the suite', async () => {
    const h = harness({ outputs: { typecheck: { status: 2 } } });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.match(stopStep(envelope).detail, /^typecheck finding/);
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
    assert.equal(resultFor('typecheck'), undefined);
  });

  test('AC-6: typecheck: null neither spawns nor deposits typecheck', async () => {
    const h = harness({
      config: configFor({
        project: {
          baseBranch: 'main',
          paths: { tempRoot },
          commands: { typecheck: null },
        },
      }),
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(!spawned(h.runCommand).includes('typecheck'));
    assert.equal(resultFor('typecheck'), undefined);
    assert.equal(envelope.gates.typecheck, 'skipped');
    assert.ok(resultFor('lint'));
  });

  test('AC-2: format deposits the argv close executes after its own scoping', async () => {
    const config = configFor({
      project: {
        baseBranch: 'main',
        paths: { tempRoot },
        commands: { formatCheck: 'npx prettier --check .' },
      },
    });
    const h = harness({ config });
    h.deps.scopeGate = applyChangedFileScope;
    await h.run();
    const format = callFor(h, 'format');
    assert.deepEqual(format.args.slice(-5), [
      '--',
      'npx',
      'prettier',
      '--check',
      '.',
    ]);
  });

  test('AC-2: a disabled or scoped-out format deposits nothing', async () => {
    const disabled = harness({
      config: configFor({
        project: {
          baseBranch: 'main',
          paths: { tempRoot },
          commands: { formatCheck: null },
        },
      }),
    });
    disabled.deps.scopeGate = applyChangedFileScope;
    await disabled.run();
    assert.ok(!spawned(disabled.runCommand).includes('format'));
    const scopedOut = harness();
    await scopedOut.run();
    assert.ok(!spawned(scopedOut.runCommand).includes('format'));
  });

  test('AC-2: biome processing zero scoped files is clean, as close treats it', async () => {
    const h = harness({
      outputs: {
        format: {
          status: 1,
          stdout: 'No files were processed in the specified paths',
        },
      },
    });
    h.deps.scopeGate = ({ gate }) => ({
      gate,
      cmd: gate.cmd,
      args: [...gate.args.slice(0, -1), 'a.css'],
      skip: Boolean(gate.skip),
      tolerateNoFilesProcessed: gate.name === 'format',
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(callFor(h, 'format').args.at(-1), 'a.css');
  });

  test('AC-2: a format scope that cannot resolve is fix-required before any spawn', async () => {
    const h = harness();
    h.deps.scopeGate = () => {
      throw new Error('bad ref');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.match(
      stopStep(envelope).detail,
      /typecheck\/lint\/format gates: bad ref/,
    );
    assert.deepEqual(spawned(h.runCommand), []);
  });

  /** `h` whose evidence-gate children record the pass a real one would. */
  const depositing = (h) => {
    const run = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts) => {
      const res = await run(cmd, args, opts);
      const key = commandKey(cmd, args);
      if (!['typecheck', 'lint'].includes(key) || res.status !== 0) return res;
      recordPass(
        {
          storyId: STORY,
          gateName: key,
          digest: digestAt(h.world, h.world.head, key),
          configHash: npmRun(key),
        },
        { cwd: tempRoot, standalone: true },
      );
      return res;
    };
    return h;
  };

  test('AC-7: a baselines-only seat commit costs no second typecheck, lint or suite, in a re-run or a push hook', async () => {
    const h = depositing(
      harness({
        outputs: {
          'update-crap-baseline.js': [
            { status: 0, stdout: 'seated: 2' },
            { status: 0, stdout: 'seated: 0' },
          ],
        },
      }),
    );
    const { envelope } = await h.run();
    assert.equal(envelope.headSha, SEATED_HEAD);
    assert.equal(hookSkips(h.world, SEATED_HEAD, 'typecheck'), true);
    assert.equal(hookSkips(h.world, SEATED_HEAD, 'lint'), true);
    h.runCommand.calls.length = 0;
    const again = await h.run();
    assert.equal(again.envelope.status, 'ready');
    assert.deepEqual(spawned(h.runCommand), [], 'every pass still holds');
  });

  test('AC-7: with the test depositor a baselines-only commit keeps its suite credit too', async () => {
    const h = harness({ scripts: { test: 'x' } });
    await h.run();
    const record = readRecord();
    delete record.state.results['seat-static'];
    writeFileSync(statePathOf(), JSON.stringify(record));
    h.deps.pruneStaleCrap = async () => {
      h.world.dirty = ['baselines/crap.json'];
      return { pruned: 1 };
    };
    h.runCommand.calls.length = 0;
    const { envelope } = await h.run();
    assert.equal(envelope.headSha, SEATED_HEAD);
    assert.ok(!spawned(h.runCommand).includes('evidence-gate.js'));
    assert.ok(!spawned(h.runCommand).includes('lint'));
    assert.ok(
      spawned(h.runCommand).includes('check-baselines.js'),
      'the rows that commit left behind are still judged',
    );
  });

  test('a seat commit touching anything outside baselines/ keeps no pass', async () => {
    const h = depositing(
      harness({
        outputs: {
          'update-crap-baseline.js': { status: 0, stdout: 'seated: 2' },
        },
      }),
    );
    const run = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts) => {
      const res = await run(cmd, args, opts);
      if (h.world.dirty.length > 0) h.world.dirty.push('src/a.js');
      return res;
    };
    await h.run();
    assert.equal(hookSkips(h.world, SEATED_HEAD, 'lint'), false);
    assert.equal(hookSkips(h.world, SEATED_HEAD, 'typecheck'), false);
  });

  test('AC-4: a CRAP regression in the fresh capture is fix-required and pushes nothing', async () => {
    const h = harness({
      outputs: { 'quality-preview.js --only crap': { status: 1 } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'post-capture');
    assert.match(stopStep(envelope).detail, /quality-preview-crap/);
    assert.ok(envelope.evidencePath);
    assert.ok(!spawned(h.runCommand).includes('git'), 'nothing was pushed');
    assert.equal(h.blocks.length, 0);
    const preview = callFor(h, 'quality-preview.js --only crap');
    assert.deepEqual(preview.args, [
      '.agents/scripts/quality-preview.js',
      '--only',
      'crap',
      '--changed-since',
      'origin/main',
    ]);
  });

  const baselinesConfig = () =>
    configFor({
      delivery: {
        quality: {
          gates: {
            mutation: { enabled: true },
            crap: { enabled: true },
          },
        },
      },
    });

  for (const [gate, kind, step] of [
    ['check-baselines-independent', 'mutation', 'preflight'],
    ['check-baselines-coverage', 'crap', 'post-capture'],
  ]) {
    test(`AC-5: a ${kind} baselines breach names ${gate} and pushes nothing`, async () => {
      const h = harness({
        config: baselinesConfig(),
        outputs: { [`check-baselines.js ${kind}`]: { status: 1 } },
      });
      h.deps.presentBaselines = ['mutation', 'crap'];
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.equal(envelope.failedStep, step);
      const detail = stopStep(envelope).detail;
      assert.match(detail, new RegExp(`${gate} \\(kinds: ${kind}\\)`));
      assert.ok(!spawned(h.runCommand).includes('git'));
    });
  }

  test('a baselines post-capture finding quotes its FAIL, remedy and row lines (#5968 AC-3)', async () => {
    const stdout = [
      '[check-baselines] 1 gate(s) — breaches=0, regressions=1',
      '  - crap: FAIL (breaches=0, regressions=1)',
      '    ↳ remedy: fix the named rows',
      '    · src/a.js::f: crap 3 → 9',
    ].join('\n');
    const h = harness({
      config: baselinesConfig(),
      outputs: { 'check-baselines.js crap': { status: 1, stdout } },
    });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const { envelope } = await h.run();
    assert.equal(
      stopStep(envelope).detail,
      'check-baselines-coverage (kinds: crap) finding (exit 1): - crap: FAIL (breaches=0, regressions=1); ↳ remedy: fix the named rows; · src/a.js::f: crap 3 → 9 — fix and commit, then re-run',
    );
  });

  test('a post-capture CRAP finding quotes its per-file rows, and is unchanged with none (#5968 AC-3)', async () => {
    const rows = harness({
      outputs: {
        'quality-preview.js --only crap': {
          status: 1,
          stdout: '| file | a | b |\n| src/a.js | +4.00 | 1 |',
        },
      },
    });
    const quoted = stopStep((await rows.run()).envelope).detail;
    assert.match(quoted, /\(exit 1\): \| src\/a\.js \| \+4\.00 \| 1 \| — fix/);
    const bare = harness({
      outputs: { 'quality-preview.js --only crap': { status: 1 } },
    });
    assert.equal(
      stopStep((await bare.run()).envelope).detail,
      'quality-preview-crap finding (exit 1) — fix and commit, then re-run',
    );
  });

  test('AC-6: post-capture runs once after depositor and seat, lock-free, and skips at an unchanged head', async () => {
    const h = harness({ config: baselinesConfig() });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const { envelope } = await h.run();
    const post = envelope.steps.find((s) => s.name === 'post-capture');
    assert.equal(post.outcome, 'ran');
    const keys = spawned(h.runCommand);
    assert.deepEqual(keys.slice(keys.indexOf('update-crap-baseline.js') + 1), [
      'quality-preview.js --only crap',
      'check-baselines.js crap',
      'git',
    ]);
    assert.ok(
      keys.indexOf('check-baselines.js mutation') <
        keys.indexOf('coverage-capture.js'),
      'the artifact-free compare runs at preflight',
    );
    const baselines = callFor(h, 'check-baselines.js crap');
    assert.equal(baselines.opts.env.BASELINE_REF, 'origin/main');
    for (const call of h.runCommand.calls.slice(-3, -1)) {
      assert.ok(
        !Object.keys(call.opts.env).some((k) => /LOCK_EVENT/.test(k)),
        'no lock-event channel reaches a post-capture child',
      );
    }
    h.runCommand.calls.length = 0;
    const again = await h.run();
    const rerun = again.envelope.steps.find((s) => s.name === 'post-capture');
    assert.equal(rerun.outcome, 'skipped');
    assert.ok(
      !spawned(h.runCommand).includes('quality-preview.js --only crap'),
    );
  });

  test('AC-7: without a coverage capture no post-capture CRAP runs, but baselines still do', async () => {
    const h = harness({ scripts: { test: 'x' }, config: baselinesConfig() });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const { envelope } = await h.run();
    assert.equal(envelope.depositor, 'test');
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('quality-preview.js --only crap'));
    assert.ok(keys.includes('check-baselines.js mutation'));
    assert.ok(keys.includes('check-baselines.js crap'));
  });
});

describe('story-handoff — an over-budget capture (exit 76, Story #5949)', () => {
  const overBudgetConfig = (onOverBudget) =>
    configFor({
      delivery: {
        quality: {
          gates: {
            mutation: { enabled: true },
            crap: { enabled: true },
            ...(onOverBudget ? { coverage: { onOverBudget } } : {}),
          },
        },
      },
    });
  const overBudget = { 'coverage-capture.js': { status: 76, stdout: '' } };

  test('defer-to-ci settles ready, deposits no credit and skips only the coverage-reading gates', async () => {
    const h = harness({
      config: overBudgetConfig('defer-to-ci'),
      outputs: overBudget,
    });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(envelope.coverage, {
      status: 'deferred',
      reason: 'over-budget',
      policy: 'defer-to-ci',
    });
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(credited.outcome, 'deferred');
    assert.match(credited.detail, /deferred to CI/);
    const keys = spawned(h.runCommand);
    assert.ok(keys.includes('check-baselines.js mutation'));
    for (const reader of [
      'quality-preview.js --only crap',
      'check-baselines.js crap',
      'update-crap-baseline.js',
    ]) {
      assert.ok(!keys.includes(reader), `${reader} must not run`);
    }
    assert.equal(resultFor('coverage-capture').deferred, 'over-budget');
    assert.equal(envelope.gates['coverage-capture'], 'deferred');
    assert.equal(envelope.gates['quality-preview-crap'], 'skipped');
    assert.equal(envelope.gates['check-baselines-coverage'], 'skipped');
    assert.equal(envelope.gates['check-baselines-independent'], 'passed');
  });

  test('the default block policy blocks naming onOverBudget', async () => {
    const h = harness({ config: overBudgetConfig(null), outputs: overBudget });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.failedStep, 'credited-run');
    assert.match(envelope.reason, /onOverBudget/);
    assert.equal(envelope.coverage, undefined);
    assert.equal(h.blocks.length, 1);
  });

  test('a later real capture at the same HEAD re-opens the CRAP seat the deferral skipped', async () => {
    const outputs = { ...overBudget };
    const h = harness({ config: overBudgetConfig('defer-to-ci'), outputs });
    await h.run();
    delete outputs['coverage-capture.js'];
    h.runCommand.calls.length = 0;
    const { envelope } = await h.run();
    assert.equal(envelope.coverage, undefined);
    assert.ok(spawned(h.runCommand).includes('update-crap-baseline.js'));
  });

  test('a timeout still hands back fix-required under defer-to-ci', async () => {
    const h = harness({
      config: overBudgetConfig('defer-to-ci'),
      outputs: { 'coverage-capture.js': { status: 124 } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.match(stopStep(envelope).detail, /timed out/);
  });
});

describe('story-handoff — CI is the suite of record (Story #5955)', () => {
  const postureConfig = (coverage) =>
    configFor({
      delivery: {
        quality: {
          gates: {
            mutation: { enabled: true },
            crap: { enabled: true },
            coverage,
          },
        },
      },
    });
  const withChannelSpy = (h) => {
    let opened = 0;
    h.deps.createLockChannel = () => {
      opened += 1;
      throw new Error('no lock channel may open under suiteOfRecord: ci');
    };
    return () => opened;
  };

  test('settles ready without a lock or a capture, skipping the coverage readers', async () => {
    const h = harness({
      config: postureConfig({
        suiteOfRecord: 'ci',
        ciRatchetCheck: 'coverage-ratchet',
      }),
    });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const channels = withChannelSpy(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(envelope.coverage, {
      status: 'deferred',
      reason: 'suite-of-record-ci',
      policy: 'suite-of-record',
    });
    const credited = envelope.steps.find((s) => s.name === 'credited-run');
    assert.equal(credited.outcome, 'deferred');
    assert.equal(channels(), 0, 'no full-suite lock channel opened');
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('coverage-capture.js'));
    assert.ok(keys.includes('check-baselines.js mutation'));
    for (const reader of [
      'quality-preview.js --only crap',
      'check-baselines.js crap',
      'update-crap-baseline.js',
    ]) {
      assert.ok(!keys.includes(reader), `${reader} must not run`);
    }
  });

  test('blocks naming both keys when no ratchet check is declared', async () => {
    const h = harness({ config: postureConfig({ suiteOfRecord: 'ci' }) });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.failedStep, 'credited-run');
    assert.equal(envelope.reason, 'ci-ratchet-undeclared');
    assert.match(h.blocks[0].detail, /coverage\.suiteOfRecord/);
    assert.match(h.blocks[0].detail, /coverage\.ciRatchetCheck/);
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
  });

  test('the local posture changes nothing', async () => {
    const local = harness({
      config: postureConfig({ suiteOfRecord: 'local' }),
    });
    const { envelope } = await local.run();
    assert.equal(envelope.coverage, undefined);
    assert.ok(spawned(local.runCommand).includes('coverage-capture.js'));
  });

  // the posture defers the `test` depositor too.
  for (const [label, shape, reason] of [
    [
      'a diff with no file under crap.targetDirs',
      { changed: ['docs/decisions.md'] },
      /depositor test \(no changed file under crap\.targetDirs\)/,
    ],
    [
      'an inactive capture',
      { scripts: { test: 'x' } },
      /depositor test \(no active coverage capture\)/,
    ],
  ]) {
    test(`the test depositor on ${label} defers with no suite, lock or credit`, async () => {
      const h = harness({
        config: postureConfig({
          suiteOfRecord: 'ci',
          ciRatchetCheck: 'coverage-ratchet',
        }),
        ...shape,
      });
      const channels = withChannelSpy(h);
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 0);
      assert.equal(envelope.status, 'ready');
      assert.equal(envelope.depositor, 'test');
      assert.deepEqual(envelope.coverage, {
        status: 'deferred',
        reason: 'suite-of-record-ci',
        policy: 'suite-of-record',
      });
      const credited = envelope.steps.find((s) => s.name === 'credited-run');
      assert.equal(credited.outcome, 'deferred');
      assert.match(credited.detail, reason);
      assert.equal(channels(), 0, 'no full-suite lock channel opened');
      const keys = spawned(h.runCommand);
      assert.ok(!keys.includes('evidence-gate.js'), 'no test credit run');
      assert.ok(!keys.includes('coverage-capture.js'));
      assert.ok(!keys.includes('npm'), 'no guard without testChanged');
    });

    test(`the test depositor on ${label} blocks when no ratchet check is declared`, async () => {
      const h = harness({
        config: postureConfig({ suiteOfRecord: 'ci' }),
        ...shape,
      });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 1);
      assert.equal(envelope.depositor, 'test');
      assert.equal(envelope.status, 'blocked');
      assert.equal(envelope.reason, 'ci-ratchet-undeclared');
      assert.ok(!spawned(h.runCommand).includes('evidence-gate.js'));
    });
  }
});

describe('story-handoff — the changed-tests guard under suiteOfRecord: ci (Story #6061)', () => {
  const GUARD = 'npm run test:changed';
  const guardConfig = (testChanged = GUARD) =>
    configFor({
      project: {
        baseBranch: 'main',
        paths: { tempRoot },
        ...(testChanged ? { commands: { testChanged } } : {}),
      },
      delivery: {
        quality: {
          gates: {
            crap: { enabled: true },
            coverage: {
              suiteOfRecord: 'ci',
              ciRatchetCheck: 'coverage-ratchet',
              timeoutMs: 4321,
            },
          },
        },
      },
    });
  const guardHarness = (status, extra = {}) =>
    harness({
      config: guardConfig(),
      outputs: { npm: { status, stdout: 'changed tests' } },
      ...extra,
    });
  const noLock = (h) => {
    h.deps.createLockChannel = () => {
      throw new Error('the guard must not open a full-suite lock channel');
    };
  };
  const credited = (envelope) =>
    envelope.steps.find((s) => s.name === 'credited-run');

  test('AC-1: a red guard ends fix-required with cause changed-tests and pushes nothing', async () => {
    const h = guardHarness(1);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'credited-run');
    assert.equal(envelope.cause, 'changed-tests');
    assert.match(stopStep(envelope).detail, /npm run test:changed/);
    assert.ok(envelope.evidencePath.endsWith('-changed-tests.log'));
    assert.ok(!spawned(h.runCommand).includes('git'), 'nothing was pushed');
    assert.equal(envelope.coverage, undefined, 'no deferral recorded');
  });

  test('a timed-out guard is fix-required with the host-contention wording', async () => {
    const h = guardHarness(124);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.match(stopStep(envelope).detail, /timed out.*host contention/);
    const call = h.runCommand.calls.find((c) => c.key === 'npm');
    assert.equal(call.opts.timeoutMs, 4321, 'bounded by coverage.timeoutMs');
  });

  test('AC-2: a passing guard settles ready, deferred, with no lock and no credit', async () => {
    const h = guardHarness(0);
    noLock(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.coverage.reason, 'suite-of-record-ci');
    assert.match(credited(envelope).detail, /changed-tests guard passed/);
    const call = h.runCommand.calls.find((c) => c.key === 'npm');
    assert.deepEqual(call.args, ['run', 'test:changed']);
    assert.equal(call.opts.cwd, '/work');
    assert.equal(call.opts.env.MANDREL_CHANGED_SINCE, 'origin/main');
    assert.equal(call.opts.env.MANDREL_HANDOFF_STEP, 'credited-run');
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('coverage-capture.js'));
    assert.ok(!keys.includes('evidence-gate.js'), 'no test credit deposited');
    assert.equal(resultFor('coverage-capture').deferred, 'suite-of-record-ci');
  });

  test('AC-3: an over-budget guard (76) or no testChanged leaves the deferral unchanged', async () => {
    for (const h of [
      guardHarness(76),
      harness({ config: guardConfig(null) }),
    ]) {
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 0);
      assert.equal(envelope.status, 'ready');
      assert.equal(credited(envelope).outcome, 'deferred');
      assert.deepEqual(envelope.coverage, {
        status: 'deferred',
        reason: 'suite-of-record-ci',
        policy: 'suite-of-record',
      });
    }
    const none = harness({ config: guardConfig(null) });
    await none.run();
    assert.ok(!spawned(none.runCommand).includes('npm'), 'no guard ran');
  });

  test('AC-4: a held-review CRITICAL aborts the guard and is the finding', async () => {
    const h = harness({
      config: guardConfig(),
      deposit: { halted: true, severity: { critical: 1 } },
    });
    let guardStarted;
    const started = new Promise((resolve) => {
      guardStarted = resolve;
    });
    const { runCommand, computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      await started;
      return computeReview(input);
    };
    h.deps.runCommand = (cmd, args, opts) => {
      if (cmd !== 'npm') return runCommand(cmd, args, opts);
      guardStarted();
      return new Promise((resolve) => {
        opts.signal.addEventListener('abort', () =>
          resolve({ status: 143, stdout: '', stderr: '' }),
        );
      });
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'review');
    assert.equal(credited(envelope).outcome, 'aborted');
    assert.ok(!spawned(h.runCommand).includes('git'), 'nothing was pushed');
    assert.equal(resultFor('changed-tests'), undefined);
  });

  test('the test depositor runs the guard before deferring, and a red guard stops it', async () => {
    const docsOnly = { changed: ['docs/decisions.md'] };
    const green = guardHarness(0, docsOnly);
    noLock(green);
    const { envelope } = await green.run();
    assert.equal(envelope.depositor, 'test');
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.coverage.reason, 'suite-of-record-ci');
    assert.match(credited(envelope).detail, /changed-tests guard passed/);
    const keys = spawned(green.runCommand);
    assert.ok(keys.includes('npm'), 'guard ran');
    assert.ok(!keys.includes('evidence-gate.js'), 'no test credit deposited');
    rmSync(path.join(tempRoot, 'orchestration'), {
      recursive: true,
      force: true,
    });
    const red = guardHarness(1, docsOnly);
    const failed = await red.run();
    assert.equal(failed.envelope.status, 'fix-required');
    assert.equal(failed.envelope.cause, 'changed-tests');
  });

  test('AC-5: a re-run at a head whose guard passed does not run it again', async () => {
    const h = guardHarness(0);
    await h.run();
    h.runCommand.calls.length = 0;
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(!spawned(h.runCommand).includes('npm'), 'guard skipped');
    assert.match(credited(envelope).detail, /guard already passed/);
  });
});

describe('story-handoff — a suite that lost workers to host memory (exit 77, Story #5959)', () => {
  const counts = {
    testsPassed: 812,
    testsFailed: 0,
    workersLost: 2,
    filesAffected: ['a.test.js'],
    peakWorkerRssMb: 1900,
  };
  const countsLine = JSON.stringify({ hostResources: counts });

  for (const [depositor, scripts, key] of [
    ['coverage-capture', CAPTURE_SCRIPTS, 'coverage-capture.js'],
    ['test', { test: 'x' }, 'evidence-gate.js'],
  ]) {
    test(`AC-2: a ${depositor} exit 77 settles blocked host-resources with no credit`, async () => {
      const h = harness({ scripts, outputs: { [key]: { status: 77 } } });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 1);
      assert.equal(envelope.status, 'blocked');
      assert.equal(envelope.depositor, depositor);
      assert.equal(envelope.failedStep, 'credited-run');
      assert.equal(envelope.reason, 'host-resources');
      assert.equal(envelope.hostResources, undefined);
      const { detail } = stopStep(envelope);
      assert.match(detail, /no test failed/);
      assert.match(detail, /fewer workers/);
      assert.match(detail, /larger host/);
      assert.match(detail, /exit 76/);
      assert.match(detail, /defer-to-ci/);
      assert.doesNotMatch(detail, /fix the failing tests/);
      assert.equal(resultFor(depositor), undefined);
      assert.equal(h.blocks.length, 1);
      assert.equal(h.blocks[0].reason, 'host-resources');
      assert.equal(h.frictions.length, 1);
      assert.equal(h.frictions[0].category, 'host-resources');
      assert.equal(h.frictions[0].tool, 'story-handoff');
      assert.equal(h.frictions[0].details.exitCode, 77);
      assert.equal(h.frictions[0].details.depositor, depositor);
      assert.equal(h.frictions[0].details.hostResources, undefined);
    });
  }

  test('AC-3/AC-4: the last counts line reaches the envelope, the detail and the friction record', async () => {
    const stdout = [
      JSON.stringify({ hostResources: { workersLost: 9 } }),
      countsLine,
      'trailing noise',
    ].join('\n');
    const h = harness({
      outputs: { 'coverage-capture.js': { status: 77, stdout } },
    });
    const { envelope } = await h.run();
    assert.deepEqual(envelope.hostResources, counts);
    const { detail } = stopStep(envelope);
    assert.match(
      detail,
      /testsPassed: 812, testsFailed: 0, workersLost: 2, peakWorkerRssMb: 1900/,
    );
    assert.doesNotMatch(detail, /a\.test\.js/);
    assert.match(h.blocks[0].detail, /workersLost: 2/);
    assert.deepEqual(h.frictions[0].details.hostResources, counts);
  });

  for (const [why, stdout] of [
    ['malformed', '{"hostResources": {oops'],
    ['non-object', '{"hostResources": [1, 2]}'],
    ['array', '[{"hostResources": {}}]'],
  ]) {
    test(`AC-3: a ${why} counts line is ignored and the run still blocks`, async () => {
      const h = harness({
        outputs: { 'coverage-capture.js': { status: 77, stdout } },
      });
      const { envelope } = await h.run();
      assert.equal(envelope.reason, 'host-resources');
      assert.equal('hostResources' in envelope, false);
    });
  }

  test('AC-4: a failing friction append never changes the envelope', async () => {
    const h = harness({ outputs: { 'coverage-capture.js': { status: 77 } } });
    h.deps.emitFriction = async () => {
      throw new Error('disk full');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.reason, 'host-resources');
  });

  test('AC-5: a second 124 at the same HEAD points past a plain re-run; the first reads as before', async () => {
    const h = harness({ outputs: { 'coverage-capture.js': { status: 124 } } });
    const first = await h.run();
    assert.equal(first.exitCode, 2);
    assert.match(
      stopStep(first.envelope).detail,
      /^suite timed out \(exit 124\) — usually host contention; re-run the handoff/,
    );
    const second = await h.run();
    assert.equal(second.exitCode, 2);
    const { detail } = stopStep(second.envelope);
    assert.match(detail, /timed out again at this HEAD/);
    assert.match(detail, /coverage\.timeoutMs/);
    assert.match(detail, /exit 76/);
    assert.match(detail, /quieter host/);
    assert.equal(h.frictions.length, 0);
  });
});

// under delivery.close.baseSync "on-conflict" a handoff re-run
// probes before merging; the first invocation always merges.
describe('story-handoff — on-conflict base-merge re-runs (Story #5954)', () => {
  const MERGE_BASE = 'f'.repeat(40);
  const onConflict = () =>
    configFor({ delivery: { close: { baseSync: 'on-conflict' } } });

  function probing(h, probe) {
    const probes = [];
    let syncs = 0;
    const { syncFromBase } = h.deps;
    h.deps.probeBaseSync = async (args) => {
      probes.push(args);
      return probe;
    };
    h.deps.syncFromBase = async (...args) => {
      syncs += 1;
      return syncFromBase(...args);
    };
    return { probes, syncs: () => syncs };
  }

  const baselinesEnv = (h) =>
    h.runCommand.calls.find((c) => c.key === 'check-baselines.js')?.opts.env
      ?.BASELINE_REF;

  test('AC-12: the first invocation always merges and records the settled step', async () => {
    const h = harness({ config: onConflict() });
    const p = probing(h, { skip: true, incoming: 2, mergeBase: MERGE_BASE });
    const { envelope } = await h.run();
    assert.equal(p.probes.length, 0, 'no record yet: no probe');
    assert.equal(p.syncs(), 1);
    assert.equal('baseMerge' in envelope, false);
    const { state } = JSON.parse(
      readFileSync(
        path.join(tempRoot, 'orchestration', `story-handoff-${STORY}.json`),
        'utf8',
      ),
    );
    assert.equal(state.baseMergeSettled, true);
  });

  test('AC-12: a conflict-free, disjoint re-run skips the merge and says so', async () => {
    const h = harness({ config: onConflict() });
    await h.run();
    const p = probing(h, { skip: true, incoming: 2, mergeBase: MERGE_BASE });
    // A new Story commit since: every credit is re-earned on the new head.
    h.world.head = 'e'.repeat(40);
    h.runCommand.calls.length = 0;
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(p.probes.length, 1);
    assert.equal(p.syncs(), 0, 'no merge ran');
    const merge = envelope.steps.find((s) => s.name === 'base-merge');
    assert.equal(merge.outcome, 'skipped');
    assert.match(merge.detail, /conflict-free and disjoint: 2 incoming path/);
    assert.deepEqual(envelope.baseMerge, {
      skipped: 'conflict-free',
      incoming: 2,
    });
    assert.equal(
      baselinesEnv(h),
      MERGE_BASE,
      'check-baselines compares to the merge-base',
    );
  });

  test('a re-run whose probe does not skip merges as before', async () => {
    const h = harness({ config: onConflict() });
    await h.run();
    const p = probing(h, { skip: false, reason: 'intersects', path: 'a.js' });
    const { envelope } = await h.run();
    assert.equal(p.syncs(), 1);
    assert.equal('baseMerge' in envelope, false);
  });

  test('AC-8: unset, a re-run never probes', async () => {
    const h = harness();
    await h.run();
    const p = probing(h, { skip: true, incoming: 2, mergeBase: MERGE_BASE });
    await h.run();
    assert.equal(p.probes.length, 0);
    assert.equal(p.syncs(), 1);
  });
});

describe('story-handoff — seat order, step env and post-seat checks (Story #5960)', () => {
  const lintSkip = (h, sha) => hookSkips(h.world, sha, 'lint');
  const gatesConfig = (gates, handoff) =>
    configFor({
      delivery: {
        quality: { gates },
        ...(handoff ? { handoff } : {}),
      },
    });
  const coverageConfig = (coverage = {}) =>
    gatesConfig({ crap: { enabled: true }, coverage });
  const checksConfig = (overBudget) =>
    gatesConfig(
      { coverage: overBudget ? { onOverBudget: 'defer-to-ci' } : {} },
      { postSeatChecks: [{ cmd: 'consumer-check', args: ['--rows'] }] },
    );

  test('AC-5: on the capture path missing coverage rows seat beside CRAP after the capture and the credit moves to the seat commit', async () => {
    const h = harness({
      config: coverageConfig(),
      outputs: {
        'update-coverage-baseline.js': { status: 0, stdout: 'seated: 2' },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const keys = spawned(h.runCommand);
    assert.deepEqual(
      keys.slice(keys.indexOf('coverage-capture.js') + 1).slice(0, 2),
      ['update-crap-baseline.js', 'update-coverage-baseline.js'],
    );
    const seat = h.runCommand.calls.find(
      (c) => c.key === 'update-coverage-baseline.js',
    );
    assert.deepEqual(seat.args.slice(1), ['--seat-missing']);
    assert.equal(envelope.headSha, SEATED_HEAD);
    assert.equal(
      resultFor('coverage-capture').digest,
      digestAt(h.world, SEATED_HEAD, 'coverage-capture'),
    );
  });

  test('AC-5: no coverage seat on the test path, with the gate disabled, or under a coverage deferral', async () => {
    const runs = [
      harness({ config: coverageConfig(), scripts: { test: 'x' } }),
      harness({ config: coverageConfig({ enabled: false }) }),
      harness({
        config: coverageConfig({ onOverBudget: 'defer-to-ci' }),
        outputs: { 'coverage-capture.js': { status: 76, stdout: '' } },
      }),
    ];
    for (const h of runs) {
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'ready');
      assert.ok(!spawned(h.runCommand).includes('update-coverage-baseline.js'));
    }
  });

  test('AC-6: the CRAP prune runs before preflight, commits, and skips at the same HEAD', async () => {
    const h = harness();
    const order = [];
    h.deps.pruneStaleCrap = async () => {
      order.push('prune');
      h.world.dirty = ['baselines/crap.json'];
      return { pruned: 1 };
    };
    const { runCommand } = h.deps;
    h.deps.runCommand = async (cmd, args, opts) => {
      order.push(commandKey(cmd, args));
      return runCommand(cmd, args, opts);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const staticSeat = envelope.steps.find((s) => s.name === 'seat-static');
    assert.equal(staticSeat.outcome, 'ran');
    assert.deepEqual(order.slice(0, 2), ['prune', 'typecheck']);
    for (const key of ['seat-static', 'preflight']) {
      assert.equal(resultFor(key).digest, digestAt(h.world, SEATED_HEAD, key));
    }
    order.length = 0;
    const again = await h.run();
    const rerun = again.envelope.steps.find((s) => s.name === 'seat-static');
    assert.equal(rerun.outcome, 'skipped');
    assert.ok(!order.includes('prune'));
  });

  test('AC-7: every child gets MANDREL_HANDOFF_STEP for its step, over an inherited value', async () => {
    const h = harness({ config: checksConfig() });
    h.deps.env = { MANDREL_HANDOFF_STEP: 'stale', KEEP: '1' };
    await h.run();
    const stepOf = (key) =>
      h.runCommand.calls.find((c) => c.key === key).opts.env;
    assert.equal(stepOf('npm').MANDREL_HANDOFF_STEP, 'preflight');
    assert.equal(
      stepOf('coverage-capture.js').MANDREL_HANDOFF_STEP,
      'credited-run',
    );
    assert.equal(
      stepOf('update-crap-baseline.js').MANDREL_HANDOFF_STEP,
      'seat',
    );
    assert.equal(stepOf('consumer-check').MANDREL_HANDOFF_STEP, 'post-capture');
    assert.equal(stepOf('git').MANDREL_HANDOFF_STEP, 'push');
    assert.equal(stepOf('git').KEEP, '1');
  });

  test('AC-8: a failing post-seat check is fix-required at post-capture, naming it, and nothing is pushed', async () => {
    const h = harness({
      config: checksConfig(),
      outputs: { 'consumer-check': { status: 1, stdout: 'missing row' } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'post-capture');
    assert.match(stopStep(envelope).detail, /consumer-check --rows/);
    assert.match(envelope.evidencePath, /post-seat-1/);
    const check = h.runCommand.calls.find((c) => c.key === 'consumer-check');
    assert.deepEqual(check.args, ['--rows']);
    assert.ok(!spawned(h.runCommand).includes('git'), 'nothing was pushed');
    assert.equal(lintSkip(h, HEAD), false, 'no lint credit');
  });

  test('AC-9: with post-seat checks declared, lint runs bare and is credited only once they pass at HEAD', async () => {
    const h = harness({ config: checksConfig() });
    const run = h.deps.runCommand;
    let creditedBeforeChecks = null;
    h.deps.runCommand = async (cmd, args, opts) => {
      if (cmd === 'consumer-check') creditedBeforeChecks = lintSkip(h, HEAD);
      return run(cmd, args, opts);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(!spawned(h.runCommand).includes('lint'), 'no evidence-gate lint');
    const lint = h.runCommand.calls.find((c) => c.key === 'npm');
    assert.deepEqual(lint.args, ['run', 'lint']);
    assert.equal(creditedBeforeChecks, false);
    assert.equal(lintSkip(h, HEAD), true);
    assert.equal(resultFor('lint').held, undefined, 'released');
  });

  test('AC-9: a held lint survives a baselines-only seat commit and is recorded for the seated content', async () => {
    const h = harness({
      config: checksConfig(),
      outputs: {
        'update-crap-baseline.js': { status: 0, stdout: 'seated: 1' },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.headSha, SEATED_HEAD);
    assert.equal(lintSkip(h, SEATED_HEAD), true);
    assert.equal(lintSkip(h, HEAD), false);
  });

  test('AC-9: under an over-budget deferral the post-seat checks are skipped and the held lint is recorded at HEAD', async () => {
    const h = harness({
      config: checksConfig(true),
      outputs: { 'coverage-capture.js': { status: 76, stdout: '' } },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(!spawned(h.runCommand).includes('consumer-check'));
    const post = envelope.steps.find((s) => s.name === 'post-capture');
    assert.match(post.detail, /post-seat checks skipped \(coverage deferred\)/);
    assert.equal(lintSkip(h, envelope.headSha), true);
  });

  test('AC-9: with CI as the suite of record the post-seat checks are skipped and the held lint is recorded at HEAD', async () => {
    const h = harness({
      config: gatesConfig(
        {
          coverage: {
            suiteOfRecord: 'ci',
            ciRatchetCheck: 'coverage-ratchet',
          },
        },
        { postSeatChecks: [{ cmd: 'consumer-check', args: ['--rows'] }] },
      ),
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.coverage.reason, 'suite-of-record-ci');
    assert.ok(!spawned(h.runCommand).includes('consumer-check'));
    assert.equal(lintSkip(h, envelope.headSha), true);
  });

  test('AC-9: --report-all releases no held lint, with or without a prior deferral', async () => {
    const overBudget = { status: 76, stdout: '' };
    for (const [deferred, outputs] of [
      [false, { 'consumer-check': { status: 1 } }],
      [true, { 'coverage-capture.js': overBudget }],
    ]) {
      rmSync(path.join(tempRoot, 'orchestration'), {
        recursive: true,
        force: true,
      });
      const config = checksConfig(deferred);
      const h = harness({ config, outputs });
      h.deps.isCaptureFreshFn = () => true;
      await h.run();
      // As if the run had stopped before the release.
      const record = readRecord();
      record.state.results.lint.held = true;
      writeFileSync(statePathOf(), JSON.stringify(record));
      rmSync(path.join(tempRoot, 'temp'), { recursive: true, force: true });
      h.runCommand.calls.length = 0;
      const { envelope } = await runStoryHandoff(
        { storyId: STORY, cwd: '/work', config, reportAll: true },
        h.deps,
      );
      assert.equal(envelope.reportAll, true);
      assert.ok(!spawned(h.runCommand).includes('consumer-check'));
      assert.equal(lintSkip(h, HEAD), false);
    }
  });
});

describe('story-handoff — a held review with no verdict (Story #5982 AC-6)', () => {
  const BLOCKER =
    'code-review produced no verdict for part or all of the diff: run `claude auth login`';

  test('a no-verdict halt settles blocked with the blocker reason and the deposit as evidence', async () => {
    const h = harness({
      deposit: {
        halted: true,
        haltCause: 'no-verdict',
        blockerReason: BLOCKER,
        severity: { critical: 0 },
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.failedStep, 'review');
    const stop = stopStep(envelope);
    assert.equal(stop.detail, BLOCKER);
    assert.equal(stop.reason, 'review-no-verdict');
    assert.equal(stop.evidencePath, '/tmp/story-review.json');
  });

  test('a critical halt still settles fix-required', async () => {
    const h = harness({
      deposit: {
        halted: true,
        haltCause: 'critical',
        severity: { critical: 1 },
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'review');
  });
});

describe('story-handoff — admitted preflight lanes (Story #5997)', () => {
  const RESERVATION = '/locks/reservations/w2-lint';
  // A suite run (a capture's reservation, a lock-off hatch) must not leak in.
  const { MANDREL_SUITE_RESERVATION, MANDREL_FULL_SUITE_LOCK, ...cleanEnv } =
    process.env;
  const lanesHarness = (opts) => {
    const h = harness(opts);
    h.deps.env = cleanEnv;
    return h;
  };
  const lanesConfig = (execution = {}, project = {}) =>
    configFor({
      project: { baseBranch: 'main', paths: { tempRoot }, ...project },
      delivery: { execution: { preflightConcurrency: 2, ...execution } },
    });
  const gateOf = (args) => args[args.indexOf('--gate') + 1];
  /** An admission double: `answer(check)` is a miss exit code, else it spawns. */
  const admission = (h, answer = () => null) => {
    const calls = [];
    h.deps.admitSuite = async (opts, spawn) => {
      calls.push(opts);
      const miss = answer(opts);
      if (miss !== null) return miss;
      return spawn({
        lockWaitMs: 0,
        env: { MANDREL_SUITE_RESERVATION: RESERVATION },
      });
    };
    return calls;
  };
  const progressLines = (h) => {
    const lines = [];
    h.deps.progress = (tag, msg) => lines.push({ tag, msg });
    return lines;
  };
  const preflightOf = (envelope) =>
    envelope.steps.find((s) => s.name === 'preflight');
  const reservationOf = (h, key) =>
    h.runCommand.calls.find((c) => c.key === key).opts.env
      .MANDREL_SUITE_RESERVATION;

  test('AC-1: unset or 1 makes no admission call and adds no step field', async () => {
    for (const [i, config] of [
      configFor(),
      lanesConfig({ preflightConcurrency: 1 }),
    ].entries()) {
      const h = lanesHarness({ config });
      h.deps.logDir = path.join(tempRoot, `orchestration-${i}`);
      const calls = admission(h);
      const { envelope } = await h.run();
      assert.equal(calls.length, 0);
      assert.equal(envelope.status, 'ready');
      assert.ok(!('concurrency' in preflightOf(envelope)));
      assert.deepEqual(spawned(h.runCommand).slice(0, 3), [
        'typecheck',
        'lint',
        'quality-preview.js',
      ]);
    }
  });

  test('AC-3/AC-9: an admitted lane runs lint under close argv with the reservation env', async () => {
    const h = lanesHarness({ config: lanesConfig() });
    const calls = admission(h);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(calls.length, 1);
    const lint = h.runCommand.calls.find((c) => c.key === 'lint');
    assert.deepEqual(
      calls[0].argv,
      lint.args.slice(lint.args.indexOf('--') + 1),
    );
    assert.deepEqual(calls[0].lockOptions, { waitMs: 0 });
    assert.equal(reservationOf(h, 'lint'), RESERVATION);
    assert.equal(reservationOf(h, 'typecheck'), undefined);
    assert.deepEqual(preflightOf(envelope).concurrency, {
      requested: 2,
      admitted: ['lint'],
    });
    assert.equal(typeof preflightOf(envelope).durationMs, 'number');
  });

  test('AC-4: only deposited close-independent gates reach an admitted lane', async () => {
    const h = lanesHarness({
      config: lanesConfig({ preflightConcurrency: 4 }),
    });
    const calls = admission(h);
    await h.run();
    const admittedGates = calls.map((c) =>
      gateOf(
        h.runCommand.calls.find(
          (x) =>
            x.args.indexOf('--') !== -1 &&
            x.args.slice(x.args.indexOf('--') + 1).join(' ') ===
              c.argv.join(' '),
        ).args,
      ),
    );
    assert.deepEqual(admittedGates, ['lint']);
    assert.equal(reservationOf(h, 'quality-preview.js'), undefined);
  });

  test('AC-4: eligibility is exactly a deposit plus close independent-gate predicate', async () => {
    const { runPreflightLanes } = await import(
      '../../.agents/scripts/lib/orchestration/preflight-lanes.js'
    );
    const deposit = { cmd: 'npm', args: ['run', 'x'] };
    const keys = [
      'quality-preview',
      ...STANDALONE_RATCHETS.map((r) => r.key),
      'typecheck',
      'lint',
      'format',
    ];
    const checks = [
      ...keys.map((key) => ({ key, deposit })),
      { key: 'lint', held: true },
    ];
    const admittedKeys = [];
    const ctx = {
      progress: () => {},
      admitSuite: async (_opts, spawn) => spawn({ env: {} }),
    };
    const run = await runPreflightLanes(ctx, checks, 9, async (check, env) => {
      if (env) admittedKeys.push(check.key);
      return null;
    });
    assert.deepEqual(run.admitted, ['typecheck', 'lint', 'format']);
    assert.deepEqual(admittedKeys.sort(), ['format', 'lint', 'typecheck']);
  });

  for (const exit of [75, 78]) {
    test(`AC-5: a miss (exit ${exit}) hands the check to the base lane and retires the lane`, async () => {
      const config = lanesConfig(
        {},
        { commands: { formatCheck: 'npx prettier --check .' } },
      );
      const h = lanesHarness({ config });
      h.deps.scopeGate = applyChangedFileScope;
      const lines = progressLines(h);
      const calls = admission(h, () => exit);
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'ready');
      assert.equal(calls.length, 1, 'the retired lane admits nothing else');
      const keys = spawned(h.runCommand);
      for (const key of ['typecheck', 'lint', 'format']) {
        assert.equal(keys.filter((k) => k === key).length, 1, key);
        assert.equal(reservationOf(h, key), undefined, key);
      }
      assert.deepEqual(keys.slice(0, 3), ['typecheck', 'lint', 'format']);
      assert.ok(
        lines.some(
          (l) =>
            l.tag === 'preflight' &&
            new RegExp(`lint back to the serial lane: .*exit ${exit}`).test(
              l.msg,
            ),
        ),
      );
      assert.deepEqual(preflightOf(envelope).concurrency.admitted, []);
    });
  }

  test('AC-6: findings settle in check order when completion order differs', async () => {
    const h = lanesHarness({
      config: lanesConfig(),
      outputs: {
        typecheck: { status: 2, stdout: 'error TS1: bad' },
        lint: { status: 1, stdout: 'lint error' },
      },
    });
    admission(h);
    const run = h.deps.runCommand;
    const finished = [];
    h.deps.runCommand = async (cmd, args, opts) => {
      const key = commandKey(cmd, args);
      if (key === 'typecheck') await new Promise((r) => setTimeout(r, 30));
      const res = await run(cmd, args, opts);
      finished.push(key);
      return res;
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.ok(
      finished.indexOf('lint') < finished.indexOf('typecheck'),
      'lint completes first',
    );
    const step = stopStep(envelope);
    assert.deepEqual(
      step.findings.map((f) => f.check),
      ['typecheck', 'lint'],
    );
    assert.match(step.detail, /^typecheck finding[^\n]*\nlint finding/);
    assert.match(envelope.evidencePath, /preflight-typecheck\.log$/);
    // the first finding in check order names the cause.
    assert.equal(envelope.cause, 'other');
    assert.equal(typeof step.durationMs, 'number');
    assert.ok(spawned(h.runCommand).includes('quality-preview.js'));
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
  });

  const serialCases = [
    ['fullSuiteLock: false', { fullSuiteLock: false }, {}, /admission is off/],
    [
      'MANDREL_FULL_SUITE_LOCK=0',
      {},
      { MANDREL_FULL_SUITE_LOCK: '0' },
      /admission is off/,
    ],
    [
      'an inherited reservation',
      {},
      { MANDREL_SUITE_RESERVATION: RESERVATION },
      /inside a suite reservation/,
    ],
  ];
  for (const [label, execution, env, why] of serialCases) {
    test(`AC-7: ${label} runs serially with one line naming why`, async () => {
      const h = lanesHarness({ config: lanesConfig(execution) });
      h.deps.env = { ...cleanEnv, ...env };
      const lines = progressLines(h);
      const calls = admission(h);
      const { envelope } = await h.run();
      assert.equal(calls.length, 0);
      assert.ok(!('concurrency' in preflightOf(envelope)));
      const named = lines.filter(
        (l) => l.tag === 'preflight' && /running serially/.test(l.msg),
      );
      assert.equal(named.length, 1);
      assert.match(named[0].msg, why);
      assert.deepEqual(spawned(h.runCommand).slice(0, 3), [
        'typecheck',
        'lint',
        'quality-preview.js',
      ]);
    });
  }

  test('a check that throws inside its reservation escapes once, not handed back', async () => {
    const h = lanesHarness({ config: lanesConfig() });
    admission(h);
    const lines = progressLines(h);
    const run = h.deps.runCommand;
    const lintCalls = [];
    h.deps.runCommand = async (cmd, args, opts) => {
      if (commandKey(cmd, args) !== 'lint') return run(cmd, args, opts);
      lintCalls.push(opts.env.MANDREL_SUITE_RESERVATION);
      throw new Error('spawn ENOENT');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'other');
    assert.match(stopStep(envelope).detail, /spawn ENOENT/);
    assert.deepEqual(lintCalls, [RESERVATION]);
    assert.ok(!lines.some((l) => /back to the serial lane/.test(l.msg)));
  });

  test('an admission that throws before spawning hands the check to the base lane', async () => {
    const h = lanesHarness({ config: lanesConfig() });
    h.deps.admitSuite = async () => {
      throw new Error('lock dir gone');
    };
    const lines = progressLines(h);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(spawned(h.runCommand).filter((k) => k === 'lint').length, 1);
    assert.equal(reservationOf(h, 'lint'), undefined);
    assert.ok(
      lines.some((l) =>
        /lint back to the serial lane: admission failed: lock dir gone/.test(
          l.msg,
        ),
      ),
    );
  });
});

/**
 * Every handoff run leaves one signal naming its stopping step,
 * cause and per-step time; the envelope carries the same cause and attempt.
 */
describe('story-handoff — per-run telemetry (Story #5970)', () => {
  const records = () => {
    const file = signalsFile(null, STORY, configFor());
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((r) => r.phase === 'handoff');
  };
  const failing = { outputs: { lint: { status: 1, stdout: 'lint finding' } } };
  const crapOn = () =>
    configFor({
      delivery: { quality: { gates: { crap: { enabled: true } } } },
    });

  test('AC-1: every step carries an integer durationMs; only a credit-reused skip carries skippedByCredit', async () => {
    const h = harness();
    const first = await h.run();
    for (const step of first.envelope.steps) {
      assert.ok(Number.isInteger(step.durationMs), step.name);
      assert.equal(step.skippedByCredit, undefined, step.name);
    }
    const seat = first.envelope.steps.find((s) => s.name === 'seat');
    assert.equal(seat.outcome, 'skipped', 'seated: 0 is a plain skip');
    const rerun = await h.run();
    const byName = Object.fromEntries(
      rerun.envelope.steps.map((s) => [s.name, s]),
    );
    for (const name of ['preflight', 'credited-run', 'seat', 'post-capture']) {
      assert.equal(byName[name].skippedByCredit, true, name);
    }
    assert.equal(byName.push.outcome, 'skipped');
    assert.equal(byName.push.skippedByCredit, undefined, 'origin at HEAD');
  });

  test('AC-1: a held review that already matches the diff is a credit skip, timed by reviewMs', async () => {
    const h = harness({ heldDeposit: { halted: false, severity: null } });
    const { envelope } = await h.run();
    const review = envelope.steps.find((s) => s.name === 'review');
    assert.equal(review.skippedByCredit, true);
    assert.equal(review.durationMs, envelope.reviewMs);
  });

  test('AC-2/AC-5: three fix-required runs append one retry each, attempts 1, 2 and 3', async () => {
    const h = harness(failing);
    const envelopes = [];
    for (let i = 0; i < 3; i += 1) envelopes.push((await h.run()).envelope);
    const written = records();
    assert.deepEqual(
      written.map((r) => r.details.attempt),
      [1, 2, 3],
    );
    assert.deepEqual(
      envelopes.map((e) => e.attempt),
      [1, 2, 3],
    );
    for (const [i, record] of written.entries()) {
      assert.equal(validateSignal(record).valid, true);
      assert.equal(record.kind, 'retry');
      assert.equal(record.emitter.tool, 'story-handoff');
      assert.equal(record.details.status, 'fix-required');
      assert.equal(record.details.failedStep, 'preflight');
      assert.equal(record.details.cause, 'lint');
      assert.equal(record.details.check, 'lint');
      assert.equal(envelopes[i].cause, 'lint');
      assert.ok(Number.isInteger(record.details.stepDurationsMs.preflight));
    }
  });

  test('a step that throws still settles fix-required with one retry signal', async () => {
    const h = harness();
    const run = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts) => {
      if (commandKey(cmd, args) === 'lint') throw new Error('spawn EAGAIN');
      return run(cmd, args, opts);
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'other');
    assert.match(stopStep(envelope).detail, /spawn EAGAIN/);
    const written = records();
    assert.equal(written.length, 1);
    assert.equal(written[0].kind, 'retry');
    assert.equal(written[0].details.cause, 'other');
  });

  test('a throwing block dep still writes the envelope and the signal', async () => {
    const h = harness({ world: gitWorld({ lsRemoteFails: true }) });
    h.deps.block = async () => {
      throw new Error('provider down');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(records().length, 1);
  });

  test('AC-4: a ready run appends one trace record with suite timings and no retry', async () => {
    const { envelope } = await harness().run();
    const written = records();
    assert.equal(written.length, 1);
    const [record] = written;
    assert.equal(validateSignal(record).valid, true);
    assert.equal(record.kind, 'trace');
    assert.equal(record.details.status, 'ready');
    assert.equal(record.details.attempt, 1);
    assert.equal(envelope.attempt, 1);
    assert.equal(envelope.cause, undefined);
    assert.ok('suiteTimings' in record.details);
    assert.ok(Number.isInteger(record.details.stepDurationsMs['credited-run']));
    assert.equal(record.details.reviewMs, envelope.reviewMs);
  });

  test('AC-6: a throwing writer or reader leaves status and exit code unchanged', async () => {
    for (const opts of [{}, failing]) {
      const baseline = await harness(opts).run();
      const h = harness(opts);
      h.deps.writeSignal = async () => {
        throw new Error('disk gone');
      };
      h.deps.readSignals = async () => {
        throw new Error('disk gone');
      };
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, baseline.exitCode);
      assert.equal(envelope.status, baseline.envelope.status);
      assert.equal(envelope.attempt, null);
    }
  });

  test('AC-7: no record carries a file path; the evidence path stays in the envelope', async () => {
    const { envelope } = await harness(failing).run();
    assert.ok(envelope.evidencePath);
    const [record] = records();
    const strings = JSON.stringify(record.details).match(/"[^"]*"/g) ?? [];
    assert.ok(
      strings.every((str) => !/[\\/]/.test(str)),
      `no path in ${JSON.stringify(record.details)}`,
    );
  });

  const HALTED = { halted: true, severity: { critical: 1 } };
  const gitFails = (stdout) => ({ outputs: { git: { status: 1, stdout } } });
  const causes = [
    ['an uncommitted tree', {}, 'precheck', (h) => (h.world.dirty = ['x.js'])],
    ['the wrong branch', { world: gitWorld({ branch: 'main' }) }, 'precheck'],
    [
      'an unresolved HEAD',
      {},
      'precheck',
      (h) => {
        const { git } = h.deps;
        h.deps.git = (cwd, ...args) =>
          args[0] === 'rev-parse' ? { status: 128 } : git(cwd, ...args);
      },
    ],
    [
      'a merge conflict',
      { sync: { synced: false, kind: 'conflict', conflictFiles: ['a.js'] } },
      'base-merge-conflict',
    ],
    [
      'a missing merge driver',
      { sync: { synced: false, kind: 'merge-driver-missing', stderr: 'x' } },
      'merge-driver-unregistered',
    ],
    [
      'an unfetchable base',
      { sync: { synced: false, kind: 'fetch-failed', stderr: 'x' } },
      'base-branch-unconfirmed',
    ],
    [
      'another merge failure',
      { sync: { synced: false, kind: 'weird', stderr: 'x' } },
      'base-merge-failed',
    ],
    ...[
      [75, 'lock-wait-expired'],
      [78, 'host-admission'],
      [124, 'suite-timeout'],
      [1, 'red-suite'],
      [76, 'capture-over-budget'],
      [77, 'other'],
    ].map(([status, cause]) => [
      `a credited run exiting ${status}`,
      { outputs: { 'coverage-capture.js': { status, stdout: '' } } },
      cause,
    ]),
    [
      'a credited run with no credit signal',
      { outputs: { 'coverage-capture.js': { status: 0, stdout: 'hm' } } },
      'no-credit-signal',
    ],
    [
      'a refused seat',
      {
        outputs: {
          'update-crap-baseline.js': { status: 1, stdout: '' },
        },
      },
      'seat-refused',
    ],
    [
      'a failed seat commit',
      {
        outputs: {
          'update-crap-baseline.js': { status: 0, stdout: 'seated: 1' },
        },
      },
      'seat-commit-failed',
      (h) => {
        const { git } = h.deps;
        h.deps.git = (cwd, ...args) =>
          args[0] === 'commit'
            ? { status: 1, stdout: '', stderr: 'nope' }
            : git(cwd, ...args);
      },
    ],
    [
      'a post-capture finding',
      () => ({
        config: crapOn(),
        outputs: {
          'quality-preview.js --only crap': { status: 1, stdout: '' },
        },
      }),
      'post-capture',
    ],
    [
      'an unreachable remote',
      { world: gitWorld({ lsRemoteFails: true }) },
      'remote-unreachable',
    ],
    [
      'a rejected push',
      gitFails(' ! [remote rejected] story-5518 -> story-5518 (declined)'),
      'push-rejected',
    ],
    [
      'a branch behind its remote',
      gitFails(
        ' ! [rejected]        story-5518 -> story-5518 (non-fast-forward)',
      ),
      'ref-behind',
    ],
    [
      'a failing pre-push hook',
      gitFails('husky - pre-push failed'),
      'push-hook',
    ],
    [
      'an unconfirmed push',
      { outputs: { git: { status: 0, keepRemote: true } } },
      'push-unconfirmed',
    ],
    ['a held review CRITICAL', { deposit: HALTED }, 'review-critical'],
  ];
  for (const [label, given, cause, arrange] of causes) {
    test(`AC-3: ${label} records cause ${cause}`, async () => {
      const opts = typeof given === 'function' ? given() : given;
      const h = harness(opts);
      arrange?.(h);
      const { envelope } = await h.run();
      assert.equal(envelope.cause, cause, stopStep(envelope)?.detail);
      const [record] = records();
      assert.equal(record.kind, 'retry');
      assert.equal(record.details.cause, cause);
      assert.equal(record.details.failedStep, envelope.failedStep);
    });
  }

  test('AC-3: a ratchet finding records ratchet with its check key', async () => {
    const cwd = path.join(tempRoot, 'wt');
    mkdirSync(path.join(cwd, 'baselines'), { recursive: true });
    writeFileSync(path.join(cwd, 'baselines', 'arch-cycles.json'), '{}');
    const h = harness({
      cwd,
      outputs: {
        'check-arch-cycles.js': {
          status: 1,
          stdout: '+ a.js -> b.js\n[arch-cycles] added=1 (gate fail)',
        },
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'ratchet');
    const [record] = records();
    assert.equal(record.details.cause, 'ratchet');
    assert.equal(record.details.check, 'arch-cycles');
  });

  test('AC-3: a CRITICAL that aborts the credited run records review-critical', async () => {
    const h = harness({ deposit: HALTED });
    const { computeReview } = h.deps;
    let captureStarted;
    const started = new Promise((resolve) => {
      captureStarted = resolve;
    });
    h.deps.runCommand = (cmd, args, opts) => {
      if (path.basename(args[0] ?? '') !== 'coverage-capture.js') {
        return h.runCommand(cmd, args, opts);
      }
      captureStarted();
      return new Promise((resolve) =>
        opts.signal.addEventListener('abort', () =>
          resolve({ status: 143, stdout: '', stderr: '' }),
        ),
      );
    };
    h.deps.computeReview = async (input) => {
      await started;
      return computeReview(input);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.failedStep, 'review');
    assert.equal(
      envelope.steps.find((s) => s.name === 'credited-run').outcome,
      'aborted',
    );
    assert.equal(envelope.cause, 'review-critical');
  });
});

describe('story-handoff — every finding in one run (Story #6031)', () => {
  const twoGateConfig = () =>
    configFor({
      delivery: {
        quality: {
          gates: {
            mutation: { enabled: true },
            duplication: { enabled: true },
            crap: { enabled: true },
          },
        },
      },
    });
  const failing = { status: 1, stdout: '' };

  test('AC-2: a duplication regression settles from the fast lane, before lint or any suite (#6099 AC-11)', async () => {
    const h = harness({
      config: twoGateConfig(),
      outputs: {
        lint: failing,
        'check-baselines.js mutation,duplication': {
          status: 1,
          stdout: '- duplication: FAIL (lib/a.js 1% → 9%)',
        },
      },
    });
    h.deps.presentBaselines = ['mutation', 'duplication'];
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'ratchet');
    const { detail } = stopStep(envelope);
    assert.match(detail, /check-baselines-independent \(kinds: /);
    assert.match(detail, /duplication: FAIL \(lib\/a\.js 1% → 9%\)/);
    assert.doesNotMatch(detail, /lint finding/);
    const keys = spawned(h.runCommand);
    for (const key of ['typecheck', 'lint', 'quality-preview.js']) {
      assert.ok(!keys.includes(key), `${key} never spawns`);
    }
    assert.ok(!keys.includes('coverage-capture.js'));
    assert.equal(h.reviews.length, 0, 'no held review starts');
  });

  test('AC-3: several failing post-capture gates and post-seat checks settle one fix-required', async () => {
    const config = twoGateConfig();
    config.delivery.handoff = {
      postSeatChecks: [{ cmd: 'consumer-check', args: [] }],
    };
    const h = harness({
      config,
      outputs: {
        'quality-preview.js --only crap': failing,
        'check-baselines.js crap': failing,
        'consumer-check': failing,
      },
    });
    h.deps.presentBaselines = ['crap'];
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'post-capture');
    const { detail, findings } = stopStep(envelope);
    assert.match(detail, /quality-preview-crap/);
    assert.match(detail, /check-baselines-coverage/);
    assert.match(detail, /consumer-check/);
    assert.equal(findings.length, 3);
  });

  test('a deferred capture still gets the preflight compare and no artifact reader', async () => {
    const config = twoGateConfig();
    config.delivery.quality.gates.coverage = { onOverBudget: 'defer-to-ci' };
    const h = harness({ config });
    h.deps.presentBaselines = ['mutation', 'crap'];
    const { runCommand } = h.deps;
    h.deps.runCommand = async (cmd, args, opts) =>
      commandKey(cmd, args) === 'coverage-capture.js'
        ? { status: 76, stdout: '', stderr: '' }
        : runCommand(cmd, args, opts);
    const { envelope } = await h.run();
    const keys = spawned(h.runCommand);
    assert.ok(keys.some((k) => /check-baselines\.js mutation/.test(k)));
    assert.ok(!keys.includes('check-baselines.js crap'));
    assert.ok(envelope.steps.some((s) => s.name === 'post-capture'));
  });

  test('AC-4: seat-static commits pruned rows before preflight, under the baseline-refresh subject', async () => {
    const h = harness();
    const prunes = [];
    h.deps.pruneStaleCrap = async (args) => {
      prunes.push(args);
      h.world.dirty = ['baselines/crap.json'];
      return { pruned: 2 };
    };
    const { envelope } = await h.run();
    assert.equal(prunes[0].baseRef, 'origin/main');
    assert.match(prunes[0].writePath, /baselines[/\\]crap\.json$/);
    const commit = h.world.calls.find((c) => c[0] === 'commit');
    assert.match(commit[2], /^chore\(baselines\): baseline-refresh: /);
    const seat = envelope.steps.find((s) => s.name === 'seat-static');
    assert.match(commit[2], /drop rows of removed methods/);
    assert.match(seat.detail, /pruned 2 row/);
  });

  test('a prune refusal is fix-required at seat-static; a disabled gate never prunes', async () => {
    const h = harness();
    h.deps.pruneStaleCrap = async () => {
      throw new SeatRefusal('[CRAP] behind');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'seat-static');
    assert.equal(envelope.cause, 'seat-refused');

    const off = harness({
      config: configFor({
        delivery: { quality: { gates: { crap: { enabled: false } } } },
      }),
    });
    off.deps.pruneStaleCrap = async () => {
      throw new Error('must not run');
    };
    assert.equal((await off.run()).envelope.status, 'ready');
  });

  const reportAll = (h) =>
    runStoryHandoff(
      {
        storyId: STORY,
        cwd: h.cwd ?? '/work',
        config: h.config,
        reportAll: true,
      },
      h.deps,
    );

  test('AC-7: --report-all lists preflight and post-capture findings; no suite, commit, push, credit or review', async () => {
    const config = twoGateConfig();
    const h = harness({
      config,
      outputs: {
        npm: failing,
        'quality-preview.js': failing,
        'quality-preview.js --only crap': failing,
        'check-baselines.js crap': failing,
      },
    });
    Object.assign(h, { config });
    h.deps.presentBaselines = ['crap'];
    h.deps.isCaptureFreshFn = () => true;
    h.deps.pruneStaleCrap = async () => {
      throw new Error('report-all must not prune');
    };
    const { envelope, exitCode } = await reportAll(h);
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.deepEqual(stepNames(envelope), ['preflight', 'post-capture']);
    assert.deepEqual(
      envelope.findings.map((f) => f.check),
      [
        'typecheck',
        'lint',
        'quality-preview',
        'quality-preview-crap',
        'check-baselines-coverage',
      ],
    );
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('coverage-capture.js'));
    assert.ok(!keys.includes('evidence-gate.js'));
    assert.ok(!keys.includes('git'));
    assert.ok(!keys.some((k) => /^update-/.test(k)));
    assert.ok(!h.world.calls.some((c) => c[0] === 'commit'));
    assert.equal(h.reviews.length, 0);
    assert.equal(envelope.review, null);
    assert.ok(
      h.runCommand.calls
        .filter((c) => c.key === 'npm')
        .every((c) => !c.args.join(' ').includes('evidence-gate.js')),
    );
    assert.equal(lintDepositCount(h), 0);
    assert.ok(
      !existsSync(
        path.join(
          tempRoot,
          'orchestration',
          `story-handoff-${STORY}-state.json`,
        ),
      ),
    );
  });

  const lintDepositCount = (h) =>
    h.runCommand.calls.filter((c) =>
      c.args.some((a) => String(a).endsWith('evidence-gate.js')),
    ).length;

  test('--report-all with no fresh artifact skips the coverage readers, and a clean run still ends fix-required', async () => {
    const config = twoGateConfig();
    const h = harness({ config });
    Object.assign(h, { config });
    h.deps.isCaptureFreshFn = () => false;
    const { envelope, exitCode } = await reportAll(h);
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'report-all');
    assert.equal(envelope.findings.length, 1);
    const post = envelope.steps.find((s) => s.name === 'post-capture');
    assert.equal(post.outcome, 'skipped');
  });

  test('--report-all reaches the engine from the CLI flag', async () => {
    let seen;
    await runStoryHandoffCli(['--story', '7', '--cwd', '/w', '--report-all'], {
      resolveConfigImpl: () => ({}),
      runHandoffImpl: async (input) => {
        seen = input;
        return { envelope: {}, exitCode: 2 };
      },
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.equal(seen.reportAll, true);
  });
});

describe('story-handoff — duplication is scored by the baseline compare alone', () => {
  const COMPARE = 'check-baselines.js mutation,duplication';
  const { MANDREL_SUITE_RESERVATION, MANDREL_FULL_SUITE_LOCK, ...cleanEnv } =
    process.env;
  /** A harness with both artifact-free kinds and `lanes` preflight lanes. */
  const laneHarness = (lanes, opts = {}) => {
    const config = configFor({
      delivery: {
        execution: { preflightConcurrency: lanes },
        quality: {
          gates: {
            mutation: { enabled: true },
            duplication: { enabled: true },
          },
        },
      },
    });
    const h = harness({ config, ...opts });
    h.deps.env = cleanEnv;
    h.deps.presentBaselines = ['mutation'];
    h.deps.admitSuite = async (_opts, spawn) =>
      spawn({ lockWaitMs: 0, env: {} });
    return { ...h, config };
  };

  for (const lanes of [1, 3]) {
    test(`with ${lanes} lane(s) the steps keep one order, and no step commits`, async () => {
      const h = laneHarness(lanes);
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'ready');
      assert.equal(envelope.headSha, HEAD, 'no commit moved HEAD');
      assert.deepEqual(stepNames(envelope), [
        'base-merge',
        'seat-static',
        'preflight',
        'bank-lower-baselines',
        'credited-run',
        'seat',
        'post-capture',
        'push',
        'review',
      ]);
      const keys = spawned(h.runCommand);
      assert.equal(keys[0], COMPARE, 'the fast lane scores every kind at once');
      assert.equal(keys.filter((k) => k === COMPARE).length, 1);
      assert.equal(envelope.gates['check-baselines-independent'], 'passed');
      assert.ok(resultFor('check-baselines-independent'));
    });

    test(`with ${lanes} lane(s) a rise settles from the fast lane, quoting the file and its clone`, async () => {
      const row = '· lib/a.js: duplicatedLines 0 → 12, shared with lib/b.js';
      const h = laneHarness(lanes, {
        outputs: { [COMPARE]: { status: 4, stdout: `    ${row}\n` } },
      });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 2);
      assert.equal(envelope.failedStep, 'preflight');
      assert.ok(stopStep(envelope).detail.includes(row));
      assert.deepEqual(spawned(h.runCommand), [COMPARE]);
    });
  }
});

describe('story-handoff — a new commit clears the handoff’s own review-cap block', () => {
  const FIX = 'c'.repeat(40);
  const critical = { id: 'c1', severity: 'critical', title: 'gap' };
  const CAPPED = {
    deposit: {
      halted: true,
      haltCause: 'critical',
      severity: { critical: 1 },
    },
    history: {
      runs: [1, 2].map(() => ({ headSha: HEAD, findings: [critical] })),
      overridden: [],
    },
  };

  /** One Story on GitHub: labels, the events they leave, and comments. */
  function storyOnGitHub() {
    const story = {
      labels: ['type::story', 'agent::executing'],
      events: [],
      comments: [],
      nextId: 1,
      failing: new Set(),
      calls: [],
    };
    const call = (name) => {
      story.calls.push(name);
      if (story.failing.has(name)) throw new Error(`${name} refused`);
    };
    story.set = (label) => {
      if (story.labels.includes(label)) return;
      story.labels = ['type::story', label];
      story.events.push({
        id: story.nextId++,
        event: 'labeled',
        label: { name: label },
      });
    };
    story.comment = (body) => {
      const id = story.nextId++;
      story.comments.push({ id, body });
      return { commentId: id };
    };
    story.provider = {
      getTicket: async () => {
        call('getTicket');
        return { id: STORY, labels: [...story.labels] };
      },
      getTicketEvents: async () => {
        call('getTicketEvents');
        return [...story.events];
      },
      getTicketComments: async () => [...story.comments],
      postComment: async (_id, { body }) => story.comment(body),
      updateTicket: async (_id, { labels }) => {
        call('updateTicket');
        story.set(labels.add[0]);
      },
    };
    story.state = () => story.labels.at(-1);
    return story;
  }

  /** A handoff over `story` at `head`; `newer` is what the branch gained. */
  function handoffOn(story, { head = HEAD, newer = head !== HEAD, ...rest }) {
    const world = gitWorld({ head, ...rest.world });
    const { git } = world;
    world.git = (cwd, ...args) =>
      args[0] === 'rev-list' && args.at(-1).endsWith('..HEAD')
        ? { status: 0, stdout: newer ? `${head}\n` : '' }
        : git(cwd, ...args);
    const h = harness({ ...rest, world });
    delete h.deps.block;
    h.deps.createProviderFn = () => story.provider;
    h.log = [];
    h.deps.progress = (tag, msg) => h.log.push(`${tag} ${msg}`);
    return h;
  }

  async function cappedStory(prepare = () => {}) {
    const story = storyOnGitHub();
    prepare(story);
    const { envelope } = await handoffOn(story, CAPPED).run();
    assert.equal(envelope.cause, 'review-cap');
    assert.equal(story.state(), 'agent::blocked');
    return story;
  }

  test('the Story is executing again before its body is read, and the log says so', async () => {
    const story = await cappedStory();
    const h = handoffOn(story, { head: FIX });
    let seen;
    h.deps.readContract = async () => {
      seen = story.state();
      return {
        acceptance: ['AC-1 holds'],
        verify: [],
        title: 'A capped Story',
      };
    };
    const { envelope } = await h.run();
    assert.equal(seen, 'agent::executing');
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(envelope.sessionTitle, {
      title: `◑ #${STORY}: A capped Story`,
      apply: true,
    });
    assert.match(h.log.join('\n'), /BLOCK .*agent::blocked → agent::executing/);
  });

  test('a fix-required run on the blocked HEAD in between does not lose the claim', async () => {
    const story = await cappedStory();
    const dirty = handoffOn(story, {});
    dirty.world.dirty = ['src/a.js'];
    assert.equal((await dirty.run()).exitCode, 2);
    assert.equal(story.state(), 'agent::blocked');
    await handoffOn(story, { head: FIX }).run();
    assert.equal(story.state(), 'agent::executing');
  });

  test('the blocked HEAD, an older commit and --report-all keep the block', async () => {
    const story = await cappedStory();
    await handoffOn(story, {}).run();
    assert.equal(story.state(), 'agent::blocked');
    await handoffOn(story, { head: FIX, newer: false }).run();
    assert.equal(story.state(), 'agent::blocked');
    const { deps } = handoffOn(story, { head: FIX });
    await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: configFor(), reportAll: true },
      deps,
    );
    assert.equal(story.state(), 'agent::blocked');
  });

  test('a finding still open blocks again, and the next commit clears that block too', async () => {
    const story = await cappedStory();
    const again = await handoffOn(story, { ...CAPPED, head: FIX }).run();
    assert.equal(again.envelope.cause, 'review-cap');
    assert.match(again.envelope.sessionTitle.title, /^⊗ /);
    assert.equal(again.envelope.reviewRound.persistent, 2);
    assert.equal(story.state(), 'agent::blocked');
    assert.equal(
      story.events.filter((e) => e.label.name === 'agent::blocked').length,
      2,
    );
    await handoffOn(story, { head: 'd'.repeat(40), newer: true }).run();
    assert.equal(story.state(), 'agent::executing');
  });

  test('a block set before the cap was reached is never claimed', async () => {
    const story = await cappedStory((s) => s.set('agent::blocked'));
    await handoffOn(story, { head: FIX }).run();
    assert.equal(story.state(), 'agent::blocked');
  });

  test('a block a person set after clearing the handoff’s one stays', async () => {
    const story = await cappedStory();
    story.set('agent::executing');
    story.set('agent::blocked');
    const h = handoffOn(story, { head: FIX });
    await h.run();
    assert.equal(story.state(), 'agent::blocked');
    assert.match(h.log.join('\n'), /agent::blocked stays/);
  });

  test('another phase that blocked the still-blocked Story keeps the block', async () => {
    const story = await cappedStory();
    story.comment(
      '<!-- ap:structured-comment type="friction" -->\n\nbase-sync refused',
    );
    // A second cap on a later commit must not absorb that phase's block.
    await handoffOn(story, { ...CAPPED, head: FIX }).run();
    await handoffOn(story, { head: 'd'.repeat(40), newer: true }).run();
    assert.equal(story.state(), 'agent::blocked');
  });

  test('a later block of the handoff’s own for another reason drops the claim', async () => {
    const story = await cappedStory();
    const refused = await handoffOn(story, {
      world: { lsRemoteFails: true },
    }).run();
    assert.equal(refused.envelope.reason, 'remote-unreachable');
    await handoffOn(story, { head: FIX }).run();
    assert.equal(story.state(), 'agent::blocked');
  });

  test('an origin that cannot be read when the block is set is never claimed', async () => {
    const story = await cappedStory((s) => s.failing.add('getTicketEvents'));
    story.failing.clear();
    await handoffOn(story, { head: FIX }).run();
    assert.equal(story.state(), 'agent::blocked');
  });

  test('a read or write refused while clearing is logged, changes no verdict, and is tried again', async () => {
    const story = await cappedStory();
    for (const name of ['getTicket', 'getTicketEvents', 'updateTicket']) {
      story.failing.add(name);
      const h = handoffOn(story, { head: FIX });
      const { envelope, exitCode } = await h.run();
      assert.equal(envelope.status, 'ready', name);
      assert.equal(exitCode, 0, name);
      assert.equal(story.state(), 'agent::blocked', name);
      assert.match(h.log.join('\n'), new RegExp(`clear.*${name} refused`));
      story.failing.clear();
    }
    await handoffOn(story, { head: FIX }).run();
    assert.equal(story.state(), 'agent::executing');
  });

  test('a Story nobody blocked costs no GitHub read', async () => {
    const story = storyOnGitHub();
    const { envelope } = await handoffOn(story, { head: FIX }).run();
    assert.deepEqual(story.calls, []);
    assert.equal('sessionTitle' in envelope, false);
  });

  test('only the review-cap comment names a fix and the override', async () => {
    const [capped] = (await cappedStory()).comments;
    assert.match(capped.body, /commit a fix .*re-run/);
    assert.match(
      capped.body,
      new RegExp(
        `single-story-close\\.js --story ${STORY} --override-review-block`,
      ),
    );
    assert.doesNotMatch(capped.body, /cannot fix this/);
    const other = storyOnGitHub();
    await handoffOn(other, { world: { lsRemoteFails: true } }).run();
    assert.match(
      other.comments[0].body,
      /The worker cannot fix this by editing the branch; an operator must clear it, then re-run `story-handoff\.js`\.$/,
    );
  });
});

describe('story-handoff — the held-review round cap (Story #6099)', () => {
  const HALTED = {
    halted: true,
    haltCause: 'critical',
    severity: { critical: 1 },
  };
  const critical = (id, flags = {}) => ({
    id,
    severity: 'critical',
    title: `title of ${id}`,
    ...flags,
  });
  const runOf = (...findings) => ({ headSha: HEAD, findings });
  const checkedRunOf = (...findings) => ({
    ...runOf(...findings),
    checkerRuns: { 'comment-citations': 'fail' },
  });

  test('AC-1/AC-4: a CRITICAL at the cap settles blocked review-cap, flips the label and lists the open titles', async () => {
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [runOf(critical('c1')), runOf(critical('c1'), critical('c2'))],
        overridden: [],
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.cause, 'review-cap');
    assert.deepEqual(envelope.reviewRound, {
      round: 2,
      cap: 2,
      persistent: 2,
      ceiling: 4,
      stalled: 1,
      hardStop: 8,
    });
    assert.equal(h.blocks.length, 1, 'one friction comment');
    assert.equal(h.blocks[0].reason, 'review-cap');
    assert.match(h.blocks[0].detail, /"title of c1" survived 2 rounds \(cap 2/);
    assert.match(h.blocks[0].detail, /- title of c1\n- title of c2/);
  });

  test('AC-2/AC-4: below the cap a CRITICAL stays fix-required review-critical and reports its round', async () => {
    const h = harness({
      deposit: HALTED,
      history: { runs: [runOf(critical('c1'))], overridden: [] },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.cause, 'review-critical');
    assert.deepEqual(envelope.reviewRound, {
      round: 1,
      cap: 2,
      persistent: 1,
      ceiling: 4,
      stalled: 0,
      hardStop: 8,
    });
    assert.equal(h.blocks.length, 0);
  });

  test('AC-2: maxRounds 0 counts as 1, so the first CRITICAL round blocks', async () => {
    for (const history of [
      { runs: [runOf(critical('c1'))], overridden: [] },
      { runs: [], overridden: [] },
    ]) {
      const h = harness({
        deposit: HALTED,
        history,
        config: configFor({ delivery: { codeReview: { maxRounds: 0 } } }),
      });
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'blocked');
      assert.equal(envelope.cause, 'review-cap');
      assert.deepEqual(envelope.reviewRound, {
        round: 1,
        cap: 1,
        persistent: 1,
        ceiling: 2,
        stalled: 0,
        hardStop: 4,
      });
    }
  });

  test('AC-3: overridden, unverified and ungrounded CRITICALs are not a round', async () => {
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [
          runOf(critical('gone')),
          runOf(critical('u1', { unverified: 'no claim' })),
          runOf(critical('g1', { ungrounded: 'no such line' })),
          runOf({ id: 'h1', severity: 'high' }),
          runOf(critical('c1')),
        ],
        overridden: ['gone'],
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'fix-required');
    assert.deepEqual(envelope.reviewRound, {
      round: 1,
      cap: 2,
      persistent: 1,
      ceiling: 4,
      stalled: 0,
      hardStop: 8,
    });
  });

  test('AC-7/AC-8: all-different CRITICAL rounds stay fix-required until the 4 × maxRounds hard stop', async () => {
    const distinct = (n) =>
      Array.from({ length: n }, (_, i) => runOf(critical(`n${i}`)));
    const below = harness({
      deposit: HALTED,
      history: { runs: distinct(4), overridden: [] },
    });
    const four = await below.run();
    assert.equal(four.envelope.cause, 'review-critical');
    assert.deepEqual(four.envelope.reviewRound, {
      round: 4,
      cap: 2,
      persistent: 1,
      ceiling: 4,
      stalled: 0,
      hardStop: 8,
    });
    const at = harness({
      deposit: HALTED,
      history: { runs: distinct(8), overridden: [] },
    });
    const eight = await at.run();
    assert.equal(eight.envelope.cause, 'review-cap');
    assert.match(
      at.blocks[0].detail,
      /after 8 rounds \(hard stop 8 = 4 × delivery\.codeReview\.maxRounds\)/,
    );
  });

  test('AC-7: four stalled rounds settle blocked naming the ceiling', async () => {
    const located = (line) =>
      critical('c1', { instances: [{ file: 'src/a.js', line }] });
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [10, 100, 200, 300, 400].map((line) => runOf(located(line))),
        overridden: [],
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'blocked');
    assert.equal(envelope.cause, 'review-cap');
    assert.equal(envelope.reviewRound.stalled, 4);
    assert.match(h.blocks[0].detail, /no progress in 4 rounds/);
    assert.match(h.blocks[0].detail, /ceiling 4 = 2 × /);
  });

  test('a CRITICAL carried forward with a confirmed recheck counts toward its persistence', async () => {
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [
          runOf(critical('c1')),
          runOf(
            critical('c1', { carried: 'still there', recheck: 'confirmed' }),
          ),
        ],
        overridden: [],
      },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'review-cap');
    assert.equal(envelope.reviewRound.persistent, 2);
  });

  test('a cap stop appended after a credited-run failure still blocks', async () => {
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [runOf(critical('c1')), runOf(critical('c1'))],
        overridden: [],
      },
      outputs: { 'coverage-capture.js': { status: 1, stdout: '' } },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.cause, 'review-cap');
    assert.equal(h.blocks.length, 1);
    assert.ok(envelope.steps.some((s) => s.name === 'preflight'));
  });

  const INSTALLED = {
    delivery: {
      handoff: {
        firstChecks: [
          {
            cmd: 'node',
            args: ['.agents/scripts/check-comment-citations.js'],
          },
        ],
      },
    },
  };
  const cites = (id, cls = 'comment-cites-ticket', file = 'src/a.js') =>
    critical(id, {
      class: cls,
      title: `cites a ticket (${id})`,
      instances: [{ file, line: 1 }],
    });
  test('a citation CRITICAL at the cap blocks like any other, checker listed or not', async () => {
    const files = ['src/a.js', 'db/1.sql', 'web/a.css', 'docs/guide.md'];
    for (const config of [configFor(INSTALLED), undefined]) {
      for (const file of files) {
        const c1 = () => cites('t1', 'comment-cites-ticket', file);
        // Older records carry `checkerRuns`; it no longer changes the count.
        const h = harness({
          deposit: { ...HALTED, findings: [c1()] },
          history: {
            runs: [checkedRunOf(c1()), checkedRunOf(c1())],
            overridden: [],
          },
          ...(config ? { config } : {}),
        });
        const { envelope, exitCode } = await h.run();
        assert.equal(exitCode, 1, file);
        assert.equal(envelope.cause, 'review-cap', file);
        assert.equal(envelope.reviewRound.persistent, 2, file);
        assert.equal(h.blocks.length, 1, file);
      }
    }
  });

  test('a citation round counts toward a later CRITICAL’s round number', async () => {
    const h = harness({
      deposit: { ...HALTED, findings: [critical('j1')] },
      history: {
        runs: [checkedRunOf(cites('t1')), runOf(critical('j1'))],
        overridden: [],
      },
      config: configFor(INSTALLED),
    });
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'review-critical');
    assert.equal(envelope.reviewRound.round, 2);
  });

  test('an overridden citation CRITICAL is not a round', async () => {
    const h = harness({
      deposit: HALTED,
      history: {
        runs: [runOf(cites('t1')), runOf(cites('t1')), runOf(critical('j1'))],
        overridden: ['t1'],
      },
      config: configFor(INSTALLED),
    });
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'review-critical');
    assert.equal(envelope.reviewRound.round, 1);
  });

  test('a clean review carries no reviewRound and never reads the history', async () => {
    const h = harness();
    h.deps.readReviewHistoryFn = () => {
      throw new Error('must not read');
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(!('reviewRound' in envelope));
  });
});

describe('story-handoff — the re-review after a CRITICAL runs beside preflight', () => {
  const HALTED = {
    halted: true,
    haltCause: 'critical',
    severity: { critical: 1 },
  };
  const CLEAN = { halted: false, severity: { critical: 0 } };
  const FIXED = 'd'.repeat(40);

  /** A first run stopped on a CRITICAL; the worker then committed a fix. */
  async function afterCritical(computeReview) {
    const h = harness({ deposit: HALTED });
    const first = await h.run();
    assert.equal(first.envelope.cause, 'review-critical');
    h.world.head = FIXED;
    h.runCommand.calls.length = 0;
    h.reviews.length = 0;
    h.deps.computeReview = async (input) => {
      h.reviews.push(input);
      return computeReview(input);
    };
    return h;
  }
  const held = (deposit) => ({
    written: true,
    path: '/tmp/story-review.json',
    deposit,
  });

  /** Runs `h` with a lint that ends only when aborted or `release`d. */
  function withLintInFlight(h) {
    const seen = { lintAborted: false };
    let release;
    const released = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    seen.lintStarted = new Promise((resolve) => {
      started = resolve;
    });
    const run = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts) => {
      if (commandKey(cmd, args) !== 'lint') return run(cmd, args, opts);
      const res = await run(cmd, args, opts);
      started();
      const aborted = new Promise((resolve) => {
        opts.signal.addEventListener('abort', () => resolve('aborted'), {
          once: true,
        });
      });
      seen.lintAborted =
        (await Promise.race([aborted, released])) === 'aborted';
      return seen.lintAborted ? { ...res, status: 143 } : res;
    };
    return Object.assign(seen, { release });
  }

  test('AC-8: the review is in flight while a preflight check is, and a clean one costs no second review', async () => {
    let lint;
    const h = await afterCritical(async () => {
      await lint.lintStarted;
      lint.release();
      return held(CLEAN);
    });
    lint = withLintInFlight(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(envelope.status, 'ready');
    assert.equal(lint.lintAborted, false);
    assert.equal(h.reviews.length, 1);
    assert.equal(reviewStep(envelope).early, true);
    assert.equal(h.world.remote, FIXED);
  });

  test('AC-8: a CRITICAL stops the check in progress, starts no other and pushes nothing', async () => {
    let lint;
    const h = await afterCritical(async () => {
      await lint.lintStarted;
      return held(HALTED);
    });
    lint = withLintInFlight(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.cause, 'review-critical');
    assert.equal(lint.lintAborted, true);
    assert.deepEqual(stepNames(envelope).slice(-2), ['preflight', 'review']);
    assert.equal(
      envelope.steps.find((s) => s.name === 'preflight').outcome,
      'aborted',
    );
    assert.deepEqual(spawned(h.runCommand), ['typecheck', 'lint']);
    assert.equal(resultFor('lint').digest, digestAt(h.world, HEAD, 'lint'));
    assert.equal(h.world.remote, null, 'nothing pushed');
  });

  test('AC-8: a finding already reported is kept beside the CRITICAL that stopped the rest', async () => {
    let lint;
    const h = await afterCritical(async () => {
      await lint.lintStarted;
      return held(HALTED);
    });
    const run = h.deps.runCommand;
    h.deps.runCommand = async (cmd, args, opts) => {
      const res = await run(cmd, args, opts);
      return commandKey(cmd, args) === 'typecheck'
        ? { ...res, status: 2 }
        : res;
    };
    lint = withLintInFlight(h);
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'review-critical');
    assert.match(
      stopStep(envelope).detail,
      /also: preflight: typecheck finding/,
    );
    assert.ok(!spawned(h.runCommand).includes('quality-preview.js'));
  });

  test('a retry whose CRITICAL reaches the cap blocks', async () => {
    const h = await afterCritical(async () => held(HALTED));
    h.deps.readReviewHistoryFn = () => ({
      runs: [1, 2].map(() => ({
        headSha: HEAD,
        findings: [{ id: 'c1', severity: 'critical', title: 'leak' }],
      })),
      overridden: [],
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.cause, 'review-cap');
    assert.equal(h.blocks.length, 1);
  });

  test('after any other stop the review still waits for a clean preflight', async () => {
    const h = harness({ outputs: { lint: [{ status: 1, stdout: 'x' }] } });
    const { envelope: first } = await h.run();
    assert.equal(first.cause, 'lint');
    const spawnsAtReview = [];
    const { computeReview } = h.deps;
    h.deps.computeReview = async (input) => {
      spawnsAtReview.push(...spawned(h.runCommand));
      return computeReview(input);
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(spawnsAtReview.includes('quality-preview.js'));
    assert.equal(reviewStep(envelope).early, undefined);
  });

  test('--report-all after a CRITICAL starts no review', async () => {
    const h = await afterCritical(async () => held(HALTED));
    await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: configFor(), reportAll: true },
      h.deps,
    );
    assert.equal(h.reviews.length, 0);
  });
});

describe('story-handoff — the opt-in early review', () => {
  const HALTED = { halted: true, severity: { critical: 1 } };
  const LINT_FINDING = { lint: { status: 1, stdout: 'lint finding' } };
  const earlyConfig = (handoff = {}, codeReview) =>
    configFor({
      delivery: {
        handoff: { earlyReview: true, ...handoff },
        ...(codeReview ? { codeReview } : {}),
      },
    });
  /** An eligible probe unless `probe` overrides a field; counts its calls. */
  function earlyHarness({ probe = {}, ...opts } = {}) {
    const h = harness({ config: earlyConfig(), ...opts });
    const probes = [];
    h.deps.probeReview = (input) => {
      probes.push(input.sha);
      return { deposit: null, diffChars: 1000, stale: false, ...probe };
    };
    const order = [];
    const { runCommand, computeReview } = h.deps;
    h.deps.runCommand = async (cmd, args, opts2) => {
      order.push(commandKey(cmd, args));
      return runCommand(cmd, args, opts2);
    };
    h.deps.computeReview = async (input) => {
      order.push('review');
      return computeReview(input);
    };
    const reviewedBefore = (key) =>
      order.includes('review') && order.indexOf('review') < order.indexOf(key);
    return { ...h, probes, order, reviewedBefore };
  }

  test('AC-1: with the key off an eligible run still reviews only after a clean preflight', async () => {
    const h = earlyHarness({ config: configFor(), outputs: LINT_FINDING });
    const { envelope } = await h.run();
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(h.reviews.length, 0);
    assert.equal(h.probes.length, 0);
  });

  test('AC-2: a lint finding and a CRITICAL settle one envelope naming both, after every preflight check ran', async () => {
    const h = earlyHarness({ deposit: HALTED, outputs: LINT_FINDING });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'review');
    assert.equal(envelope.cause, 'review-critical');
    const review = reviewStep(envelope);
    assert.match(review.detail, /\nalso: preflight: lint finding/);
    assert.equal(review.early, true);
    const preflight = envelope.steps.find((s) => s.name === 'preflight');
    assert.deepEqual(
      preflight.findings.map((f) => f.check),
      ['lint'],
    );
    assert.ok(h.order.includes('quality-preview.js'), 'preflight ran on');
    assert.ok(h.reviewedBefore('lint'), 'started beside preflight');
    assert.equal(h.reviews.length, 1);
  });

  test('AC-2: a clean early review leaves the preflight stop as it is, appended once', async () => {
    const h = earlyHarness({ outputs: LINT_FINDING });
    const { envelope } = await h.run();
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'lint');
    assert.equal(envelope.steps.filter((s) => s.name === 'review').length, 1);
    assert.equal(reviewStep(envelope).early, true);
  });

  test('AC-3: a fast-lane finding starts no review', async () => {
    const h = earlyHarness({
      config: earlyConfig({ firstChecks: [{ cmd: 'pre-screen' }] }),
      outputs: { 'pre-screen': { status: 1, stdout: 'stale' } },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.cause, 'first-check');
    assert.equal(h.probes.length, 0);
    assert.equal(h.reviews.length, 0);
  });

  test('AC-4: a clean preflight settles as today with exactly one review, probed once', async () => {
    const h = earlyHarness();
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(h.reviews.length, 1);
    assert.equal(h.probes.length, 1);
    assert.ok(h.reviewedBefore('lint'));
    assert.equal(reviewStep(envelope).early, true);
  });

  test('AC-5: a matching deposit is adopted with no computation', async () => {
    const h = earlyHarness({
      probe: { deposit: { severity: { critical: 0 } } },
      outputs: LINT_FINDING,
    });
    const { envelope } = await h.run();
    assert.equal(h.reviews.length, 0);
    assert.equal(reviewStep(envelope).outcome, 'skipped');
    assert.equal(envelope.failedStep, 'preflight');
  });

  test('AC-5: a stale deposit waits for a clean preflight', async () => {
    const failing = earlyHarness({
      probe: { stale: true },
      outputs: LINT_FINDING,
    });
    await failing.run();
    assert.equal(failing.reviews.length, 0, 'a finding starts none');
    const clean = earlyHarness({ probe: { stale: true } });
    const { envelope } = await clean.run();
    assert.equal(clean.reviews.length, 1);
    assert.ok(!clean.reviewedBefore('quality-preview.js'));
    assert.equal(Object.hasOwn(reviewStep(envelope), 'early'), false);
  });

  test('AC-9: a diff over maxChunkChars starts its review early too', async () => {
    const cases = [
      { probe: { diffChars: 80_001 } },
      { probe: { diffChars: 30_000 }, maxChunkChars: 20_000 },
    ];
    for (const { probe, maxChunkChars } of cases) {
      const h = earlyHarness({
        probe,
        outputs: LINT_FINDING,
        config: earlyConfig({}, maxChunkChars ? { maxChunkChars } : undefined),
      });
      const { envelope } = await h.run();
      assert.equal(h.reviews.length, 1, JSON.stringify(probe));
      assert.ok(h.reviewedBefore('lint'), 'started beside preflight');
      assert.equal(reviewStep(envelope).early, true);
    }
  });

  test("a diff the probe cannot size keeps today's order", async () => {
    const h = earlyHarness({
      probe: { diffChars: null },
      outputs: LINT_FINDING,
    });
    await h.run();
    assert.equal(h.reviews.length, 0);
  });

  test('AC-7: --report-all starts no review whatever the key says', async () => {
    const h = earlyHarness();
    await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: earlyConfig(), reportAll: true },
      h.deps,
    );
    assert.equal(h.probes.length, 0);
    assert.equal(h.reviews.length, 0);
  });
});

describe('story-handoff — the preflight fast lane (Story #6099)', () => {
  const firstConfig = (firstChecks) =>
    configFor({ delivery: { handoff: { firstChecks } } });

  test('AC-10: a failing first check settles fix-required naming it and quoting its rows, with no other check and no review', async () => {
    const h = harness({
      config: firstConfig([{ cmd: 'pre-screen', args: ['--fast'] }]),
      outputs: {
        'pre-screen': { status: 1, stdout: 'noise\n✖ rows.json is stale\n' },
      },
    });
    let probed = false;
    h.deps.probeReview = () => {
      probed = true;
      return { deposit: null };
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'first-check');
    const { detail, findings } = stopStep(envelope);
    assert.match(detail, /^first check `pre-screen --fast` finding: /);
    assert.match(detail, /rows\.json is stale/);
    assert.deepEqual(
      findings.map((f) => f.check),
      ['first-check-1'],
    );
    const keys = spawned(h.runCommand);
    for (const key of ['typecheck', 'lint', 'quality-preview.js']) {
      assert.ok(!keys.includes(key), `${key} never spawns`);
    }
    assert.equal(probed, false, 'no held review starts');
    assert.equal(h.reviews.length, 0);
    assert.ok(!stepNames(envelope).includes('review'));
  });

  test('AC-9/AC-13: entries run first in config order under the preflight step env; malformed ones are dropped; a clean lane changes nothing else', async () => {
    const h = harness({
      config: firstConfig([
        { cmd: 'pre-a' },
        { cmd: '' },
        { cmd: 'pre-x', args: [7] },
        { cmd: 'pre-b', args: ['--y'] },
      ]),
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const keys = spawned(h.runCommand);
    assert.deepEqual(keys.slice(0, 3), ['pre-a', 'pre-b', 'typecheck']);
    assert.ok(!keys.includes('pre-x') && !keys.includes(''));
    const call = h.runCommand.calls.find((c) => c.key === 'pre-b');
    assert.deepEqual(call.args, ['--y']);
    assert.equal(call.opts.env.MANDREL_HANDOFF_STEP, 'preflight');
    assert.deepEqual(stepNames(envelope), [
      'base-merge',
      'seat-static',
      'preflight',
      'bank-lower-baselines',
      'credited-run',
      'seat',
      'post-capture',
      'push',
      'review',
    ]);
  });

  test('AC-12: --report-all lists both fast-lane finding kinds beside the other preflight findings', async () => {
    const config = configFor({
      delivery: {
        handoff: { firstChecks: [{ cmd: 'pre-screen' }] },
        quality: {
          gates: {
            mutation: { enabled: true },
            duplication: { enabled: true },
          },
        },
      },
    });
    const failing = { status: 1, stdout: '' };
    const h = harness({
      config,
      outputs: {
        'pre-screen': failing,
        'check-baselines.js mutation,duplication': failing,
        npm: failing,
      },
    });
    h.deps.presentBaselines = ['mutation', 'duplication'];
    const { envelope } = await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config, reportAll: true },
      h.deps,
    );
    const checks = envelope.findings.map((f) => f.check);
    assert.deepEqual(checks.slice(0, 2), [
      'first-check-1',
      'check-baselines-independent',
    ]);
    assert.ok(checks.includes('lint'), 'the remaining checks still ran');
    assert.equal(h.reviews.length, 0);
  });
});

describe('story-handoff — the built-in test-weakening scan', () => {
  test('AC-1: an undeclared finding settles fix-required before any check or suite, naming the file, the kind and the trailer', async () => {
    const h = harness({
      config: configFor({
        delivery: { handoff: { firstChecks: [{ cmd: 'pre-screen' }] } },
      }),
    });
    const seen = [];
    h.deps.scanTestWeakening = (input) => {
      seen.push(input);
      return {
        findings: [
          {
            path: 'tests/a.test.js',
            kind: 'skipped',
            detail: 'skip/todo/only markers 0 → 1',
          },
        ],
        declared: [],
        scanned: ['tests/a.test.js'],
      };
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'test-weakening');
    assert.equal(seen[0].base, 'origin/main');
    const { detail, findings } = stopStep(envelope);
    assert.equal(findings[0].check, 'test-weakening');
    assert.match(detail, /tests\/a\.test\.js: skipped/);
    assert.ok(detail.includes('Test-weakening: tests/a.test.js — <reason>'));
    const keys = spawned(h.runCommand);
    for (const key of ['typecheck', 'lint', 'coverage-capture.js']) {
      assert.ok(!keys.includes(key), `${key} never spawns`);
    }
    assert.equal(h.reviews.length, 0, 'no review round is spent');
  });

  test('AC-4: a scan that throws adds a degraded note and the run goes on', async () => {
    const h = harness();
    h.deps.scanTestWeakening = () => {
      throw new Error('git merge-base failed');
    };
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 0);
    const preflight = envelope.steps.find((s) => s.name === 'preflight');
    assert.equal(preflight.outcome, 'ran');
    assert.deepEqual(preflight.degraded, [
      'test-weakening scan errored, not judged: git merge-base failed',
    ]);
  });

  test('AC-6: --help names the cause and the clearing trailer', () => {
    const { stdout } = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.match(stdout, /^ {2}test-weakening /m);
    assert.match(stdout, /^ {2}verify .*Verify-waiver: <command> — <reason>/m);
    assert.ok(stdout.includes('Test-weakening: <path> — <reason>'));
  });
});

describe('story-handoff — a result holds for the content it read and the command it ran', () => {
  const NEXT = 'c'.repeat(40);
  const FIRST = { code: 'code-first', baselines: 'rows' };

  /** A ready first run over FIRST, then a commit of `content` at NEXT. */
  async function rerunOver(content, { config, outputs, scopeGate } = {}) {
    rmSync(statePathOf(), { force: true });
    const world = gitWorld({ contents: { [HEAD]: FIRST, [NEXT]: content } });
    const h = harness({
      world,
      config,
      outputs,
      sync: { synced: true, kind: 'noop-already-current' },
    });
    if (scopeGate) h.deps.scopeGate = scopeGate;
    const first = await h.run();
    world.head = NEXT;
    h.runCommand.calls.length = 0;
    h.deps.probeReview = () => ({
      deposit: { halted: false, severity: { critical: 0 } },
    });
    return { h, first: first.envelope };
  }

  const withFormat = ({ gate }) => ({
    gate,
    cmd: gate.cmd,
    args: gate.args,
    skip: Boolean(gate.skip),
  });

  test('a reworded commit re-runs nothing', async () => {
    const { h } = await rerunOver(FIRST);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.ok(spawned(h.runCommand).every((k) => k === 'git'));
    for (const name of [
      'seat-static',
      'preflight',
      'bank-lower-baselines',
      'credited-run',
      'seat',
      'post-capture',
    ]) {
      const step = envelope.steps.find((s) => s.name === name);
      assert.equal(step.outcome, 'skipped', name);
      assert.equal(step.skippedByCredit, true, name);
    }
    assert.equal('carry' in envelope, false);
  });

  test('a held lint is still held over the same content', async () => {
    const config = configFor({
      delivery: {
        handoff: { postSeatChecks: [{ cmd: 'consumer-check', args: [] }] },
      },
    });
    const { h, first } = await rerunOver(FIRST, {
      config,
      outputs: { 'consumer-check': { status: 1, stdout: 'row missing' } },
    });
    assert.equal(first.failedStep, 'post-capture');
    await h.run();
    assert.equal(resultFor('lint').held, true);
    assert.equal(hookSkips(h.world, NEXT, 'lint'), false);
    assert.ok(!spawned(h.runCommand).includes('npm'), 'lint is not run again');
  });

  test("a worker's baselines-only commit spares only what never reads baselines/", async () => {
    const { h } = await rerunOver(
      { ...FIRST, baselines: 'edited' },
      { scopeGate: withFormat },
    );
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const keys = spawned(h.runCommand);
    assert.ok(!keys.includes('typecheck'));
    assert.ok(!keys.includes('coverage-capture.js'));
    for (const key of ['lint', 'quality-preview.js', 'format']) {
      assert.ok(keys.includes(key), key);
    }
    const { detail } = envelope.steps.find((s) => s.name === 'preflight');
    assert.match(detail, /already passed over this content: typecheck$/);
    assert.doesNotMatch(detail, /typecheck.* clean/);
  });

  test('a source change re-runs every check', async () => {
    const { h } = await rerunOver({ code: 'code-next', baselines: 'rows' });
    await h.run();
    const keys = spawned(h.runCommand);
    for (const key of ['typecheck', 'lint', 'coverage-capture.js']) {
      assert.ok(keys.includes(key), key);
    }
  });

  test('AC-3: a changed lint command re-runs lint and nothing else', async () => {
    const { h } = await rerunOver(FIRST);
    const { envelope } = await runStoryHandoff(
      {
        storyId: STORY,
        cwd: '/work',
        config: configFor({
          project: {
            baseBranch: 'main',
            paths: { tempRoot },
            commands: { lint: 'npm run lint:strict' },
          },
        }),
      },
      h.deps,
    );
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(
      spawned(h.runCommand).filter((k) => k !== 'git'),
      ['lint'],
    );
  });

  test('a changed gate setting re-runs what reads the settings, not typecheck or lint', async () => {
    const { h } = await rerunOver(FIRST);
    const { envelope } = await runStoryHandoff(
      {
        storyId: STORY,
        cwd: '/work',
        config: configFor({
          delivery: { quality: { gates: { crap: { newMethodCeiling: 5 } } } },
        }),
      },
      h.deps,
    );
    assert.equal(envelope.status, 'ready');
    const keys = spawned(h.runCommand);
    assert.ok(keys.includes('quality-preview.js'));
    assert.ok(keys.includes('quality-preview.js --only crap'));
    assert.ok(!keys.includes('typecheck'));
    assert.ok(!keys.includes('lint'));
  });

  test('AC-2: a state file from an older version proves nothing', async () => {
    const h = harness();
    mkdirSync(path.dirname(statePathOf()), { recursive: true });
    writeFileSync(
      statePathOf(),
      JSON.stringify({
        state: { preflightHead: HEAD, creditHead: HEAD, postCaptureHead: HEAD },
        envelope: { status: 'ready', headSha: HEAD },
      }),
    );
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const keys = spawned(h.runCommand);
    for (const key of ['typecheck', 'lint', 'coverage-capture.js']) {
      assert.ok(keys.includes(key), key);
    }
  });

  test('--report-all writes no state and no evidence', async () => {
    const { h } = await rerunOver({ code: 'code-next', baselines: 'rows' });
    const before = readFileSync(statePathOf(), 'utf8');
    await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: configFor(), reportAll: true },
      h.deps,
    );
    assert.equal(readFileSync(statePathOf(), 'utf8'), before);
    assert.equal(hookSkips(h.world, NEXT, 'lint'), false);
  });

  test('--help says a re-run repeats no check that already passed', () => {
    const res = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    assert.match(
      res.stdout,
      /already passed over the same content is not repeated/,
    );
  });
});

describe('story-handoff — the base branch is the one the Story was started on', () => {
  const pinned = (baseBranch) => () => ({ baseBranch });

  test('AC-6: a config that names another base is refused before anything is merged or run', async () => {
    const h = harness();
    let merged = false;
    h.deps.syncFromBase = async () => {
      merged = true;
      return { synced: true, kind: 'merge-commit' };
    };
    h.deps.readPinFn = pinned('release');
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'precheck');
    assert.equal(envelope.cause, 'base-branch-changed');
    assert.match(stopStep(envelope).detail, /pinned at init = `release`/);
    assert.match(stopStep(envelope).detail, /resolves to `main`/);
    assert.equal(merged, false);
    assert.deepEqual(spawned(h.runCommand), []);
    assert.equal(h.blocks.length, 0, 'labels untouched');
  });

  test('a pin that agrees, or none, goes on', async () => {
    for (const readPinFn of [pinned('main'), () => null]) {
      const h = harness();
      h.deps.readPinFn = readPinFn;
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'ready');
    }
  });
});

describe('story-handoff — the Story body, verify[] and the app check', () => {
  const VERIFY = 'node check-one.js';
  const spawnedVerify = (h) =>
    h.runCommand.calls.filter((c) => c.args.at(-1)?.includes('check-one.js'));
  /** Fails the verify entry, whichever shell the platform spawns it in. */
  const failVerify = (h) => {
    const { runCommand } = h.deps;
    h.deps.runCommand = Object.assign(async (cmd, args, opts) => {
      const run = await runCommand(cmd, args, opts);
      return args.at(-1)?.includes('check-one.js')
        ? { status: 4, stdout: '✖ it broke', stderr: '' }
        : run;
    }, runCommand);
  };

  test('an unreadable body is refused before anything runs', async () => {
    const h = harness({ contract: null });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'precheck');
    assert.equal(envelope.cause, 'story-body');
    assert.deepEqual(spawned(h.runCommand), []);
    assert.equal(h.reviews.length + h.blocks.length, 0);
  });

  test('a body unread for a used-up GitHub limit names the reset', async () => {
    const h = harness();
    delete h.deps.readContract;
    const message =
      'GitHub API rate limit exceeded (core): it resets at 24 Dec 2026, 14:32:10 UTC';
    h.deps.createProviderFn = () => ({
      getTicket: async () => {
        throw Object.assign(new Error(message), { kind: 'primary' });
      },
    });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.failedStep, 'precheck');
    assert.ok(envelope.steps.at(-1).detail.includes(message));
    assert.deepEqual(spawned(h.runCommand), []);
    assert.equal(h.reviews.length + h.blocks.length, 0);
  });

  test('verify runs after preflight and before the suite, and reaches the reviewer', async () => {
    const contract = { acceptance: ['it holds'], verify: [VERIFY] };
    const h = harness({ contract });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const names = stepNames(envelope);
    assert.deepEqual(names.slice(2, 6), [
      'preflight',
      'bank-lower-baselines',
      'verify',
      'credited-run',
    ]);
    assert.equal(spawnedVerify(h).length, 1);
    assert.deepEqual(h.reviews[0].contract, contract);
    const again = await h.run();
    const verify = again.envelope.steps.find((s) => s.name === 'verify');
    assert.equal(verify.skippedByCredit, true);
    assert.equal(spawnedVerify(h).length, 1);
  });

  test('the held review is probed with the acceptance items the Story lists now', async () => {
    const h = harness({ contract: { acceptance: ['it holds'], verify: [] } });
    const probed = [];
    h.deps.probeReview = ({ acceptanceItems }) => {
      probed.push(acceptanceItems);
      return { deposit: null };
    };
    await h.run();
    assert.deepEqual(probed, [['it holds']]);
    assert.equal(h.reviews.length, 1);
  });

  test('the envelope counts the judged acceptance items, and says null when none were', async () => {
    const plain = await harness().run();
    assert.equal(plain.envelope.acceptance, null);
    const acceptance = { total: 3, met: 3, unmet: 0, unjudged: 0 };
    const h = harness({
      deposit: {
        halted: false,
        severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
        acceptance,
      },
    });
    const { envelope } = await h.run();
    assert.deepEqual(envelope.acceptance, acceptance);
    const review = envelope.steps.find((s) => s.name === 'review');
    assert.match(review.detail, /acceptance: 3 of 3 met/);
  });

  test('a failing entry stops before the suite and the push', async () => {
    const h = harness({ contract: { acceptance: [], verify: [VERIFY] } });
    failVerify(h);
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.cause, 'verify');
    assert.match(
      stopStep(envelope).detail,
      /`node check-one\.js` exited 4: ✖ it broke/,
    );
    assert.ok(!spawned(h.runCommand).includes('coverage-capture.js'));
    assert.equal(h.world.remote, null);
  });

  test('a waiver lets the entry through and the envelope shows it', async () => {
    const h = harness({ contract: { acceptance: [], verify: [VERIFY] } });
    failVerify(h);
    const { git } = h.deps;
    h.deps.git = (cwd, ...args) =>
      args[0] === 'log'
        ? { status: 0, stdout: `Verify-waiver: ${VERIFY} — upstream is down\n` }
        : git(cwd, ...args);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.deepEqual(envelope.verifyWaivers, [
      { command: VERIFY, reason: 'upstream is down' },
    ]);
  });

  test('--report-all lists a verify failure and asks for no app check', async () => {
    const h = harness({ contract: { acceptance: [], verify: [VERIFY] } });
    failVerify(h);
    h.deps.resolveAppCheck = () => ({ required: true, reason: 'x' });
    const { envelope } = await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: configFor(), reportAll: true },
      h.deps,
    );
    assert.deepEqual(
      envelope.findings.map((f) => f.check),
      ['verify'],
    );
  });

  test('a required app check is refused at precheck, then accepted with evidence', async () => {
    const h = harness();
    h.deps.resolveAppCheck = () => ({
      required: true,
      reason: 'the change touches 1 UI path(s)',
    });
    const refused = await h.run();
    assert.equal(refused.exitCode, 2);
    assert.equal(refused.envelope.failedStep, 'precheck');
    assert.equal(refused.envelope.cause, 'app-check');
    assert.deepEqual(spawned(h.runCommand), []);
    const { envelope } = await runStoryHandoff(
      {
        storyId: STORY,
        cwd: '/work',
        config: configFor(),
        appCheck: { status: 'not-possible', evidence: 'no seed data' },
      },
      h.deps,
    );
    assert.equal(envelope.status, 'ready');
    assert.equal(envelope.appCheck.status, 'not-possible');
    assert.equal(envelope.appCheck.evidence, 'no seed data');
  });

  test('the CLI passes both app-check flags through', async () => {
    const seen = [];
    await runStoryHandoffCli(
      [
        '--story',
        String(STORY),
        '--app-check',
        'checked',
        '--app-evidence',
        'opened /home, saw the nav',
      ],
      {
        resolveConfigImpl: () => configFor(),
        runHandoffImpl: async (input) => {
          seen.push(input.appCheck);
          return { envelope: {}, exitCode: 0 };
        },
        stdout: { write() {} },
        cwd: '/work',
      },
    );
    assert.deepEqual(seen, [
      { status: 'checked', evidence: 'opened /home, saw the nav' },
    ]);
  });
});

describe('story-handoff — a light receipt is measured before anything runs', () => {
  const RECEIPT = `## Goal\ng\n\n## Acceptance\n- [ ] AC-1: it holds\n\n${LIGHT_RECEIPT_MARKER}`;
  const PLAN = `/mandrel-plan ${STORY}`;
  const RANGE = `origin/main...story-${STORY}`;

  /**
   * A handoff over a real Story read and a fake GitHub. `rows` is the branch's
   * `[added, deleted, path]` diff, read on every git call so a test can grow
   * it; `null` is a diff git cannot read.
   */
  function lightHarness({ rows, body = RECEIPT, pushFails = false, ...opts }) {
    const h = harness(opts);
    const github = { reads: 0, comments: [], labels: [] };
    const diff = { rows };
    const order = [];
    const { git } = h.deps;
    h.deps.git = (cwd, ...args) => {
      if (args[0] === 'push') {
        order.push('push');
        return pushFails
          ? { status: 1, stdout: '', stderr: 'the remote said no' }
          : { status: 0, stdout: '' };
      }
      if (args[0] !== 'diff' || args[2] !== RANGE) return git(cwd, ...args);
      order.push('measure');
      if (diff.rows === null) return { status: 128, stdout: '' };
      const lines = diff.rows.map((row) =>
        args[1] === '--numstat' ? row.join('\t') : row[2],
      );
      return { status: 0, stdout: lines.join('\n') };
    };
    delete h.deps.readContract;
    delete h.deps.block;
    h.deps.syncFromBase = async () => {
      order.push('base-merge');
      return { synced: true, kind: 'merge-commit', changedPaths: ['x.js'] };
    };
    h.deps.resolveAppCheck = () => {
      order.push('app-check');
      return { required: false, reason: 'no verify skill' };
    };
    h.deps.createProviderFn = () => ({
      async getTicket() {
        github.reads += 1;
        return { body };
      },
      async getTicketComments() {
        return [];
      },
      async postComment(_id, payload) {
        github.comments.push(payload.body);
        return { id: 1 };
      },
      async deleteComment() {},
      async updateTicket(_id, payload) {
        github.labels.push(payload.labels);
      },
    });
    return { ...h, github, diff, order };
  }

  const SMALL = [
    [40, 3, 'src/a.js'],
    [4000, 0, 'tests/a.test.js'],
  ];
  const BIG = [[1200, 0, 'src/a.js']];

  /** Nothing but the measurement and the push may have happened. */
  function assertNothingStarted(h) {
    assert.deepEqual(spawned(h.runCommand), []);
    assert.equal(h.reviews.length, 0);
    assert.equal(h.order.includes('app-check'), false);
    assert.equal(h.order.includes('base-merge'), false);
  }

  for (const [label, rows, reason] of [
    ['over a limit', BIG, /adds 1200 implementation line\(s\)/],
    [
      'on a refusing path class',
      [[1, 0, 'src/billing/a.js']],
      /sensitive-path class\(es\) billing/,
    ],
    ['git cannot read', null, /could not be read/],
  ]) {
    test(`a diff ${label} is refused with the plan command, and nothing starts`, async () => {
      const h = lightHarness({ rows });
      const { envelope, exitCode } = await h.run();
      assert.equal(exitCode, 1);
      assert.equal(envelope.status, 'blocked');
      assert.equal(envelope.failedStep, 'precheck');
      assert.equal(envelope.cause, 'light-scope');
      assert.equal(envelope.nextCommand, PLAN);
      assert.match(stopStep(envelope).detail, reason);
      assertNothingStarted(h);
      assert.equal(h.order.at(-1), 'push', 'the work is preserved');

      assert.equal(h.github.labels.length, 1);
      assert.deepEqual(h.github.labels[0].add, ['agent::blocked']);
      assert.equal(h.github.comments.length, 1);
      const [comment] = h.github.comments;
      assert.match(comment, reason);
      assert.ok(comment.includes(`\`${PLAN}\``));
      assert.doesNotMatch(comment, /then re-run|pull request|\bPR\b/);
      assert.equal(h.frictions.length, 1);
      assert.equal(h.frictions[0].details.surface, 'diff-backstop');
    });
  }

  test('a failed push is reported and does not change the verdict', async () => {
    const h = lightHarness({ rows: BIG, pushFails: true });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.cause, 'light-scope');
    assert.equal(envelope.nextCommand, PLAN);
    assert.match(stopStep(envelope).detail, /the remote said no.*LOCAL ONLY/);
    assert.equal(h.github.comments.length, 1);
    assert.match(h.github.comments[0], /LOCAL ONLY/);
    assert.equal(h.github.labels.length, 1);
  });

  test('within the limits the handoff is any other Story’s, until a fix grows it', async () => {
    const h = lightHarness({ rows: SMALL });
    // Its own state and signals, so each run meets the other's exact history.
    const root = path.join(tempRoot, 'plain');
    const plain = lightHarness({
      rows: SMALL,
      body: RECEIPT.replace(LIGHT_RECEIPT_MARKER, ''),
      config: configFor({
        project: { baseBranch: 'main', paths: { tempRoot: root } },
      }),
    });
    plain.deps.logDir = path.join(root, 'orchestration');
    const settled = ({ envelope }) =>
      // Per value: serialized, a Windows path has its backslashes escaped.
      JSON.stringify(envelope, (_key, value) =>
        typeof value === 'string' ? value.replaceAll(root, tempRoot) : value,
      );
    for (const _run of ['first', 're-run']) {
      const light = await h.run();
      const other = await plain.run();
      assert.equal(light.exitCode, 0);
      assert.equal(settled(light), settled(other));
      assert.deepEqual(spawned(h.runCommand), spawned(plain.runCommand));
    }
    assert.deepEqual(h.github.labels, []);
    assert.deepEqual(h.github.comments, []);

    h.diff.rows = [...SMALL, ...BIG];
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 1);
    assert.equal(envelope.cause, 'light-scope');
  });

  test('nothing committed is fix-required: no label, comment, push or record', async () => {
    const h = lightHarness({ rows: [] });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'precheck');
    assert.equal('nextCommand' in envelope, false);
    assert.match(stopStep(envelope).detail, /commit the implementation/);
    assertNothingStarted(h);
    assert.equal(h.order.includes('push'), false);
    assert.deepEqual(h.github, { reads: 1, comments: [], labels: [] });
    assert.deepEqual(h.frictions, []);
  });

  test('an unmarked Story of any size is never measured and costs no extra read', async () => {
    const h = lightHarness({
      rows: BIG,
      body: RECEIPT.replace(LIGHT_RECEIPT_MARKER, ''),
    });
    const { exitCode } = await h.run();
    assert.equal(exitCode, 0);
    assert.equal(h.order.includes('measure'), false);
    const marked = lightHarness({ rows: SMALL });
    await marked.run();
    assert.equal(h.github.reads, 1);
    assert.equal(marked.github.reads, 1, 'the marker rides the same read');
  });

  test('--report-all skips the check', async () => {
    const h = lightHarness({ rows: BIG });
    const { envelope } = await runStoryHandoff(
      { storyId: STORY, cwd: '/work', config: configFor(), reportAll: true },
      h.deps,
    );
    assert.equal(envelope.status, 'fix-required');
    assert.equal(h.order.includes('measure'), false);
    assert.deepEqual(h.github.labels, []);
  });

  test('--help says what to run after a refusal', () => {
    const { stdout } = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.match(stdout, /light-scope \(blocked\).*run nextCommand/);
    assert.match(stdout, /Run nextCommand when .*, not the handoff again/);
  });
});

/**
 * Real git, the real ratchet checks (knip's report alone is read from
 * `knip.json`) and the real evidence store: what a banking commit does to the
 * branch, and what close then finds.
 */
describe('story-handoff — lowered baselines are banked once, before the suite', () => {
  const DEAD = 'baselines/dead-exports.json';
  const PRODUCTION = 'baselines/dead-exports-production.json';
  const CYCLOMATIC = 'baselines/cyclomatic.json';
  const BUDGET = 'baselines/context-budget.json';
  const SUBJECT = /^chore\(baselines\): baseline-refresh: bank /;

  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  const branchy = (ifs) =>
    `export function f(x) {\n${'  if (x) x += 1;\n'.repeat(ifs)}  return x;\n}\n`;
  const deadRow = (symbol) => ({ file: 'src/a.js', symbol });
  const BASE_DEAD = [deadRow('one'), deadRow('two')];
  const doc = (bytes) => 'x'.repeat(bytes);

  let template;
  const baseFiles = () => ({
    'AGENTS.md': doc(5000),
    'knip.json': json({ dead: BASE_DEAD, production: BASE_DEAD }),
    'src/a.js': branchy(19),
    'src/b.js': branchy(14),
    [DEAD]: json({ kernelVersion: '6', rows: BASE_DEAD }),
    [PRODUCTION]: json({ mode: 'production', rows: BASE_DEAD }),
    [CYCLOMATIC]: json({
      ceiling: 12,
      rows: [
        { file: 'src/a.js', methodsAboveCeiling: 1, maxCyclomatic: 20 },
        { file: 'src/b.js', methodsAboveCeiling: 1, maxCyclomatic: 15 },
      ],
    }),
    [BUDGET]: json({
      toleranceBytes: 100,
      tiers: {
        alwaysLoaded: {
          totalBytes: 5000,
          files: [{ path: 'AGENTS.md', bytes: 5000 }],
        },
      },
    }),
  });

  /** The Story burns down one export, one breach and half the entry doc. */
  const LOWERED = {
    'AGENTS.md': doc(3000),
    'knip.json': json({ dead: [deadRow('one')], production: BASE_DEAD }),
    'src/a.js': branchy(15),
    'src/b.js': branchy(2),
  };

  function storyRepo(files = LOWERED) {
    template ??= makeGitTemplate({
      prefix: 'handoff-bank-',
      files: baseFiles(),
    });
    const repo = copyGitRepo(template, { prefix: 'handoff-bank-' });
    const origin = makeTempDir('handoff-bank-origin-');
    runGit(origin, 'init', '-q', '--bare');
    runGit(repo, 'remote', 'add', 'origin', origin);
    runGit(repo, 'push', '-q', 'origin', 'main');
    runGit(repo, 'fetch', '-q', 'origin');
    runGit(repo, 'checkout', '-q', '-b', `story-${STORY}`);
    commitFiles(repo, files, 'feat: the change');
    return repo;
  }

  function commitFiles(repo, files, subject) {
    writeFiles(repo, files);
    runGit(repo, 'add', '-A');
    runGit(repo, 'commit', '-q', '-m', subject);
  }

  const bankConfig = (ratchets = {}, commands = {}) =>
    configFor({
      project: { baseBranch: 'main', paths: { tempRoot }, commands },
      delivery: {
        quality: {
          ratchets,
          gates: {
            crap: { enabled: true, targetDirs: ['src'] },
            mutation: { enabled: true },
          },
        },
      },
    });

  const read = (repo, rel) =>
    JSON.parse(readFileSync(path.join(repo, rel), 'utf8'));
  const subjects = (repo) =>
    runGit(repo, 'log', '--format=%s', 'origin/main..HEAD').split('\n');

  const knipOf = (rows) => ({
    ok: true,
    envelope: {
      issues: rows.map(({ file, symbol }) => ({
        file,
        exports: [{ name: symbol }],
      })),
    },
  });

  /** Run each child for real where it matters; count every spawn by its key. */
  function realChildren(repo, config, { knip, gates = {} } = {}) {
    const calls = [];
    const capture = () => {
      const out = { text: '' };
      out.write = (s) => {
        out.text += s;
      };
      return out;
    };
    const ratchet = async (cli, args, extra) => {
      const stdout = capture();
      const stderr = capture();
      const status = await cli({
        argv: args.slice(1),
        cwd: repo,
        stdout,
        stderr,
        ...extra,
      });
      return { status, stdout: stdout.text, stderr: stderr.text };
    };
    const readKnip = ({ production }) =>
      knipOf(read(repo, 'knip.json')[production ? 'production' : 'dead']);
    const evidence = async (args) => {
      const stdout = capture();
      const line = (m) => stdout.write(`${m}\n`);
      const { wrapperArgs, runnerArgs } = splitOnDashDash(args.slice(1));
      const params = { ...parseWrapperArgs(wrapperArgs), runnerArgs };
      const status = gates[params.gate] ?? 0;
      await runEvidenceGate(
        { ...params, cwd: tempRoot },
        {
          logger: { info: line, warn: line, error: line, fatal: line },
          spawnFn: () => ({ status }),
          runSuiteFn: async () => status,
          loadConfigFn: () => config,
        },
      );
      process.exitCode = undefined;
      return { status, stdout: stdout.text, stderr: '' };
    };
    const run = async (cmd, args) => {
      const key = commandKey(cmd, args);
      calls.push({ key, args, head: runGit(repo, 'rev-parse', 'HEAD') });
      if (cmd === 'git') {
        const res = gitSpawn(repo, ...args);
        return { stdout: '', stderr: '', ...res };
      }
      if (key.startsWith('check-dead-exports.js')) {
        return ratchet(runDeadExportsCheck, args, {
          runKnipImpl: knip ?? readKnip,
        });
      }
      if (key === 'check-cyclomatic.js') {
        return ratchet(runCyclomaticCheck, args, {
          resolveConfigImpl: () => config,
        });
      }
      if (path.basename(args[0]) === 'evidence-gate.js') return evidence(args);
      return { status: 0, stdout: 'seated: 0', stderr: '' };
    };
    run.calls = calls;
    return run;
  }

  function bankHarness(repo, { ratchets, commands, ...children } = {}) {
    const config = bankConfig(ratchets, commands);
    const h = harness({
      cwd: repo,
      config,
      scripts: { test: 'x' },
      sync: { synced: true, kind: 'merge-commit', changedPaths: [] },
    });
    const run = realChildren(repo, config, children);
    Object.assign(h.deps, {
      git: gitSpawn,
      runCommand: run,
      scopeGate: applyChangedFileScope,
      presentBaselines: ['mutation'],
      pruneStaleCrap: async () => ({ pruned: 0 }),
      getChangedFilesFn: undefined,
    });
    h.lines = [];
    h.deps.progress = (tag, msg) => h.lines.push(`${tag} ${msg}`);
    return { ...h, calls: run.calls, config };
  }

  /** A strict `commit-msg` hook the branch's own status never lists. */
  function strictHook(repo, opts) {
    installStrictCommitMsgHook(repo, opts);
    writeFiles(repo, { '.git/info/exclude': '.githooks/\n' });
  }

  const countOf = (calls, key) => calls.filter((c) => c.key === key).length;
  const RATCHETS = [
    'check-dead-exports.js',
    'check-dead-exports.js --production',
    'check-cyclomatic.js',
  ];
  const bankStep = (envelope) =>
    envelope.steps.find((s) => s.name === 'bank-lower-baselines');

  /** What close reads of the branch as it now stands: `null`, or trusted. */
  const readyFor = (repo, config) =>
    readReadyHandoff(
      STORY,
      config,
      checkedIdentity({
        cwd: repo,
        baseBranch: 'main',
        config,
        git: gitSpawn,
      }),
    );

  test('AC-1/AC-2/AC-3: one commit lowers every baseline before the suite, and close trusts the banked tree and pushes nothing', async () => {
    const repo = storyRepo();
    strictHook(repo);
    const h = bankHarness(repo);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));

    assert.equal(subjects(repo).length, 2);
    assert.match(subjects(repo)[0], SUBJECT);
    assert.deepEqual(read(repo, DEAD), {
      kernelVersion: '6',
      rows: [deadRow('one')],
    });
    assert.deepEqual(read(repo, PRODUCTION).rows, BASE_DEAD);
    assert.deepEqual(read(repo, CYCLOMATIC).rows, [
      { file: 'src/a.js', methodsAboveCeiling: 1, maxCyclomatic: 16 },
    ]);
    assert.equal(read(repo, BUDGET).tiers.alwaysLoaded.totalBytes, 3000);
    const body = runGit(repo, 'log', '-1', '--format=%b');
    assert.match(body, /- src\/a\.js: two/);
    assert.match(body, /- src\/a\.js: 1\/20 -> 1\/16/);
    assert.match(body, /- src\/b\.js: removed/);
    assert.match(body, /- alwaysLoaded: 5000 -> 3000 bytes/);

    for (const key of RATCHETS) assert.equal(countOf(h.calls, key), 1, key);
    const head = runGit(repo, 'rev-parse', 'HEAD');
    const suite = h.calls.find((c) => c.key === 'evidence-gate.js');
    assert.equal(suite.head, head, 'the suite ran on the banked tree');
    assert.equal(envelope.headSha, head);

    assert.deepEqual(readyFor(repo, h.config).gates, envelope.gates);
    const pushed = pushStoryBranch({
      cwd: repo,
      storyBranch: `story-${STORY}`,
      progress: () => {},
    });
    assert.equal(pushed.outcome, 'skipped-already-at-head');
    assert.equal(runGit(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(runGit(repo, 'status', '--porcelain'), '');
  });

  test('AC-1: a branch whose only formattable file is the banked one is ready for the banked tree', async () => {
    const repo = storyRepo({ 'AGENTS.md': doc(3000) });
    const h = bankHarness(repo);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(countOf(h.calls, 'format'), 0);
    assert.equal(subjects(repo).length, 2);
    assert.ok(readyFor(repo, h.config));
  });

  test('a re-run at the banked head spawns nothing and banks nothing', async () => {
    const repo = storyRepo();
    await bankHarness(repo).run();
    const head = runGit(repo, 'rev-parse', 'HEAD');
    const again = bankHarness(repo);
    const { envelope } = await again.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(runGit(repo, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(
      again.calls.map((c) => c.key),
      [],
    );
    assert.equal(bankStep(envelope).skippedByCredit, true);
  });

  for (const [cover, ratchets] of [
    ['lint', { coveredByLint: ['dead-exports', 'cyclomatic'] }],
    ['CI', { coveredByCi: ['dead-exports', 'cyclomatic'] }],
  ]) {
    test(`AC-3: ratchets covered by ${cover} are computed once by the step and banked`, async () => {
      const repo = storyRepo();
      const h = bankHarness(repo, { ratchets });
      const { envelope } = await h.run();
      assert.equal(envelope.status, 'ready');
      for (const key of RATCHETS) assert.equal(countOf(h.calls, key), 1, key);
      assert.match(envelope.steps[2].detail, new RegExp(`covered by ${cover}`));
      assert.deepEqual(read(repo, DEAD).rows, [deadRow('one')]);
      assert.equal(read(repo, CYCLOMATIC).rows.length, 1);
    });
  }

  /** The committed files, judged as a project's lint or CI job judges them. */
  async function checksExit(repo, config) {
    const quiet = { stdout: { write() {} }, stderr: { write() {} }, cwd: repo };
    const { dead } = read(repo, 'knip.json');
    return [
      await runDeadExportsCheck({
        ...quiet,
        argv: [],
        runKnipImpl: () => knipOf(dead),
      }),
      await runCyclomaticCheck({
        ...quiet,
        argv: [],
        resolveConfigImpl: () => config,
      }),
      await runBudgetCheck({ ...quiet, argv: [], config }),
    ];
  }

  test('AC-4: a later round that needs the rows again gets them back, up to the base', async () => {
    const repo = storyRepo();
    await bankHarness(repo).run();
    const base = baseFiles();
    // b.js is byte-for-byte the base's again, so no diff names it.
    commitFiles(
      repo,
      {
        'AGENTS.md': doc(5060),
        'knip.json': base['knip.json'],
        'src/a.js': branchy(17),
        'src/b.js': base['src/b.js'],
      },
      'fix: the change needs them',
    );
    const h = bankHarness(repo);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.deepEqual(read(repo, DEAD).rows, BASE_DEAD);
    assert.deepEqual(read(repo, CYCLOMATIC).rows, [
      { file: 'src/a.js', methodsAboveCeiling: 1, maxCyclomatic: 18 },
      { file: 'src/b.js', methodsAboveCeiling: 1, maxCyclomatic: 15 },
    ]);
    assert.equal(read(repo, BUDGET).tiers.alwaysLoaded.totalBytes, 5000);
    assert.deepEqual(await checksExit(repo, h.config), [0, 0, 0]);
    for (const key of RATCHETS) assert.equal(countOf(h.calls, key), 1, key);
    // Committed ahead of the checks: lint may run the same scripts.
    const lint = h.calls.find((c) => c.key === 'lint');
    assert.equal(lint.head, runGit(repo, 'rev-parse', 'HEAD'));
    assert.match(subjects(repo)[0], /baseline-refresh: put back/);
    assert.ok(readyFor(repo, h.config));
  });

  test('a later round gets them back though the base burnt them down while it ran', async () => {
    const repo = storyRepo();
    await bankHarness(repo).run();
    const base = baseFiles();
    commitFiles(
      repo,
      { 'knip.json': base['knip.json'], 'src/b.js': base['src/b.js'] },
      'fix: the change needs them',
    );
    const story = `story-${STORY}`;
    runGit(repo, 'checkout', '-q', '-b', 'landed', 'main');
    commitFiles(
      repo,
      {
        [DEAD]: json({ kernelVersion: '6', rows: [] }),
        [CYCLOMATIC]: json({ ceiling: 12, rows: [] }),
      },
      'fix: burnt down',
    );
    runGit(repo, 'checkout', '-q', story);
    const h = bankHarness(repo);
    const { syncFromBase } = h.deps;
    h.deps.syncFromBase = async (args) => {
      const synced = await syncFromBase(args);
      runGit(repo, 'update-ref', 'refs/remotes/origin/main', 'landed');
      return synced;
    };
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.deepEqual(read(repo, DEAD).rows, BASE_DEAD);
    assert.equal(read(repo, CYCLOMATIC).rows.length, 2);
  });

  test('AC-4: a later round that needs nothing back adds no commit but its own', async () => {
    const repo = storyRepo();
    await bankHarness(repo).run();
    commitFiles(repo, { 'src/c.js': branchy(1) }, 'fix: something else');
    const { envelope } = await bankHarness(repo).run();
    assert.equal(envelope.status, 'ready');
    assert.equal(subjects(repo)[0], 'fix: something else');
    assert.ok(!stepNames(envelope).includes('restore-banked'));
  });

  test('AC-4: a row worse than the base, or one it never held, still fails', async () => {
    const repo = storyRepo();
    await bankHarness(repo).run();
    commitFiles(
      repo,
      {
        'knip.json': json({
          dead: [...BASE_DEAD, deadRow('three')],
          production: BASE_DEAD,
        }),
        'src/a.js': branchy(22),
      },
      'fix: worse',
    );
    const { envelope } = await bankHarness(repo).run();
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'preflight');
    const { detail } = stopStep(envelope);
    assert.match(detail, /dead-exports ratchet finding: \+ src\/a\.js: three/);
    assert.match(detail, /! src\/a\.js: worst function c=23 \(recorded 20\)/);
    assert.deepEqual(read(repo, DEAD).rows, BASE_DEAD);
  });

  test('AC-5: a commit the hook refuses leaves the files, names the rule and hands off', async () => {
    const repo = storyRepo();
    strictHook(repo, { maxLine: 40 });
    const head = runGit(repo, 'rev-parse', 'HEAD');
    const h = bankHarness(repo);
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(bankStep(envelope).outcome, 'skipped');
    assert.match(bankStep(envelope).detail, /hook refused it \[body-max-line/);
    assert.ok(h.lines.some((l) => /⚠️ not committed.*body-max/.test(l)));
    assert.equal(runGit(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(runGit(repo, 'status', '--porcelain'), '');
    assert.deepEqual(read(repo, DEAD).rows, BASE_DEAD);
  });

  test('AC-5: a failed knip run and an unparseable file skip their own baseline by name', async () => {
    const repo = storyRepo({ ...LOWERED, 'src/b.js': 'export function (' });
    const h = bankHarness(repo, {
      ratchets: { coveredByCi: ['dead-exports', 'dead-exports-production'] },
      knip: ({ production }) =>
        production
          ? { ok: true, envelope: { odd: true } }
          : { ok: false, error: 'spawn failed: no npx' },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    const { detail } = bankStep(envelope);
    assert.match(
      detail,
      /dead-exports\.json: knip failed: spawn failed: no npx/,
    );
    assert.match(detail, /dead-exports-production\.json: knip report unusable/);
    assert.match(detail, /cyclomatic\.json: parse-errors/);
    for (const rel of [DEAD, PRODUCTION, CYCLOMATIC]) {
      assert.deepEqual(read(repo, rel), JSON.parse(baseFiles()[rel]), rel);
    }
    assert.equal(read(repo, BUDGET).tiers.alwaysLoaded.totalBytes, 3000);
    assert.equal(runGit(repo, 'status', '--porcelain'), '');
  });

  test('AC-5: a baseline that does not parse is left alone', async () => {
    const repo = storyRepo({ ...LOWERED, [BUDGET]: '{ torn' });
    const { envelope } = await bankHarness(repo).run();
    assert.equal(envelope.status, 'ready');
    assert.match(bankStep(envelope).detail, /context-budget\.json: unreadable/);
    assert.equal(readFileSync(path.join(repo, BUDGET), 'utf8'), '{ torn');
  });

  test('AC-6: an unformatted file is a finding naming the format command, and nobody rewrites it', async () => {
    const repo = storyRepo();
    const head = runGit(repo, 'rev-parse', 'HEAD');
    const h = bankHarness(repo, {
      commands: { formatWrite: 'npm run tidy' },
      gates: { format: 1 },
    });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'fix-required');
    assert.match(
      stopStep(envelope).detail,
      /^format finding.* — fix and commit, then re-run\. Run `npm run tidy` to auto-fix/,
    );
    assert.equal(runGit(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(runGit(repo, 'status', '--porcelain'), '');
  });
});

/**
 * Real git, the real base sync and the real baseline compare; every other
 * child is a double. Another pull request lands on the shared `origin/main`
 * while a run is under way.
 */
describe('story-handoff — one run compares with one base commit', () => {
  const ROWS = 'baselines/mutation.json';
  const BRANCH = `story-${STORY}`;
  const scores = (a, b) =>
    JSON.stringify({
      $schema: 'mutation.schema.json',
      kernelVersion: currentKernelVersion('mutation'),
      rows: [
        { path: 'src/a.js', score: a, killed: 1, survived: 0 },
        { path: 'src/b.js', score: b, killed: 1, survived: 0 },
      ],
    });
  const settings = (baseSync) => ({
    project: {
      baseBranch: 'main',
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
    delivery: {
      close: { baseSync },
      quality: {
        gates: {
          mutation: {
            floors: { '*': { score: 1 } },
            tolerance: { kind: 'absolute', value: 0.5 },
          },
        },
      },
    },
  });

  function commitAll(repo, files, subject) {
    writeFiles(repo, files);
    runGit(repo, 'add', '-A');
    runGit(repo, 'commit', '-q', '-m', subject);
  }

  /** A Story branch off `main`, and a run over it. */
  function delivery(baseSync = 'always') {
    const repo = makeGitTemplate({
      prefix: 'one-base-',
      files: {
        '.agentrc.json': JSON.stringify(settings(baseSync)),
        'src/a.js': 'export const a = 1;\n',
        'src/b.js': 'export const b = 1;\n',
        [ROWS]: scores(80, 80),
      },
    });
    const origin = makeTempDir('one-base-origin-');
    runGit(origin, 'init', '-q', '--bare');
    runGit(repo, 'remote', 'add', 'origin', origin);
    runGit(repo, 'push', '-q', 'origin', 'main');
    runGit(repo, 'checkout', '-q', '-b', BRANCH);
    commitAll(repo, { 'src/a.js': 'export const a = 2;\n' }, 'feat: mine');

    const { delivery: ownSettings } = settings(baseSync);
    const config = configFor({ delivery: ownSettings });
    const h = harness({ cwd: repo, config, scripts: { test: 'x' } });
    const { runCommand } = h.deps;
    const refs = [];
    Object.assign(h.deps, {
      git: gitSpawn,
      syncFromBase: syncBranchFromBase,
      pruneStaleCrap: async () => ({ pruned: 0 }),
      presentBaselines: ['mutation'],
      runCommand: async (cmd, args, opts) => {
        const out = await runCommand(cmd, args, opts);
        if (cmd === 'git') {
          return { stdout: '', stderr: '', ...gitSpawn(repo, ...args) };
        }
        if (commandKey(cmd, args) !== 'check-baselines.js mutation') return out;
        refs.push(opts.env.BASELINE_REF);
        // Each real check is a process of its own, with nothing read yet.
        forgetBaseReads();
        const { exitCode, output } = await runCheckBaselines({
          argv: ['--no-friction', ...args.slice(1)],
          cwd: repo,
          env: { BASELINE_REF: opts.env.BASELINE_REF },
        });
        return { status: exitCode, stdout: output, stderr: '' };
      },
    });

    /** Another pull request raises `src/b.js`; the push moves `origin/main`. */
    const land = (score) => {
      runGit(repo, 'checkout', '-q', '--detach', 'origin/main');
      const source = `export const b = ${score};\n`;
      commitAll(repo, { 'src/b.js': source, [ROWS]: scores(80, score) }, 'fix');
      runGit(repo, 'push', '-q', 'origin', 'HEAD:main');
      runGit(repo, 'checkout', '-q', BRANCH);
      return runGit(repo, 'rev-parse', 'origin/main');
    };
    /** Close's own sync, then its branch check, `between` them. */
    const close = async (between = () => {}) => {
      const run = {
        cwd: repo,
        storyId: STORY,
        storyBranch: BRANCH,
        baseBranch: 'main',
        provider: {},
        progress: () => {},
      };
      const synced = await runBaseSyncPhase({ ...run, worktreePath: repo });
      between();
      return runBranchCheckPhase({
        ...run,
        config,
        baseSync: synced,
        gitSpawn,
        runHandoff: (input) => runStoryHandoff(input, h.deps),
        reviewOverridden: false,
        onRevalidation: () => {},
      });
    };
    const shaOf = (ref) => runGit(repo, 'rev-parse', ref);
    return { ...h, repo, refs, land, close, shaOf };
  }

  test('AC-1: a base that moves after the merge changes nothing for the handoff', async () => {
    const d = delivery();
    const merged = d.land(90);
    d.deps.syncFromBase = async (args) => {
      const synced = await syncBranchFromBase(args);
      d.land(99);
      return synced;
    };
    const { envelope } = await d.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.notEqual(d.shaOf('origin/main'), merged, 'fixture: the ref moved');
    assert.deepEqual(d.refs, [merged]);
  });

  test('AC-1: a regression the Story itself made is still found', async () => {
    const d = delivery();
    commitAll(d.repo, { [ROWS]: scores(60, 80) }, 'feat: worse');
    d.deps.syncFromBase = async (args) => {
      const synced = await syncBranchFromBase(args);
      d.land(99);
      return synced;
    };
    const { envelope } = await d.run();
    assert.equal(envelope.status, 'fix-required');
    const log = readFileSync(envelope.evidencePath, 'utf8');
    assert.match(log, /src\/a\.js/);
    assert.doesNotMatch(log, /src\/b\.js/);
  });

  test('AC-2: a close that runs the handoff compares with the commit it synced to', async () => {
    const d = delivery();
    const merged = d.land(90);
    const checked = await d.close(() => d.land(99));
    assert.equal(checked.gates['check-baselines-independent'], 'passed');
    assert.notEqual(d.shaOf('origin/main'), merged, 'fixture: the ref moved');
    assert.deepEqual(d.refs, [merged]);
  });

  test('AC-3: a skipped merge still compares with the merge base', async () => {
    const d = delivery('on-conflict');
    const base = d.shaOf('main');
    await d.run();
    commitAll(d.repo, { 'src/a.js': 'export const a = 3;\n' }, 'fix: more');
    d.land(90);
    const { envelope } = await d.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.equal(envelope.baseMerge.skipped, 'conflict-free');
    assert.deepEqual(d.refs, [base, base]);
  });

  test('AC-4: a close right after a ready handoff starts no check', async () => {
    const d = delivery();
    assert.equal((await d.run()).envelope.status, 'ready');
    d.runCommand.calls.length = 0;
    const checked = await d.close();
    assert.equal(checked.gates['check-baselines-independent'], 'passed');
    assert.deepEqual(spawned(d.runCommand), []);
  });

  test('AC-5: a handoff that starts after the base moved merges it first', async () => {
    const d = delivery();
    await d.run();
    const landed = d.land(90);
    const { envelope } = await d.run();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.equal(envelope.steps[0].outcome, 'ran');
    assert.equal(runGit(d.repo, 'merge-base', landed, 'HEAD'), landed);
    assert.equal(d.refs.at(-1), landed);
  });
});
