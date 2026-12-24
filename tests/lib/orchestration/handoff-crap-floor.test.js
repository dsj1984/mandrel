// A floor violation from the preflight quality-preview stops the handoff
// before the credited run with cause `crap-floor`; a re-run at the same HEAD
// accepts it; a new commit judges it again. Every seam is injected.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { signalsFile } from '../../../.agents/scripts/lib/config/temp-paths.js';
import { acknowledgeCrapFloor } from '../../../.agents/scripts/lib/orchestration/handoff-state.js';
import { runStoryHandoff } from '../../../.agents/scripts/lib/orchestration/story-handoff.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { runCli as runPreview } from '../../../.agents/scripts/quality-preview.js';

const STORY = 6238;
const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'd'.repeat(40);

/** What the real preview prints when its CRAP runner settles `result`. */
async function previewOutput(result) {
  const out = [];
  const stream = { write: (s) => out.push(s) };
  await runPreview({
    argv: ['--changed-since', 'origin/main', '--crap-floor'],
    stdout: stream,
    stderr: stream,
    runCrap: async () => result,
  });
  return out.join('');
}

const FLOOR_OUTPUT = await previewOutput({
  exitCode: 1,
  envelope: {
    summary: { regressions: 1, newViolations: 1 },
    violations: [],
    diagnostics: [
      {
        name: 'crap-floor',
        message: 'src/a.js::busy (line 3) complexity 7 > baseline CRAP 4.00',
      },
      {
        name: 'crap-floor',
        message:
          'src/b.js::fresh (line 9) complexity 31 > new method over newMethodCeiling 30',
      },
    ],
  },
});
const NO_FLOOR_OUTPUT = await previewOutput({ exitCode: 1, envelope: null });

let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-handoff-crap-floor-');
});
afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const config = () => ({ project: { baseBranch: 'main', paths: { tempRoot } } });

/** A git double over HEAD and the pushed remote ref. */
function gitWorld() {
  const world = { head: HEAD, remote: null };
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  world.git = (_cwd, verb, ...rest) => {
    if (verb === 'branch') return ok(`story-${STORY}\n`);
    // Each commit has a tree of its own, so no re-run is a same-tree carry.
    const tree = rest.find((a) => a.endsWith('^{tree}'));
    if (tree) return ok(`tree-${tree}\n`);
    if (verb === 'rev-parse') return ok(`${world.head}\n`);
    if (verb === 'status' || verb === 'diff' || verb === 'rev-list')
      return ok();
    if (verb === 'ls-remote') {
      return ok(
        world.remote ? `${world.remote}\trefs/heads/story-${STORY}\n` : '',
      );
    }
    if (verb === 'merge-base' && rest.includes('--is-ancestor')) return ok();
    if (verb === 'merge-base') return { status: 1, stdout: '' };
    return { status: 1, stdout: '', stderr: `unexpected git ${verb}` };
  };
  return world;
}

function scriptKey(cmd, args) {
  if (cmd !== 'node') return cmd;
  const script = path.basename(args[0]);
  const at = args.indexOf('--gate');
  const gate = at === -1 ? null : args[at + 1];
  if (script === 'evidence-gate.js' && gate !== 'test') return gate;
  if (script === 'quality-preview.js' && args.includes('crap')) {
    return 'quality-preview.js --only crap';
  }
  return script;
}

function harness({ preview }) {
  const world = gitWorld();
  const calls = [];
  const reviews = [];
  const runCommand = async (cmd, args) => {
    const key = scriptKey(cmd, args);
    calls.push({ key, args });
    if (key === 'git') world.remote = world.head;
    if (key === 'quality-preview.js') return { ...preview(), stderr: '' };
    if (key === 'coverage-capture.js') {
      return {
        status: 0,
        stdout: '[coverage-capture] Wrote content-digest capture stamp.',
        stderr: '',
      };
    }
    return { status: 0, stdout: 'seated: 0', stderr: '' };
  };
  const deps = {
    readContract: async () => ({ acceptance: [], verify: [] }),
    git: world.git,
    runCommand,
    emitFriction: async () => true,
    runDuplicationRescore: async () => ({ ran: false, committed: false }),
    syncFromBase: async () => ({
      synced: true,
      kind: 'up-to-date',
      changedPaths: [],
    }),
    probeReview: () => ({ deposit: null }),
    computeReview: async (input) => {
      reviews.push(input);
      return {
        written: true,
        path: '/tmp/story-review.json',
        deposit: { halted: false, severity: { critical: 0 } },
      };
    },
    readPackageScriptsFn: () => ({ test: 'x', 'test:coverage': 'y' }),
    readReviewHistoryFn: () => ({ runs: [], overridden: [] }),
    getChangedFilesFn: () => null,
    block: async () => {},
    logDir: path.join(tempRoot, 'orchestration'),
    now: () => 0,
    evidenceCwd: tempRoot,
    scopeGate: ({ gate }) =>
      gate.skip || gate.changedFileScope
        ? { gate, skip: true }
        : { gate, cmd: gate.cmd, args: gate.args, skip: false },
    presentBaselines: [],
  };
  const run = () =>
    runStoryHandoff({ storyId: STORY, cwd: '/work', config: config() }, deps);
  const spawned = (key) => calls.filter((c) => c.key === key).length;
  return { run, world, reviews, spawned, calls };
}

