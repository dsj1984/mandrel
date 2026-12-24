import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  baselineComparePreflight,
  carryCredit,
  carryPreflightCredits,
  recordCompareCredit,
  scorePostCapture,
} from '../../../.agents/scripts/lib/orchestration/handoff-gates.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  dirtyTreeReason,
  hashCommandConfig,
  loadEvidence,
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
  state: {},
  env: {},
  ...overrides,
});

describe('handoff gates', () => {
  it('splits the compare: artifact-free at preflight, readers post-capture', async () => {
    const [check, ...rest] = baselineComparePreflight(ctx());
    assert.deepEqual(rest, []);
    assert.equal(check.key, 'check-baselines-independent');
    assert.match(check.label, /kinds: mutation/);
    const { gates } = await scorePostCapture(ctx(), async () => ({
      status: 0,
    }));
    assert.deepEqual(
      gates.map((g) => g.name),
      ['quality-preview-crap', 'check-baselines-coverage'],
    );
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
    const { failures } = await scorePostCapture(ctx(), async (name) => {
      ran.push(name);
      return { status: 1, output: '', evidencePath: `/${name}.log` };
    });
    assert.equal(ran.length, 2);
    assert.deepEqual(
      failures.map((f) => f.gate),
      ['quality-preview-crap', 'check-baselines-coverage'],
    );
  });

  it('runs no artifact reader after a deferral', async () => {
    const deferred = ctx({ state: { coverageDeferredHead: 'h' } });
    const { gates, failures } = await scorePostCapture(deferred, async () => {
      throw new Error('must not run');
    });
    assert.deepEqual(gates, []);
    assert.deepEqual(failures, []);
  });
});

const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

function stubGit(status) {
  return (_cwd, cmd) => {
    if (cmd === 'status') {
      if (status instanceof Error) throw status;
      return typeof status === 'number'
        ? { status, stdout: '' }
        : { status: 0, stdout: status };
    }
    return { status: 0, stdout: TREE };
  };
}

function creditCtx(status) {
  const dir = makeTempDir('handoff-credit-');
  const lines = [];
  return {
    storyId: 6078,
    head: HEAD,
    cwd: dir,
    evidenceCwd: dir,
    git: stubGit(status),
    env: {},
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

describe('carryCredit on a dirty tree', () => {
  const credit = {
    head: 'old',
    configHash: hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] }),
  };
  for (const [name, status] of DIRTY_CASES) {
    it(`records nothing for ${name} and returns the credit unchanged`, () => {
      const c = creditCtx(status);
      assert.equal(carryCredit(c, 'lint', credit), credit);
      assert.deepEqual(records(c), []);
      assert.match(c.lines.join('\n'), /lint credit not carried/);
    });
  }

  it('records on a clean tree, as before', () => {
    const c = creditCtx('');
    assert.equal(carryCredit(c, 'lint', credit).head, HEAD);
    assert.equal(records(c).length, 1);
  });
});

describe('the compare credit', () => {
  const NAME = 'check-baselines-independent';
  const closeGate = {
    name: NAME,
    cmd: 'node',
    args: ['check-baselines.js', '--gate', 'mutation,duplication'],
  };
  const deposited = () => {
    const c = { ...creditCtx(''), state: { preflightCredits: {} } };
    recordCompareCredit(c, [{ key: 'first-check-1' }, { closeGate }]);
    return c;
  };

  it("is recorded under close's unsplit argv", () => {
    const c = deposited();
    const [record] = records(c);
    assert.equal(record.gateName, NAME);
    const { cmd, args } = closeGate;
    assert.equal(
      record.commandConfigHash,
      hashCommandConfig({ cmd, args, cwd: c.cwd }),
    );
  });

  it('is carried past rows it did not read, never past rows it did', () => {
    const NEXT = 'c'.repeat(40);
    for (const [kinds, sha] of [
      [['crap', 'coverage'], NEXT],
      [['mutation'], HEAD],
      [['duplication'], HEAD],
    ]) {
      const c = deposited();
      c.head = NEXT;
      carryPreflightCredits(c, HEAD, kinds);
      assert.equal(records(c)[0].commitSha, sha, kinds.join());
    }
  });
});

describe('the format credit over a commit the handoff makes', () => {
  const NEXT = 'c'.repeat(40);
  const FILES = ['a.js', 'baselines/cyclomatic.json'];
  const FORMAT = ['biome', 'format'];
  /** Close's scope: the changed files, or a skip when none can be formatted. */
  const scopeTo =
    (files) =>
    ({ gate }) =>
      gate.name === 'format'
        ? { cmd: 'npx', args: [...FORMAT, ...files], skip: files.length === 0 }
        : { cmd: gate.cmd, args: gate.args, skip: true };
  const hashOf = (files) => ({ cmd: 'npx', args: [...FORMAT, ...files] });

  const carried = (state, files = FILES) => {
    const c = {
      ...ctx({ state, scopeGate: scopeTo(files) }),
      ...creditCtx(''),
      head: NEXT,
    };
    carryPreflightCredits(c, HEAD, []);
    return { c, record: records(c).find((r) => r.gateName === 'format') };
  };

  it('is recorded under the argv close builds at the new head', () => {
    const format = { head: HEAD, configHash: 'sha256:old' };
    const { c, record } = carried({ preflightCredits: { format } });
    assert.equal(record.commitSha, NEXT);
    assert.equal(
      record.commandConfigHash,
      hashCommandConfig({ ...hashOf(FILES), cwd: c.cwd }),
    );
    assert.equal(c.state.preflightCredits.format.head, NEXT);
  });

  it('covers a clean preflight that had no file to format', () => {
    const state = { preflightCredits: {}, preflightHead: HEAD };
    assert.equal(carried(state).record.commitSha, NEXT);
  });

  it('is not made up for a preflight that never passed here, nor with nothing to format', () => {
    assert.equal(carried({ preflightCredits: {} }).record, undefined);
    const stale = { head: 'older', configHash: 'sha256:x' };
    const state = { preflightCredits: { format: stale }, preflightHead: HEAD };
    assert.equal(carried(state).record, undefined);
    const clean = { preflightCredits: {}, preflightHead: HEAD };
    assert.equal(carried(clean, []).record, undefined);
  });

  it('is named when it cannot be worked out, and never thrown', () => {
    const c = {
      ...ctx({ state: { preflightCredits: {}, preflightHead: HEAD } }),
      ...creditCtx(''),
      scopeGate: () => {
        throw new Error('bad ref');
      },
      head: NEXT,
    };
    carryPreflightCredits(c, HEAD, []);
    assert.match(c.lines.join(), /format credit not carried: bad ref/);
  });
});
