import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runCloseValidation } from '../../../../.agents/scripts/lib/close-validation/runner.js';
import { runCloseValidationPhase } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/close-validation.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

/**
 * Standalone close-validation phase.
 *
 * The phase passes `standalone: true` (not `epicId: null`) into
 * `runCloseValidation`, so the storyId-anchored evidence keyspace is consulted
 * instead of the structurally-disabled Epic-keyed path. It runs the gates and
 * nothing else: the branch is what the handoff left.
 */

function noopProgress() {}

describe('runCloseValidationPhase — standalone parity (Story #4250)', () => {
  it('passes standalone:true into runCloseValidation (not epicId)', async () => {
    let observed = null;
    await runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: '/main/repo/.worktrees/story-4250',
      config: {},
      baseBranch: 'main',
      storyId: 4250,
      progress: noopProgress,
      runCloseValidation: (opts) => {
        observed = opts;
        return { ok: true, failed: [], skipped: [] };
      },
      buildDefaultGates: () => [
        { name: 'lint', cmd: 'npm', args: ['run', 'lint'] },
      ],
    });
    assert.equal(observed.standalone, true);
    assert.equal(observed.storyId, 4250);
    assert.ok(
      observed.epicId == null,
      'standalone phase must not feed an epicId into runCloseValidation',
    );
  });

  it('builds the gates on the skipped sync merge-base, and on the branch after a merge (Story #6019 AC-3)', async () => {
    const seen = [];
    for (const baseSync of [{ changedPaths: [], baselineRef: 'mb' }, null]) {
      await runCloseValidationPhase({
        cwd: '/main/repo',
        config: {},
        baseBranch: 'main',
        storyId: 6019,
        baseSync,
        progress: noopProgress,
        runCloseValidation: () => ({ ok: true, failed: [], skipped: [] }),
        buildDefaultGates: (args) => {
          seen.push(args.baselineRef);
          return [];
        },
      });
    }
    assert.deepEqual(seen, ['mb', undefined]);
  });

  it('carries the deferral reason and reports the deferred gate (Story #5955)', async () => {
    const capture = { name: 'coverage-capture', cmd: 'node', args: [] };
    const phase = (validation) =>
      runCloseValidationPhase({
        cwd: '/main/repo',
        worktreePath: '/main/repo/.worktrees/story-5955',
        config: {},
        baseBranch: 'main',
        storyId: 5955,
        progress: noopProgress,
        runCloseValidation: () => validation,
        buildDefaultGates: () => [capture],
      });
    const deferred = await phase({
      ok: true,
      failed: [],
      skipped: [],
      deferred: [{ gate: capture, status: null, reason: 'suite-of-record-ci' }],
    });
    assert.equal(deferred.coverageDeferred, 'suite-of-record-ci');
    assert.equal(deferred.gates['coverage-capture'], 'deferred');
    const plain = await phase({ ok: true, failed: [], skipped: [] });
    assert.equal(plain.coverageDeferred, null);
  });

  it('throws on a failed gate with the gate name and hint', async () => {
    await assert.rejects(
      () =>
        runCloseValidationPhase({
          cwd: '/main/repo',
          worktreePath: '/main/repo/.worktrees/story-4250',
          config: {},
          baseBranch: 'main',
          storyId: 4250,
          progress: noopProgress,
          runCloseValidation: () => ({
            ok: false,
            failed: [
              {
                gate: { name: 'lint', hint: 'fix lint' },
                status: 2,
                cwd: '/main/repo/.worktrees/story-4250',
              },
            ],
            skipped: [],
          }),
          buildDefaultGates: () => [],
        }),
      (err) =>
        err instanceof Error &&
        err.message.includes('lint') &&
        err.message.includes('fix lint'),
    );
  });
});