const floorStop = () => ({ status: 1, stdout: FLOOR_OUTPUT });
const clean = () => ({ status: 0, stdout: 'preview clean' });

describe('handoff — the CRAP complexity floor', () => {
  test('AC-5: a floor-only preflight finding ends fix-required crap-floor, with no run and no review', async () => {
    const h = harness({ preview: floorStop });
    const { envelope, exitCode } = await h.run();
    assert.equal(exitCode, 2);
    assert.equal(envelope.status, 'fix-required');
    assert.equal(envelope.failedStep, 'preflight');
    assert.equal(envelope.cause, 'crap-floor');
    const stop = envelope.steps.findLast((s) => s.name === 'preflight');
    assert.match(
      stop.detail,
      /src\/a\.js::busy \(line 3\) complexity 7 > baseline CRAP 4\.00/,
    );
    assert.match(stop.detail, /src\/b\.js::fresh .* newMethodCeiling 30/);
    assert.match(
      stop.detail,
      /lower the complexity .* or accept the rise by re-running/,
    );
    assert.equal(h.spawned('coverage-capture.js'), 0, 'no credited run');
    assert.equal(h.reviews.length, 0, 'no review spawned');
    const preview = h.calls.find((c) => c.key === 'quality-preview.js');
    assert.ok(preview.args.includes('--crap-floor'));
  });

  test('AC-6: a same-HEAD re-run proceeds to the credited run; a new commit judges the floor again', async () => {
    const h = harness({ preview: floorStop });
    assert.equal((await h.run()).envelope.cause, 'crap-floor');
    const accepted = await h.run();
    assert.equal(accepted.envelope.status, 'ready');
    assert.equal(h.spawned('coverage-capture.js'), 1, 'the credited run ran');
    assert.equal(h.reviews.length, 1, 'the clean preflight started the review');

    h.world.head = NEXT_HEAD;
    const judged = await h.run();
    assert.equal(judged.envelope.cause, 'crap-floor');
    assert.equal(judged.envelope.headSha, NEXT_HEAD);
  });

  test('AC-6: a preview that fails without a floor is a quality-preview finding, never accepted', async () => {
    const h = harness({
      preview: () => ({ status: 1, stdout: NO_FLOOR_OUTPUT }),
    });
    assert.equal((await h.run()).envelope.cause, 'quality-preview');
    assert.equal((await h.run()).envelope.cause, 'quality-preview');
    assert.equal(h.spawned('coverage-capture.js'), 0);
  });

  test('AC-7: a clean preflight deposits the held review before ready', async () => {
    const h = harness({ preview: clean });
    const { envelope } = await h.run();
    assert.equal(envelope.status, 'ready');
    assert.equal(h.reviews.length, 1);
    assert.equal(envelope.steps.at(-1).name, 'review');
  });

  test('AC-8: the retry signal for a floor stop records cause crap-floor', async () => {
    const h = harness({ preview: floorStop });
    await h.run();
    const file = signalsFile(null, STORY, config());
    assert.ok(existsSync(file));
    const retries = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((r) => r.phase === 'handoff' && r.kind === 'retry');
    assert.equal(retries.length, 1);
    assert.equal(retries[0].details.cause, 'crap-floor');
    assert.equal(retries[0].details.failedStep, 'preflight');
  });
});

describe('acknowledgeCrapFloor', () => {
  test('records the first report at a HEAD and accepts the second', () => {
    const state = {};
    assert.equal(acknowledgeCrapFloor(state, HEAD), false);
    assert.equal(state.crapFloorHead, HEAD);
    assert.equal(acknowledgeCrapFloor(state, HEAD), true);
    assert.equal(acknowledgeCrapFloor(state, NEXT_HEAD), false);
    assert.equal(state.crapFloorHead, NEXT_HEAD);
  });
});
