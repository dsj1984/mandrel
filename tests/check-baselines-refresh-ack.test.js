// The check-baselines diff-scope compare demotes mutation head-vs-base
// regressions to "acknowledged" (loud report, exit 0) for a single run when
// EITHER trigger fires:
//
//   1. A commit in the compared range (`<baseRef>..HEAD`) whose subject
//      contains the configured refresh tag AND whose diff touches the
//      mutation baseline file.
//   2. `MUTATION_REFRESH=1` in the environment (parity with the
//      bundle-size acknowledge seam).
//
// Invariants pinned here:
//   - The identical downward baseline change WITHOUT such a commit still
//     exits 4 (EXIT_REGRESSION).
//   - Floors never relax under acknowledgment: a rows-derived rollup below
//     the `min` floor still breaches (exit 1) under either trigger.
//   - The acknowledgment names itself on the gate report (`acknowledged:true`).

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runCheckBaselines } from '../.agents/scripts/check-baselines.js';
import {
  __resetForTests,
  __setSpawnRunner,
} from '../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../.agents/scripts/lib/baselines/kernel.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import { answerBaseLookup } from './fixtures/base-lookup-stub.js';

const BASELINE_REL = 'baselines/mutation.json';

function writeJson(p, value) {
  writeFileSync(p, JSON.stringify(value, null, 2));
}

function envelope({ rows } = {}) {
  return {
    $schema: 'mutation.schema.json',
    kernelVersion: currentKernelVersion('mutation'),
    rows: rows ?? [],
  };
}

function setupTmpRepo() {
  const root = makeTempDir('check-baselines-refresh-');
  mkdirSync(path.join(root, 'baselines'), { recursive: true });
  const agentrc = {
    project: {
      baseBranch: 'main',
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      docsContextFiles: [],
      commands: { test: 'echo', typecheck: 'echo' },
    },
    github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
    delivery: {
      quality: {
        gates: {
          mutation: {
            enabled: true,
            baselinePath: BASELINE_REL,
            tolerance: { kind: 'absolute', value: 0.5 },
            floors: { '*': { score: 70 } },
          },
        },
      },
    },
  };
  writeJson(path.join(root, '.agentrc.json'), agentrc);
  return root;
}

/**
 * @param {{ baseRows: object[], subjects?: string[] }} opts
 */
/**
 * `git show` is now also asked for the baseline blob at a REFRESH
 * COMMIT's own SHA, so the stub resolves per-SHA blobs from `commits[].rows`.
 * A tagged commit models a real refresh by recording the head values; a commit
 * with no `rows` models a blob that cannot be read at all.
 */
function installGitStub({ baseRows, commits = [] }) {
  const baseJson = JSON.stringify(envelope({ rows: baseRows }));
  const blobBySha = new Map();
  for (const c of commits) {
    if (c.rows)
      blobBySha.set(c.sha, JSON.stringify(envelope({ rows: c.rows })));
  }
  __setSpawnRunner({
    spawn: (_cmd, args) => {
      const lookup = answerBaseLookup(args);
      if (lookup) return lookup;
      const verb = args?.[0];
      if (verb === 'show') {
        const spec = args?.[1] ?? '';
        if (!spec.endsWith(`:${BASELINE_REL}`)) {
          return { status: 128, stdout: '', stderr: 'no base' };
        }
        const ref = spec.slice(0, spec.length - BASELINE_REL.length - 1);
        if (blobBySha.has(ref)) {
          return { status: 0, stdout: blobBySha.get(ref), stderr: '' };
        }
        if (ref === 'main') return { status: 0, stdout: baseJson, stderr: '' };
        return { status: 128, stdout: '', stderr: 'no blob at ref' };
      }
      if (verb === 'log') {
        const records = commits.map(
          (c) => `${c.sha}\n${c.subject}\n${c.body ?? ''}\u0000`,
        );
        return { status: 0, stdout: records.join(''), stderr: '' };
      }
      return { status: 128, stdout: '', stderr: 'unexpected' };
    },
  });
}