describe('runCloseValidationPhase — after a base merge', () => {
  const GATES = [
    { name: 'typecheck', cmd: 'node', args: [], skip: { reason: 'disabled' } },
    { name: 'lint', cmd: 'node', args: ['lint'] },
    { name: 'format', cmd: 'node', args: ['format'] },
    { name: 'test', cmd: 'node', args: ['test'] },
    { name: 'check-baselines-coverage', cmd: 'node', args: ['baselines'] },
  ];

  async function phase(decision, gates = GATES) {
    const calls = { ran: 0, asked: [], records: [], progress: [] };
    const run = runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: '/main/repo/.worktrees/story-6476',
      config: {},
      baseBranch: 'main',
      storyId: 6476,
      baseSync: { kind: 'merge-commit' },
      onRevalidation: (record) => calls.records.push(record),
      progress: (_tag, msg) => calls.progress.push(msg),
      buildDefaultGates: () => gates,
      decideRevalidation: async (args) => {
        calls.asked.push(args);
        return decision;
      },
      runCloseValidation: () => {
        calls.ran += 1;
        return { ok: true, failed: [], skipped: [] };
      },
    });
    return { out: await run, calls };
  }

  const deferral = {
    applied: 'deferred-to-ci',
    reason: 'conflict-free-merge',
    ciChecks: ['ci'],
    coverageReason: null,
  };

  it('starts nothing and reports every registered gate deferred, none passed', async () => {
    const { out, calls } = await phase(deferral);
    assert.equal(calls.ran, 0);
    assert.deepEqual(out.gates, {
      typecheck: 'skipped',
      lint: 'deferred',
      format: 'deferred',
      test: 'deferred',
      'check-baselines-coverage': 'deferred',
    });
    const record = {
      applied: 'deferred-to-ci',
      reason: 'conflict-free-merge',
      ciChecks: ['ci'],
      deferredGates: ['lint', 'format', 'test', 'check-baselines-coverage'],
    };
    assert.deepEqual(out.revalidation, record);
    assert.deepEqual(calls.records, [record]);
    assert.equal(out.coverageDeferred, 'base-sync-ci');
    assert.equal(out.pending, false);
    assert.ok(calls.progress.some((m) => /required checks \(ci\)/.test(m)));
    assert.equal(calls.asked[0].cwd, '/main/repo/.worktrees/story-6476');
  });

  it("keeps the handoff's coverage reason, and claims none with no suite gate", async () => {
    const kept = await phase({ ...deferral, coverageReason: 'over-budget' });
    assert.equal(kept.out.coverageDeferred, 'over-budget');
    const noSuite = await phase(deferral, GATES.slice(0, 3));
    assert.equal(noSuite.out.coverageDeferred, null);
  });

  it('runs every gate when nothing may be deferred, and says why', async () => {
    const { out, calls } = await phase({
      applied: 'full',
      reason: 'conflict-resolved',
      detail: 'baselines/crap.json',
      ciChecks: [],
    });
    assert.equal(calls.ran, 1);
    assert.equal(out.gates.lint, 'passed');
    assert.equal(out.coverageDeferred, null);
    assert.deepEqual(out.revalidation, {
      applied: 'full',
      reason: 'conflict-resolved',
      detail: 'baselines/crap.json',
      ciChecks: [],
      deferredGates: [],
    });
    assert.ok(
      calls.progress.some((m) =>
        m.includes('(conflict-resolved: baselines/crap.json)'),
      ),
    );
  });

  it('reports no revalidation when nothing was merged', async () => {
    const label = 'test (testChanged since abc)';
    const { out, calls } = await phase(null, [{ ...GATES[3], label }]);
    assert.ok(calls.progress.includes(label), 'a scoped gate is named');
    assert.equal(calls.ran, 1);
    assert.equal(out.revalidation, null);
    assert.deepEqual(calls.records, []);
  });
});

