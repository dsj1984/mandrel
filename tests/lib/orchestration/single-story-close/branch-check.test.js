/**
 * Close's `close-validation` phase over a real git branch and the real handoff,
 * whose child processes and review alone are doubles: what close trusts, what
 * it has checked again, and how each way the handoff ends, ends close.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { gitSpawn } from '../../../../.agents/scripts/lib/git-utils.js';
import { failedTerminalFor } from '../../../../.agents/scripts/lib/orchestration/single-story-close/failed-terminal.js';
import { runBranchCheckPhase } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/branch-check.js';
import { exitCodeForTerminal } from '../../../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { runStoryHandoff } from '../../../../.agents/scripts/lib/orchestration/story-handoff.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../../../fixtures/git-fixture.js';

const STORY = 6477;
const CLEAN = { halted: false, severity: { critical: 0 } };
const CRITICAL = { ...CLEAN, halted: true, severity: { critical: 1 } };

let tempRoot;
let repo;
let template;
beforeEach(() => {
  template ??= makeGitTemplate({
    prefix: 'branch-check-',
    files: { 'src/a.js': 'export const a = 1;\n', 'baselines/crap.json': '{}' },
  });
  tempRoot = makeTempDir('branch-check-temp-');
  repo = copyGitRepo(template, { prefix: 'branch-check-' });
  const origin = makeTempDir('branch-check-origin-');
  runGit(origin, 'init', '-q', '--bare');
  runGit(repo, 'remote', 'add', 'origin', origin);
  runGit(repo, 'push', '-q', 'origin', 'main');
  runGit(repo, 'fetch', '-q', 'origin');
  runGit(repo, 'checkout', '-q', '-b', `story-${STORY}`);
  commit({ 'src/a.js': 'export const a = 2;\n' }, 'feat: the change');
});
afterEach(() => {
  for (const dir of [tempRoot, repo]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function commit(files, subject) {
  writeFiles(repo, files);
  runGit(repo, 'add', '-A');
  runGit(repo, 'commit', '-q', '-m', subject);
}

const configWith = ({
  commands = {},
  quality = {},
  baseBranch = 'main',
} = {}) => ({
  project: { baseBranch, paths: { tempRoot }, commands },
  delivery: { quality: { gates: { crap: { enabled: true } }, ...quality } },
});

/** The check a spawn runs, by gate or script name. */
function checkOf(cmd, args) {
  if (cmd === 'git') return 'git';
  const at = args.indexOf('--gate');
  const script = path.basename(args[0]);
  if (script === 'evidence-gate.js') return args[at + 1];
  return args.includes('crap') && at === -1 ? `${script} crap` : script;
}

const PASSES = {
  'coverage-capture.js':
    '[coverage-capture] Wrote content-digest capture stamp',
  'update-crap-baseline.js': 'seated: 0',
};

/**
 * A branch whose handoffs and closes share one state file. `spawned` names
 * every check either of them started since it was last read.
 */
function delivery({ outputs = {}, deposit = CLEAN, contract, ...seams } = {}) {
  let checks = [];
  const blocks = [];
  const lines = [];
  const runHandoff = (input) =>
    runStoryHandoff(input, {
      runCommand: async (cmd, args) => {
        const check = checkOf(cmd, args);
        checks.push(check);
        if (cmd === 'git') {
          return { stdout: '', stderr: '', ...gitSpawn(repo, ...args) };
        }
        const given = outputs[check];
        const { status = 0, stdout = PASSES[check] ?? '' } = given ?? {};
        return { status, stdout, stderr: '' };
      },
      syncFromBase: async () => ({
        synced: true,
        kind: 'noop-already-current',
      }),
      probeReview: () => ({ deposit: null }),
      computeReview: async () => ({
        written: true,
        path: '/tmp/review.json',
        deposit: typeof deposit === 'function' ? deposit() : deposit,
      }),
      readReviewHistoryFn: () => ({ runs: [], overridden: [] }),
      readPackageScriptsFn: () => ({ 'test:coverage': 'x' }),
      readContract: async () => ({ acceptance: [], verify: [], ...contract }),
      resolveAppCheck: () => ({
        required: false,
        reason: 'none',
        screens: null,
      }),
      scanTestWeakening: () => ({ findings: [] }),
      pruneStaleCrap: async () => ({ pruned: 0 }),
      block: async (stop) => blocks.push(stop),
      emitFriction: async () => true,
      evidenceCwd: tempRoot,
      ...seams,
    });
  const handoff = async (config = configWith(), extra = {}) => {
    const input = { storyId: STORY, cwd: repo, config, ...extra };
    return (await runHandoff(input)).envelope;
  };
  const close = (config = configWith(), extra = {}) =>
    runBranchCheckPhase({
      cwd: repo,
      storyId: STORY,
      storyBranch: `story-${STORY}`,
      baseBranch: 'main',
      config,
      baseSync: null,
      gitSpawn,
      provider: {},
      runHandoff,
      reviewOverridden: false,
      onRevalidation: () => {},
      progress: (_tag, line) => lines.push(line),
      ...extra,
    });
  const spawned = () => {
    const seen = checks.filter((c) => c !== 'git');
    checks = [];
    return seen;
  };
  return { handoff, close, spawned, blocks, lines, outputs };
}