describe('check-baselines — mutation refresh acknowledgment (#4731)', () => {
  let root;

  beforeEach(() => {
    __resetForTests();
  });

  afterEach(() => {
    __resetForTests();
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('acknowledges a downward change when a tagged range commit touches the baseline (exit 0)', async () => {
    root = setupTmpRepo();
    // Head: floor-clean derived rollup (min 80 ≥ 70), row regressed vs base.
    writeJson(
      path.join(root, 'baselines', 'mutation.json'),
      envelope({
        rows: [{ path: 'src/a.js', score: 80, killed: 1, survived: 0 }],
      }),
    );
    installGitStub({
      baseRows: [{ path: 'src/a.js', score: 95, killed: 1, survived: 0 }],
      commits: [
        {
          sha: 'r1',
          subject: 'chore(baselines): baseline-refresh: regenerate full-scope',
          rows: [{ path: 'src/a.js', score: 80, killed: 1, survived: 0 }],
        },
      ],
    });
    const res = await runCheckBaselines({ argv: ['--no-friction'], cwd: root });
    assert.equal(res.exitCode, 0);
    const gate = res.report.gates.find((g) => g.kind === 'mutation');
    assert.equal(gate.acknowledged, true, 'gate names itself acknowledged');
    assert.equal(gate.regressionCount, 0, 'regressions demoted');
  });

  it('does NOT acknowledge the identical downward change without a tagged commit (exit 4)', async () => {
    root = setupTmpRepo();
    writeJson(
      path.join(root, 'baselines', 'mutation.json'),
      envelope({
        rows: [{ path: 'src/a.js', score: 80, killed: 1, survived: 0 }],
      }),
    );
    installGitStub({
      baseRows: [{ path: 'src/a.js', score: 95, killed: 1, survived: 0 }],
      commits: [
        {
          sha: 'c1',
          subject: 'fix(gate): unrelated change that does not carry the tag',
        },
      ],
    });
    const res = await runCheckBaselines({ argv: ['--no-friction'], cwd: root });
    assert.equal(res.exitCode, 4);
    const gate = res.report.gates.find((g) => g.kind === 'mutation');
    assert.equal(gate.acknowledged, false);
    assert.ok(gate.regressionCount >= 1, 'regression preserved');
  });

  it('acknowledges via MUTATION_REFRESH=1 even with no tagged commit (exit 0)', async () => {
    root = setupTmpRepo();
    writeJson(
      path.join(root, 'baselines', 'mutation.json'),
      envelope({
        rows: [{ path: 'src/a.js', score: 80, killed: 1, survived: 0 }],
      }),
    );
    installGitStub({
      baseRows: [{ path: 'src/a.js', score: 95, killed: 1, survived: 0 }],
      commits: [{ sha: 'c1', subject: 'fix(gate): no tag here' }],
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
      env: { MUTATION_REFRESH: '1' },
    });
    assert.equal(res.exitCode, 0);
    const gate = res.report.gates.find((g) => g.kind === 'mutation');
    assert.equal(gate.acknowledged, true);
    assert.equal(gate.regressionCount, 0);
  });

  it('floor breach still fails under the commit-tag acknowledgment (exit 1)', async () => {
    root = setupTmpRepo();
    // Head: derived rollup below the min-70 floor AND a regression vs base.
    writeJson(
      path.join(root, 'baselines', 'mutation.json'),
      envelope({
        rows: [{ path: 'src/a.js', score: 50, killed: 1, survived: 0 }],
      }),
    );
    installGitStub({
      baseRows: [{ path: 'src/a.js', score: 95, killed: 1, survived: 0 }],
      commits: [
        {
          sha: 'r1',
          subject: 'chore(baselines): baseline-refresh: regenerate full-scope',
          rows: [{ path: 'src/a.js', score: 50, killed: 1, survived: 0 }],
        },
      ],
    });
    const res = await runCheckBaselines({ argv: ['--no-friction'], cwd: root });
    // Regression is acknowledged, but the floor breach survives → EXIT_FLOOR.
    assert.equal(res.exitCode, 1);
    const gate = res.report.gates.find((g) => g.kind === 'mutation');
    assert.ok(gate.breachCount > 0, 'floor breach recorded');
  });

  it('floor breach still fails under the MUTATION_REFRESH env acknowledgment (exit 1)', async () => {
    root = setupTmpRepo();
    writeJson(
      path.join(root, 'baselines', 'mutation.json'),
      envelope({
        rows: [{ path: 'src/a.js', score: 50, killed: 1, survived: 0 }],
      }),
    );
    installGitStub({
      baseRows: [{ path: 'src/a.js', score: 95, killed: 1, survived: 0 }],
      commits: [{ sha: 'c1', subject: 'fix(gate): no tag' }],
    });
    const res = await runCheckBaselines({
      argv: ['--no-friction'],
      cwd: root,
      env: { MUTATION_REFRESH: '1' },
    });
    assert.equal(res.exitCode, 1);
    const gate = res.report.gates.find((g) => g.kind === 'mutation');
    assert.ok(gate.breachCount > 0, 'floor breach recorded');
  });
});
