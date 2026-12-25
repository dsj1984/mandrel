import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  baselineComparePreflight,
  creditedPreflight,
  deferCoverage,
  gateOutcomes,
  isCredited,
  postCaptureGates,
  recordCredit,
  releaseHeldLint,
  scorePostCapture,
} from '../../../.agents/scripts/lib/orchestration/handoff-gates.js';
import {
  moveOverCommit,
  recordResult,
  resultOf,
} from '../../../.agents/scripts/lib/orchestration/story-handoff/results.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  contentDigests,
  digestFor,
  dirtyTreeReason,
  hashCommandConfig,
  loadEvidence,
  recordPass,
} from '../../../.agents/scripts/lib/validation-evidence.js';

const ctx = (overrides = {}) => ({
  config: {
    project: { baseBranch: 'main' },
    delivery: {
      quality: {
        gates: {
          mutation: { enabled: true },
          crap: { enabled: true },
        },
      },
    },
  },
  baseBranch: 'main',
  cwd: '/work',
  evidenceCwd: '/work',
  storyId: 1,
  scripts: { test: 'x', 'test:coverage': 'y' },
  presentBaselines: ['mutation', 'crap'],
  depositor: 'coverage-capture',
  head: 'h',
  digests: { tree: 'tree-1', code: 'code-1' },
  state: { results: {} },
  env: {},
  ...overrides,
});

describe('handoff gates', () => {
  it('splits the compare: artifact-free at preflight, readers post-capture', () => {
    const [check, ...rest] = baselineComparePreflight(ctx());
    assert.deepEqual(rest, []);
    assert.equal(check.key, 'check-baselines-independent');
    assert.match(check.label, /kinds: mutation/);
    assert.deepEqual(
      postCaptureGates(ctx()).map((g) => g.name),
      ['quality-preview-crap', 'check-baselines-coverage'],
    );
  });

  it('hands the pinned base to the compares alone, never to what a pass is stored under', () => {
    const at = (baselineRef) => {
      const c = ctx({
        baselineRef,
        scopeGate: ({ gate }) => ({ cmd: gate.cmd, args: gate.args }),
      });
      const post = postCaptureGates(c);
      return {
        refs: [...baselineComparePreflight(c), ...post].map(
          (g) => g.env?.BASELINE_REF,
        ),
        identities: [
          ...[...baselineComparePreflight(c), ...creditedPreflight(c)].map(
            ({ key, args, command }) => ({ key, args, command }),
          ),
          ...post.map(({ name, args }) => ({ key: name, args })),
        ],
      };
    };
    const [one, two] = ['1', '2'].map((n) => n.repeat(40));
    assert.deepEqual(at(one).refs, [one, undefined, one]);
    assert.deepEqual(at(two).refs, [two, undefined, two]);
    assert.deepEqual(at(one).identities, at(two).identities);
    const preview = at(one).identities.find(
      ({ key }) => key === 'quality-preview-crap',
    );
    assert.deepEqual(preview.args.slice(-2), [
      '--changed-since',
      'origin/main',
    ]);
  });

  it('scores duplication with the other artifact-free kinds, in one check', () => {
    const both = ctx({ presentBaselines: ['mutation'] });
    both.config.delivery.quality.gates.duplication = { enabled: true };
    assert.deepEqual(
      baselineComparePreflight(both).map((p) => p.label),
      ['check-baselines-independent (kinds: mutation,duplication)'],
    );
  });

  it('AC-3: runs every gate past a failure and returns each finding', async () => {
    const ran = [];
    const c = ctx();
    const failures = await scorePostCapture(
      c,
      postCaptureGates(c),
      async (name) => {
        ran.push(name);
        return { status: 1, output: '', evidencePath: `/${name}.log` };
      },
    );
    assert.equal(ran.length, 2);
    assert.deepEqual(
      failures.map((f) => f.gate),
      ['quality-preview-crap', 'check-baselines-coverage'],
    );
  });

  it('says how to clear a finding when the baselines it needs were never committed', async () => {
    const c = ctx({ presentBaselines: [] });
    c.config.delivery.quality.requireBaselines = true;
    const gates = postCaptureGates(c);
    const [, coverage] = await scorePostCapture(c, gates, async () => ({
      status: 4,
      output: '',
    }));
    assert.match(coverage.finding, /then re-run\. Baselines are required/);
  });

  it('names no artifact reader after a deferral, and says so gate by gate', () => {
    const c = ctx();
    deferCoverage(c, 'over-budget');
    assert.equal(isCredited(c), false);
    assert.deepEqual(postCaptureGates(c), []);
    assert.deepEqual(gateOutcomes(c), {
      typecheck: 'passed',
      lint: 'passed',
      format: 'passed',
      'coverage-capture': 'deferred',
      'quality-preview-crap': 'skipped',
      'check-baselines-independent': 'passed',
      'check-baselines-coverage': 'skipped',
    });
  });

  it('a credit ends the deferral and reopens the scoring', () => {
    const c = ctx();
    deferCoverage(c, 'over-budget');
    recordResult(c, 'post-capture', 'any');
    recordCredit(c, { lockWait: null, suiteTimings: null, spawns: [] });
    assert.equal(isCredited(c), true);
    assert.equal(c.state.results['post-capture'], undefined);
    const outcomes = Object.values(gateOutcomes(c));
    assert.ok(outcomes.every((o) => o === 'passed'));
  });
});