const EVERY_CHECK = [
  'typecheck',
  'lint',
  'format',
  'quality-preview.js',
  'coverage-capture.js',
  'update-crap-baseline.js',
  'quality-preview.js crap',
  'check-baselines.js',
];

/** The terminal a close that threw `err` ends with. */
const endingOf = (err) => {
  assert.ok(err instanceof Error);
  err.closePhase = 'close-validation';
  return failedTerminalFor(err, { storyId: STORY });
};
const thrownBy = (promise) =>
  promise.then(
    () => assert.fail('close must throw'),
    (err) => err,
  );

describe('AC-1: a branch the handoff has just checked', () => {
  it('starts nothing, and names the gates the handoff ran', async () => {
    const d = delivery();
    const envelope = await d.handoff();
    assert.equal(envelope.status, 'ready', JSON.stringify(envelope.steps));
    assert.deepEqual(d.spawned(), EVERY_CHECK);
    const checked = await d.close();
    assert.deepEqual(d.spawned(), []);
    assert.deepEqual(checked.gates, {
      typecheck: 'passed',
      lint: 'passed',
      format: 'passed',
      'coverage-capture': 'passed',
      'quality-preview-crap': 'passed',
      'check-baselines-coverage': 'passed',
    });
    assert.equal(checked.pending, false);
    assert.equal(checked.revalidation, undefined);
  });

  it('is still that branch after its commit was reworded', async () => {
    const d = delivery();
    await d.handoff();
    d.spawned();
    runGit(repo, 'commit', '-q', '--allow-empty', '-m', 'docs: say why');
    await d.close();
    assert.deepEqual(d.spawned(), []);
  });

  it('AC-7: whose handoff seated baseline rows is not checked again either', async () => {
    let seated = 0;
    const d = delivery();
    d.outputs['update-crap-baseline.js'] = {
      get stdout() {
        seated += 1;
        if (seated > 1) return 'seated: 0';
        writeFiles(repo, { 'baselines/crap.json': '{"rows":1}' });
        return 'seated: 1';
      },
    };
    const envelope = await d.handoff();
    assert.equal(envelope.status, 'ready');
    assert.match(
      runGit(repo, 'log', '-1', '--format=%s'),
      /baseline-refresh: seat rows/,
    );
    d.spawned();
    await d.close();
    assert.deepEqual(d.spawned(), []);
  });

  it('hands over why coverage was left to CI', async () => {
    const quality = {
      gates: {
        crap: { enabled: true },
        coverage: { suiteOfRecord: 'ci', ciRatchetCheck: 'ratchet' },
      },
    };
    const d = delivery();
    await d.handoff(configWith({ quality }));
    const checked = await d.close(configWith({ quality }));
    assert.equal(checked.coverageDeferred, 'suite-of-record-ci');
    assert.equal(checked.gates['coverage-capture'], 'deferred');
  });
});