describe('runCloseValidationPhase — full-suite lock waits (Story #5377)', () => {
  const phaseWith = (runCloseValidation) =>
    runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: null,
      config: {},
      baseBranch: 'main',
      storyId: 5377,
      progress: noopProgress,
      runCloseValidation,
      buildDefaultGates: () => [{ name: 'coverage-capture' }],
    });

  it('a defer exit with no expired wait is still a gate failure', async () => {
    await assert.rejects(
      phaseWith(async () => ({
        ok: false,
        failed: [{ gate: { name: 'coverage-capture' }, status: 75 }],
        skipped: [],
      })),
      (err) =>
        err.closeGate === 'coverage-capture' && /exit 75/.test(err.message),
    );
  });

  it('sums every wait the chain reported, and reports null when none did', async () => {
    const waited = await phaseWith(async ({ lockEvents }) => {
      lockEvents.emit({ kind: 'lock-wait', waitedSeconds: 10, expired: false });
      lockEvents.emit({ kind: 'lock-wait', waitedSeconds: 5, expired: false });
      lockEvents.emit({
        kind: 'suite-timings',
        lockWaitMs: 5000,
        hostWaitMs: null,
        testRunMs: 900,
      });
      return { ok: true, failed: [], skipped: [] };
    });
    assert.deepEqual(waited.lockWait, { waitedSeconds: 15, expired: false });
    const spawn = { lockWaitMs: 5000, hostWaitMs: null, testRunMs: 900 };
    assert.deepEqual(waited.suiteTimings, {
      ...spawn,
      source: 'close',
      spawns: [spawn],
    });
    assert.equal(waited.pending, false);
    const quiet = await phaseWith(async () => ({
      ok: true,
      failed: [],
      skipped: [],
    }));
    assert.equal(quiet.lockWait, null);
    assert.equal(quiet.suiteTimings, null);
  });

  it('an expiry on the channel plus exit 75 settles pending, with the structured holder', async () => {
    const holder = { ownerId: 'pid-9-1', pid: 9, ageSeconds: 310 };
    const deferred = await phaseWith(async ({ lockEvents }) => {
      lockEvents.emit({
        kind: 'lock-wait',
        waitedSeconds: 300,
        expired: true,
        holder,
      });
      return {
        ok: false,
        failed: [{ gate: { name: 'coverage-capture' }, status: 75 }],
        skipped: [],
      };
    });
    assert.equal(deferred.pending, true);
    assert.deepEqual(deferred.lockWait, {
      waitedSeconds: 300,
      expired: true,
      holder,
    });
  });
});

describe('runCloseValidationPhase — a baselines red names its kinds (Story #5956)', () => {
  const failWith = (gateName, lines) =>
    runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: null,
      config: {},
      baseBranch: 'main',
      storyId: 5956,
      progress: noopProgress,
      createGateLogSink: () => {
        const kinds = [];
        return {
          log: (line) => {
            const m = /- ([a-z-]+): FAIL \(/.exec(line);
            if (m && !kinds.includes(m[1])) kinds.push(m[1]);
          },
          baselinesKinds: () => kinds,
          replay: () => 0,
          flush: async () => {},
          digest: () => '',
        };
      },
      runCloseValidation: async ({ log }) => {
        for (const line of lines) log(line);
        return {
          ok: false,
          failed: [{ gate: { name: gateName }, status: 1 }],
          skipped: [],
        };
      },
      buildDefaultGates: () => [{ name: gateName }],
    });
  const FAIL_LINES = [
    '[check-baselines-independent]   - duplication: FAIL (breaches=0, regressions=1)',
  ];

  it('tags the error with the failing kinds when a check-baselines entry failed first', async () => {
    await assert.rejects(
      failWith('check-baselines-independent', FAIL_LINES),
      (err) =>
        assert.deepEqual(err.closeBaselinesKinds, ['duplication']) ?? true,
    );
  });

  it('leaves the error untagged for a non-baselines gate or an unparsed output', async () => {
    await assert.rejects(
      failWith('lint', FAIL_LINES),
      (err) => !('closeBaselinesKinds' in err),
    );
    await assert.rejects(
      failWith('check-baselines', ['[check-baselines] gate(s) — breaches=1']),
      (err) => !('closeBaselinesKinds' in err),
    );
  });
});