const TREES = { before: 'one', after: 'two' };

/** A git over a repo whose baselines/ entry reads `world.rows`. */
function stubGit(status, world = { rows: TREES.before }) {
  return (_cwd, cmd) => {
    if (cmd === 'ls-tree') {
      return {
        status: 0,
        stdout: `040000 tree ${world.rows}\tbaselines\n040000 tree x\tsrc`,
      };
    }
    if (cmd !== 'status') return { status: 0, stdout: 'a'.repeat(40) };
    if (status instanceof Error) throw status;
    return typeof status === 'number'
      ? { status, stdout: '' }
      : { status: 0, stdout: status };
  };
}

const LINT = { cmd: 'npm', args: ['run', 'lint'] };

function resultCtx(status = '') {
  const dir = makeTempDir('handoff-credit-');
  const world = { rows: TREES.before };
  const git = stubGit(status, world);
  const lines = [];
  return {
    storyId: 6078,
    head: 'a'.repeat(40),
    cwd: dir,
    evidenceCwd: dir,
    git,
    world,
    digests: contentDigests(dir, git),
    state: { results: {} },
    progress: (_step, line) => lines.push(line),
    lines,
  };
}

const records = (c) =>
  loadEvidence(6078, { cwd: c.evidenceCwd, standalone: true }).records;

const DIRTY_CASES = [
  ['a modified file', ' M a.js'],
  ['an untracked file', '?? new-helper.ts'],
  ['a failing probe', 128],
  ['a throwing probe', new Error('spawn failed')],
];

describe('dirtyTreeReason', () => {
  it('is null on a clean tree and names the first path otherwise', () => {
    assert.equal(dirtyTreeReason('/w', stubGit('')), null);
    assert.match(
      dirtyTreeReason('/w', stubGit(' M a.js\n?? b.js')),
      /a\.js, 2 changed path/,
    );
    assert.match(dirtyTreeReason('/w', stubGit(1)), /probe failed/);
  });
});

describe('releaseHeldLint', () => {
  const command = hashCommandConfig(LINT);
  const held = (status) => {
    const c = resultCtx(status);
    recordResult(c, 'lint', command, { held: true });
    return c;
  };

  it('records the pass for the push hooks, once', () => {
    const c = held('');
    releaseHeldLint(c);
    const [record, ...others] = records(c);
    assert.deepEqual(others, []);
    assert.equal(record.gateName, 'lint');
    assert.equal(record.contentDigest, digestFor('lint', c.digests));
    assert.equal(record.commandConfigHash, command);
    assert.equal(c.state.results.lint.held, undefined);
  });

  for (const [name, status] of DIRTY_CASES) {
    it(`records nothing for ${name}, and says so`, () => {
      const c = held(status);
      releaseHeldLint(c);
      assert.deepEqual(records(c), []);
      assert.match(c.lines.join('\n'), /lint pass not recorded/);
    });
  }

  it('leaves alone a lint held for other content, or never held', () => {
    const moved = held('');
    moved.digests = { tree: 'other', code: 'other' };
    releaseHeldLint(moved);
    assert.equal(moved.state.results.lint.held, true);
    const plain = resultCtx();
    recordResult(plain, 'lint', command);
    releaseHeldLint(plain);
    assert.deepEqual([...records(moved), ...records(plain)], []);
  });
});

describe('results over a commit the handoff makes', () => {
  const command = hashCommandConfig(LINT);
  const passed = (status) => {
    const c = resultCtx(status);
    for (const key of ['lint', 'typecheck', 'post-capture']) {
      recordResult(c, key, command);
    }
    recordPass(
      {
        storyId: c.storyId,
        gateName: 'lint',
        digest: digestFor('lint', c.digests),
        configHash: command,
      },
      { cwd: c.evidenceCwd, standalone: true },
    );
    return c;
  };
  const committed = (c, paths) => {
    c.world.rows = TREES.after;
    moveOverCommit(c, paths);
    return c;
  };
  const lintAt = (c) => records(c)[0].contentDigest === c.digests.tree;

  it('of baseline rows alone keeps every pass but the scoring of those rows', () => {
    const c = committed(passed(''), ['baselines/crap.json']);
    assert.ok(resultOf(c, 'lint', command));
    assert.ok(resultOf(c, 'typecheck', command));
    assert.equal(resultOf(c, 'post-capture', command), null);
    assert.equal(lintAt(c), true, 'a push hook replays it too');
  });

  it('of anything else keeps only what never read what changed', () => {
    const c = committed(passed(''), ['baselines/crap.json', 'src/a.js']);
    assert.equal(resultOf(c, 'lint', command), null);
    assert.equal(lintAt(c), false);
  });

  it('that left the tree dirty moves no evidence, and says so', () => {
    const c = committed(passed(' M a.js'), ['baselines/crap.json']);
    assert.equal(lintAt(c), false);
    assert.match(c.lines.join('\n'), /passes not recorded again: tree differs/);
  });

  it('whose content cannot be read keeps nothing', () => {
    const c = passed('');
    c.git = () => ({ status: 128, stdout: '' });
    moveOverCommit(c, ['baselines/crap.json']);
    assert.equal(c.digests, null);
    assert.equal(resultOf(c, 'typecheck', command), null);
  });
});