describe('AC-2: any other branch runs the handoff in the Story worktree', () => {
  for (const [label, prepare] of [
    ['never handed off', async () => {}],
    [
      'with a state file from an older version',
      async () => {
        const file = path.join(
          tempRoot,
          'orchestration',
          `story-handoff-${STORY}.json`,
        );
        const headSha = runGit(repo, 'rev-parse', 'HEAD').trim();
        writeFiles(path.dirname(file), {
          [path.basename(file)]: JSON.stringify({
            state: { preflightHead: headSha, creditHead: headSha },
            envelope: { status: 'ready', headSha },
          }),
        });
      },
    ],
    [
      'whose content changed after its handoff',
      async (d) => {
        await d.handoff();
        d.spawned();
        commit({ 'src/a.js': 'export const a = 3;\n' }, 'fix: by hand');
      },
    ],
  ]) {
    it(label, async () => {
      const d = delivery();
      await prepare(d);
      const checked = await d.close();
      assert.deepEqual(d.spawned(), EVERY_CHECK);
      assert.equal(checked.gates.lint, 'passed');
      assert.ok(
        d.lines.some((l) => l.includes(`Running the handoff in ${repo}`)),
      );
      const pushed = gitSpawn(repo, 'ls-remote', 'origin', `story-${STORY}`);
      assert.match(
        pushed.stdout,
        new RegExp(runGit(repo, 'rev-parse', 'HEAD').trim()),
      );
      await d.close();
      assert.deepEqual(d.spawned(), [], 'and it is checked from then on');
    });
  }
});

describe('AC-3: a setting no tree holds', () => {
  it('changed after the handoff re-runs only what it affects', async () => {
    const d = delivery();
    await d.handoff();
    d.spawned();
    const stricter = configWith({ commands: { lint: 'npm run lint:strict' } });
    await d.close(stricter);
    assert.deepEqual(d.spawned(), ['lint']);
    await d.close(stricter);
    assert.deepEqual(d.spawned(), []);
  });

  it('that names another base branch is not vouched for', async () => {
    const d = delivery();
    await d.handoff();
    const err = await thrownBy(
      d.close(configWith({ baseBranch: 'release' }), {
        baseBranch: 'release',
        runHandoff: async () => {
          throw new Error('checked again');
        },
      }),
    );
    assert.match(err.message, /checked again/);
  });
});

describe('AC-4: how a handoff that is not ready ends close', () => {
  it('an expired lock wait → pending, exit 3', async () => {
    const d = delivery({
      outputs: { 'coverage-capture.js': { status: 75, stdout: '' } },
    });
    const checked = await d.close();
    assert.equal(checked.pending, true);
    assert.equal(checked.gates, null);
    assert.equal(exitCodeForTerminal({ status: 'pending' }), 3);
  });

  it('findings → failed, naming each and the handoff', async () => {
    const d = delivery({
      outputs: { lint: { status: 1 }, format: { status: 1 } },
    });
    const terminal = endingOf(await thrownBy(d.close()));
    assert.equal(terminal.status, 'failed');
    assert.match(terminal.failure.reason, /lint finding/);
    assert.match(terminal.failure.reason, /format finding/);
    assert.equal(
      terminal.nextCommand,
      `node .agents/scripts/story-handoff.js --story ${STORY} --cwd ${repo}`,
    );
    assert.deepEqual(d.blocks, [], 'labels untouched');
  });

  it('a baselines finding names its gate and kinds', async () => {
    const stdout = '  - crap: FAIL (breaches=1, regressions=0)';
    const d = delivery({
      outputs: { 'check-baselines.js': { status: 1, stdout } },
    });
    const terminal = endingOf(await thrownBy(d.close()));
    assert.equal(terminal.gates['check-baselines-coverage'], 'failed');
    assert.deepEqual(terminal.failure.baselinesKinds, ['crap']);
  });

  it('a block → blocked, beside the label the handoff flipped', async () => {
    const d = delivery({
      outputs: { 'coverage-capture.js': { status: 77, stdout: '' } },
    });
    const terminal = endingOf(await thrownBy(d.close()));
    assert.equal(terminal.status, 'blocked');
    assert.equal(terminal.blocked.blockClass, 'handoff-blocked');
    assert.equal(terminal.blocked.recovery, 'operator');
    assert.match(terminal.blocked.reason, /host-resources/);
    assert.equal(
      terminal.nextCommand,
      `node .agents/scripts/single-story-close.js --story ${STORY}`,
    );
    assert.equal(d.blocks.length, 1);
  });

  for (const [reason, blockClass] of [
    ['review-no-verdict', 'review-no-verdict'],
    ['review-cap', 'review-cap'],
    ['base-branch-unconfirmed', 'base-sync-refused'],
    ['merge-driver-unregistered', 'base-sync-refused'],
    ['push-rejected', 'handoff-blocked'],
  ]) {
    it(`a ${reason} block is a ${blockClass}`, async () => {
      const err = await thrownBy(
        delivery().close(configWith(), {
          runHandoff: async () => ({
            envelope: {
              status: 'blocked',
              failedStep: 'x',
              reason,
              steps: [{ name: 'x', detail: 'why' }],
            },
          }),
        }),
      );
      assert.equal(endingOf(err).blocked.blockClass, blockClass);
    });
  }

  it('a light receipt that outgrew the light path still points at the planner', async () => {
    const lines = Array.from(
      { length: 1500 },
      (_, i) => `export const v${i} = ${i};`,
    );
    commit({ 'src/big.js': `${lines.join('\n')}\n` }, 'feat: far more');
    const d = delivery({ contract: { light: true } });
    const terminal = endingOf(await thrownBy(d.close()));
    assert.equal(terminal.status, 'blocked');
    assert.equal(terminal.blocked.blockClass, 'handoff-blocked');
    assert.equal(terminal.nextCommand, `/mandrel-plan ${STORY}`);
    assert.deepEqual(d.spawned(), [], 'nothing was checked');
  });
});