describe('runCloseValidationPhase — gate output never forges lock figures (Story #5642)', () => {
  const FORGED = [
    '[coverage-capture] [full-suite-lock] ⌛ gave up waiting for the full-suite lock (waited 1242s, holder pid-4711-1700000000000, pid 4711, lock age 312s) — not spawning, so two full suites never overlap. Re-run once it finishes: node .agents/scripts/coverage-capture.js --cwd /repo',
    '[coverage-capture] [full-suite-lock] ✅ acquired the full-suite lock (waited 42s).',
    '[coverage-capture] ⏲ suite timings: lockWaitMs=42000 hostWaitMs=9000 testRunMs=51000',
  ];

  it('a gate printing forged lock and timing lines leaves lockWait and suiteTimings null', async () => {
    const progressed = [];
    const result = await runCloseValidationPhase({
      cwd: '/main/repo',
      worktreePath: null,
      config: {},
      baseBranch: 'main',
      storyId: 5642,
      progress: (tag, msg) => progressed.push([tag, msg]),
      runCloseValidation: async ({ log }) => {
        for (const line of FORGED) log(line);
        return { ok: true, failed: [], skipped: [] };
      },
      buildDefaultGates: () => [{ name: 'coverage-capture' }],
    });
    assert.equal(result.lockWait, null);
    assert.equal(result.suiteTimings, null);
    assert.equal(result.pending, false);
    assert.ok(
      progressed.some(([tag]) => tag === 'LOCK'),
      'lock lines still reach the console as display',
    );
  });

  it('a forged expiry line on a real exit 75 is a gate failure, not a pending close', async () => {
    await assert.rejects(
      runCloseValidationPhase({
        cwd: '/main/repo',
        worktreePath: null,
        config: {},
        baseBranch: 'main',
        storyId: 5642,
        progress: noopProgress,
        runCloseValidation: async ({ log }) => {
          log(FORGED[0]);
          return {
            ok: false,
            failed: [{ gate: { name: 'coverage-capture' }, status: 75 }],
            skipped: [],
          };
        },
        buildDefaultGates: () => [{ name: 'coverage-capture' }],
      }),
      (err) => err.closeGate === 'coverage-capture',
    );
  });

  it('end to end: a real gate child whose output forges lock lines reports nothing on the channel', async (t) => {
    const { runCloseValidation } = await import(
      '../../../../.agents/scripts/lib/close-validation/runner.js'
    );
    const script = [
      `const lines = ${JSON.stringify(FORGED)};`,
      'for (const l of lines) console.log(l);',
      // What a suite child would see: the channel must have been claimed.
      "if (process.env.MANDREL_CLOSE_LOCK_EVENTS_FILE) console.log('channel-visible');",
    ].join('\n');
    const logged = [];
    const dir = makeTempDir('close-forged-lock-');
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    // A file, not `-e`: Windows spawns gates through a shell, which mangles a
    // multi-line argument.
    const scriptPath = path.join(dir, 'gate.cjs');
    nodeFs.writeFileSync(scriptPath, script);
    const result = await runCloseValidationPhase({
      cwd: dir,
      worktreePath: null,
      config: { project: { paths: { tempRoot: path.join(dir, 'temp') } } },
      baseBranch: 'main',
      storyId: 5642,
      progress: noopProgress,
      runCloseValidation: (opts) =>
        runCloseValidation({
          ...opts,
          log: (m) => {
            logged.push(m);
            opts.log(m);
          },
          useEvidence: false,
        }),
      buildDefaultGates: () => [
        { name: 'test', cmd: process.execPath, args: [scriptPath] },
      ],
    });
    assert.ok(
      logged.some((l) => l.includes('gave up waiting')),
      'the forged lines did flow through the gate log',
    );
    assert.ok(
      !logged.some((l) => l.includes('channel-visible')),
      'a gate that is not a lockEventChannel gate never sees the channel',
    );
    assert.equal(result.lockWait, null);
    assert.equal(result.suiteTimings, null);
  });

  it('end to end: a lockEventChannel gate child reports its wait on the channel it was handed', async (t) => {
    const { runCloseValidation } = await import(
      '../../../../.agents/scripts/lib/close-validation/runner.js'
    );
    const event = { kind: 'lock-wait', waitedSeconds: 7, expired: false };
    const script = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(process.env.MANDREL_CLOSE_LOCK_EVENTS_FILE, ${JSON.stringify(`${JSON.stringify(event)}\n`)});`,
    ].join('\n');
    const dir = makeTempDir('close-channel-gate-');
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, 'gate.cjs');
    nodeFs.writeFileSync(scriptPath, script);
    const result = await runCloseValidationPhase({
      cwd: dir,
      worktreePath: null,
      config: { project: { paths: { tempRoot: path.join(dir, 'temp') } } },
      baseBranch: 'main',
      storyId: 5642,
      progress: noopProgress,
      runCloseValidation: (opts) =>
        runCloseValidation({
          ...opts,
          useEvidence: false,
        }),
      buildDefaultGates: () => [
        {
          name: 'coverage-capture',
          cmd: process.execPath,
          args: [scriptPath],
          lockEventChannel: true,
        },
      ],
    });
    assert.deepEqual(result.lockWait, { waitedSeconds: 7, expired: false });
  });
});

/**
 * The success path's stdout bound.
 *
 * A passing `npm test` alone used to put ~50KB of gate output on the invoking
 * agent's stdout, past the host's inline tool-result ceiling: the caller got a
 * truncated preview, read the persisted file anyway, and re-ran close for a
 * clean envelope. These tests pin the fix at the real wiring — no injected
 * sink, so a future change that routes gate output back to `Logger.info`
 * fails here.
 */
describe('runCloseValidationPhase — bounded gate output (Story #4736)', () => {
  const GATE_LINE = `[test] ${'x'.repeat(120)}`;
  const GATE_LINES = 2_000;
  const STDOUT_BOUND_BYTES = 2048;

  let tmpDir;
  let stdout;
  let realLog;

  before(() => {
    tmpDir = makeTempDir('close-gate-out-');
  });

  after(() => {
    if (realLog) console.log = realLog;
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Run the phase with a validation stub that streams `GATE_LINES` fat lines
   * through the phase's own `log` seam, capturing everything the default
   * Logger routes to stdout.
   */
  async function runCapturing({ ok }) {
    stdout = [];
    realLog = console.log;
    console.log = (m) => stdout.push(String(m));
    try {
      const args = {
        cwd: tmpDir,
        worktreePath: null,
        // An absolute, non-default tempRoot. The gate sink used
        // to join a hardcoded `temp` onto `cwd`; it now resolves the configured
        // root, so pinning a relocated one here proves the artifact follows the
        // config rather than the working directory.
        config: {
          project: { paths: { tempRoot: path.join(tmpDir, 'relocated-temp') } },
        },
        baseBranch: 'main',
        storyId: 4736,
        progress: () => {},
        runCloseValidation: ({ log }) => {
          for (let i = 0; i < GATE_LINES; i += 1) log(`${GATE_LINE} ${i}`);
          return ok
            ? { ok: true, failed: [], skipped: [] }
            : {
                ok: false,
                failed: [
                  {
                    gate: { name: 'test', hint: 'fix it' },
                    status: 1,
                    cwd: tmpDir,
                  },
                ],
                skipped: [],
              };
        },
        buildDefaultGates: () => [],
      };
      if (ok) await runCloseValidationPhase(args);
      else await assert.rejects(() => runCloseValidationPhase(args));
    } finally {
      console.log = realLog;
      realLog = null;
    }
    return stdout.join('\n');
  }

  it('keeps a successful close under ~2KB of stdout and persists the full output (AC-3)', async () => {
    const captured = await runCapturing({ ok: true });
    const bytes = Buffer.byteLength(captured, 'utf8');

    assert.ok(
      bytes <= STDOUT_BOUND_BYTES,
      `a successful close must emit ≤ ~${STDOUT_BOUND_BYTES}B to stdout (was ${bytes}B): ${captured.slice(0, 400)}`,
    );
    assert.ok(
      !captured.includes(GATE_LINE),
      'no raw gate line may reach stdout on the success path',
    );

    const artifact = path.join(
      tmpDir,
      'relocated-temp',
      'orchestration',
      'close-gates-4736.log',
    );
    const written = nodeFs.readFileSync(artifact, 'utf8');
    assert.equal(
      written.split('\n').filter(Boolean).length,
      GATE_LINES,
      'every gate line must survive in the artifact under the temp tree',
    );
  });

  it('replays gate evidence inline when a gate fails (AC-4)', async () => {
    const captured = await runCapturing({ ok: false });

    assert.ok(
      captured.includes(GATE_LINE),
      'a failed close must put the gate evidence back in front of the caller',
    );
    assert.ok(
      Buffer.byteLength(captured, 'utf8') > STDOUT_BOUND_BYTES,
      'the size bound is deliberately success-path-only — the diagnostic tail is not truncated to fit it',
    );
  });
});