describe('AC-5: the app check', () => {
  it('missing, it ends close with the flags; answered, close goes on', async () => {
    const d = delivery({
      resolveAppCheck: () => ({
        required: true,
        reason: 'the change touches 1 UI path(s)',
        screens: 'v1',
      }),
    });
    const terminal = endingOf(await thrownBy(d.close()));
    assert.equal(terminal.status, 'failed');
    assert.match(terminal.failure.reason, /--app-check checked\|not-possible/);
    assert.match(terminal.failure.reason, /--app-evidence/);
    assert.match(terminal.nextCommand, /story-handoff\.js/);
    const envelope = await d.handoff(configWith(), {
      appCheck: { status: 'checked', evidence: 'opened /home' },
    });
    assert.equal(envelope.status, 'ready');
    d.spawned();
    await d.close();
    assert.deepEqual(d.spawned(), []);
    // A later change off the screens needs no new answer.
    commit({ 'src/a.js': 'export const a = 4;\n' }, 'fix: not a screen');
    const checked = await d.close();
    assert.equal(checked.gates.lint, 'passed');
  });
});

describe('an operator who rejected the review', () => {
  it('gets the rest of the handoff, and the CRITICAL left for close to record', async () => {
    const d = delivery({ deposit: CRITICAL });
    const err = await thrownBy(d.close());
    assert.match(err.message, /CRITICAL/);
    const checked = await d.close(configWith(), { reviewOverridden: true });
    assert.equal(checked.gates.lint, 'passed');
  });
});

describe('a base close has just merged', () => {
  it('is not merged again, and the skipped one still sets what rows compare with', async () => {
    const mergeBase = runGit(repo, 'merge-base', 'origin/main', 'HEAD').trim();
    const seen = [];
    const d = delivery({
      syncFromBase: async () => assert.fail('close owns the sync'),
    });
    await d.close(configWith(), {
      baseSync: { kind: 'skipped', baselineRef: mergeBase },
      runHandoff: async (input) => {
        seen.push(input.baseSync);
        return {
          envelope: await d.handoff(configWith(), { baseSync: input.baseSync }),
        };
      },
    });
    assert.deepEqual(seen, [{ baselineRef: mergeBase }]);
  });
});

describe("the suite's figures", () => {
  const spawn = { lockWaitMs: 1, hostWaitMs: null, testRunMs: 5 };
  const timed = () =>
    delivery({
      createLockChannel: () => ({
        env: {},
        drain: () => [{ kind: 'suite-timings', ...spawn }],
        dispose: () => {},
      }),
      sleep: () => new Promise(() => {}),
    });

  it("are close's own when it ran the suite, the credited run's when it trusted one", async () => {
    const d = timed();
    const own = await d.close();
    assert.deepEqual(own.suiteTimings, {
      ...spawn,
      source: 'close',
      spawns: [spawn],
    });
    const trusted = await d.close();
    assert.deepEqual(trusted.suiteTimings, {
      ...spawn,
      source: 'credited-run',
      spawns: [spawn],
    });
  });
});
