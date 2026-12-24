import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { watchPrToTerminal } from '../../../../.agents/scripts/lib/orchestration/pr-watch.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import {
  REQUIRED_CONTEXT_ATTACH_WINDOW_MS,
  reconcileGreenVerdict,
  resolveWatchKnobs,
  runPrWatch,
  STILL_RUNNING_EXIT_CODE,
  WATCH_DEFAULTS,
} from '../../../../.agents/scripts/pr-watch-with-update.js';

function quietLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function collectPrint() {
  const lines = [];
  return { print: (line) => lines.push(line), lines };
}

const greenChecks = {
  status: 0,
  stdout: JSON.stringify([
    { name: 'Validate and Test', state: 'SUCCESS', bucket: 'pass' },
    { name: 'baselines', state: 'SUCCESS', bucket: 'pass' },
  ]),
  stderr: '',
};

describe('runPrWatch — argument validation', () => {
  it('throws on a non-positive --pr', async () => {
    await assert.rejects(
      () => runPrWatch({ prNumber: 0, logger: quietLogger() }),
      /positive integer/,
    );
    await assert.rejects(
      () => runPrWatch({ prNumber: Number.NaN, logger: quietLogger() }),
      /positive integer/,
    );
  });
});

describe('runPrWatch — green path', () => {
  it('exits 0 and prints the outcomes map when every required check is green', async () => {
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => greenChecks,
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
        stderr: '',
      }),
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 0);
    assert.equal(lines.length, 1);
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, true);
    assert.equal(out.terminal, true);
    assert.deepEqual(out.checkOutcomes, {
      'Validate and Test': 'success',
      baselines: 'success',
    });
  });
});

describe('runPrWatch — red path', () => {
  it('exits 1 and names the failing check in the printed map', async () => {
    const { print, lines } = collectPrint();
    const errorLines = [];
    const code = await runPrWatch({
      prNumber: 7,
      config: null,
      pollIntervalMs: 0,
      maxResumes: 0,
      sleepFn: async () => {},
      // No storyId → no digest is written (scoped by filename), so this
      // test never touches the filesystem. The red path also
      // disarms native auto-merge — stub that `gh` call so the unit test
      // never reaches a real PR.
      disarmAutoMergeFn: () => ({
        disarmed: true,
        alreadyUnarmed: false,
        detail: 'ok',
      }),
      ghPrChecksFn: () => ({
        status: 0,
        stdout: JSON.stringify([
          { name: 'Validate and Test', state: 'SUCCESS', bucket: 'pass' },
          { name: 'baselines', state: 'FAILURE', bucket: 'fail' },
        ]),
        stderr: '',
      }),
      logger: {
        ...quietLogger(),
        error: (m) => {
          errorLines.push(m);
        },
      },
      print,
    });

    assert.equal(code, 1);
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, false);
    assert.equal(out.terminal, true);
    assert.equal(out.stillRunning, false);
    assert.equal(out.checkOutcomes.baselines, 'failure');
    assert.ok(
      errorLines.some((l) => /baselines=failure/.test(l)),
      'failing check named in error output',
    );
    assert.ok(
      errorLines.some((l) => /apply the smallest fix/.test(l)),
      'red-green remediation handoff surfaced on red',
    );
  });
});

// A concurrency-cancelled duplicate run's red aggregate check
// is read from the live sibling run, so it never disarms auto-merge.
describe('runPrWatch — concurrency-cancelled run discount', () => {
  const cancelledRedChecks = {
    status: 0,
    stdout: JSON.stringify([
      {
        name: 'ci-required',
        state: 'FAILURE',
        bucket: 'fail',
        link: 'https://github.com/o/r/actions/runs/100/job/1',
      },
    ]),
    stderr: '',
  };

  /** `gh api` fake: run 100 per `run100`, live sibling 101 walks `live`. */
  function ghApi({ run100, live = [] }) {
    let i = 0;
    return async (endpoint) => {
      if (endpoint === 'repos/o/r/actions/runs/100') {
        if (run100 instanceof Error) throw run100;
        return run100;
      }
      const runs = [{ id: 100, status: 'completed', conclusion: 'cancelled' }];
      if (live.length > 0) {
        const [status, conclusion] = live[Math.min(i++, live.length - 1)];
        runs.push({ id: 101, status, conclusion });
      }
      return { workflow_runs: runs };
    };
  }

  const cancelledRun = {
    conclusion: 'cancelled',
    head_sha: 'sha',
    workflow_id: 7,
  };

  async function run({ ghApiFn, ghPrViewFn }) {
    const { print, lines } = collectPrint();
    const disarms = [];
    const code = await runPrWatch({
      prNumber: 5534,
      repo: 'o/r',
      config: null,
      pollIntervalMs: 0,
      maxPolls: 3,
      maxResumes: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => cancelledRedChecks,
      ghApiFn,
      ...(ghPrViewFn ? { ghPrViewFn } : {}),
      disarmAutoMergeFn: (args) => {
        disarms.push(args);
        return { disarmed: true, alreadyUnarmed: false, detail: 'ok' };
      },
      logger: quietLogger(),
      print,
    });
    return { code, out: JSON.parse(lines[0]), disarms };
  }

  it('keeps polling, exits 2 at the poll cap, and never disarms auto-merge (AC-1)', async () => {
    const { code, out, disarms } = await run({
      ghApiFn: ghApi({ run100: cancelledRun, live: [['in_progress', null]] }),
    });
    assert.equal(code, STILL_RUNNING_EXIT_CODE);
    assert.equal(out.stillRunning, true);
    assert.equal(out.polls, 3);
    assert.equal(out.checkOutcomes['ci-required'], 'still-running');
    assert.equal(disarms.length, 0, 'auto-merge is never disarmed');
  });

  it('reports the check green once the live sibling succeeds (AC-2)', async () => {
    const { code, out, disarms } = await run({
      ghApiFn: ghApi({
        run100: cancelledRun,
        live: [
          ['queued', null],
          ['completed', 'success'],
        ],
      }),
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
        stderr: '',
      }),
    });
    assert.equal(code, 0);
    assert.equal(out.green, true);
    assert.equal(out.checkOutcomes['ci-required'], 'success');
    assert.equal(disarms.length, 0);
  });

  it('takes the existing red path once the live sibling fails (AC-2)', async () => {
    const { code, out, disarms } = await run({
      ghApiFn: ghApi({
        run100: cancelledRun,
        live: [
          ['queued', null],
          ['completed', 'failure'],
        ],
      }),
    });
    assert.equal(code, 1);
    assert.equal(out.checkOutcomes['ci-required'], 'failure');
    assert.equal(disarms.length, 1, 'the red path disarms auto-merge');
  });

  for (const [label, ghApiFn] of [
    [
      'a run that was not cancelled',
      ghApi({
        run100: { conclusion: 'failure', head_sha: 'sha', workflow_id: 7 },
      }),
    ],
    ['a cancelled run with no sibling', ghApi({ run100: cancelledRun })],
    ['a failed gh api read', ghApi({ run100: new Error('HTTP 502') })],
  ]) {
    it(`reports the check red exactly as before for ${label} (AC-3)`, async () => {
      const { code, out, disarms } = await run({ ghApiFn });
      assert.equal(code, 1);
      assert.equal(out.terminal, true);
      assert.equal(out.polls, 0, 'red on the first probe, as before');
      assert.equal(out.checkOutcomes['ci-required'], 'failure');
      assert.equal(disarms.length, 1);
    });
  }
});

describe('runPrWatch — BEHIND recovery path', () => {
  it('issues one update-branch when all green but BEHIND, then exits 0', async () => {
    const { print, lines } = collectPrint();
    const calls = [];
    const viewResponses = [
      { status: 0, stdout: JSON.stringify({ mergeStateStatus: 'BEHIND' }) },
      { status: 0, stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }) },
    ];
    let viewIdx = 0;

    const code = await runPrWatch({
      prNumber: 99,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => {
        calls.push('checks');
        return greenChecks;
      },
      ghPrViewFn: () => {
        calls.push('view');
        const r = viewResponses[Math.min(viewIdx, viewResponses.length - 1)];
        viewIdx += 1;
        return { ...r, stderr: '' };
      },
      ghPrUpdateBranchFn: () => {
        calls.push('update-branch');
        return { status: 0, stdout: '', stderr: '' };
      },
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 0);
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, true);
    assert.equal(out.updatesApplied, 1);
    // Canonical order: checks → view(BEHIND) → update-branch → ...
    const ubIdx = calls.indexOf('update-branch');
    assert.ok(ubIdx > 0, 'update-branch must be issued');
    assert.equal(calls[ubIdx - 1], 'view');
    assert.equal(
      calls.filter((c) => c === 'update-branch').length,
      1,
      'exactly one update-branch on a single BEHIND→CLEAN transition',
    );
  });
});

describe('runPrWatch — unresolvable gh failure', () => {
  it('exits 1 and still prints a map carrying the error', async () => {
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 13,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => ({
        status: 1,
        stdout: '',
        stderr: 'gh: not authenticated',
      }),
      // An empty required set is classified against a STRUCTURAL
      // probe of the pull request itself. `gh` is unauthenticated here, so the
      // PR does not read back either — a genuine fault, still exit 1.
      ghPrViewFn: () => ({
        status: 1,
        stdout: '',
        stderr: 'gh: not authenticated',
      }),
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 1);
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, false);
    assert.ok(out.error, 'error field must be present');
    assert.equal(out.notYetStarted, false);
    assert.deepEqual(out.checkOutcomes, {});
  });

  it('does not spend the attach window when the pull request cannot be read', async () => {
    const { print, lines } = collectPrint();
    let checksCalls = 0;
    const code = await runPrWatch({
      prNumber: 13,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => {
        checksCalls += 1;
        return { status: 1, stdout: '', stderr: 'gh: not authenticated' };
      },
      ghPrViewFn: () => ({ status: 1, stdout: '', stderr: 'boom' }),
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 1);
    assert.equal(checksCalls, 1, 'a gh fault is not retried for 20 minutes');
    assert.equal(JSON.parse(lines[0]).attachRetries, undefined);
  });
});

// The CLI path (real `main()` → `runPrWatch`)
// injects NO gh ports, so `watchPrToTerminal` must default
// `ghPrChecksFn` / `ghPrViewFn` / `ghPrUpdateBranchFn` / `sleepFn` to the
// real invokers. We exercise the un-stubbed wiring
// end to end by putting a fake `gh` on PATH (so the real spawns resolve
// to it) and driving `runPrWatch` with NO function injection.
describe('runPrWatch — CLI path wiring (no injected gh ports, Story #4144)', () => {
  let tmpDir;
  let originalPath;

  function pathDelimiter() {
    return process.platform === 'win32' ? ';' : ':';
  }

  function installFakeGh(script) {
    const ghPath = join(tmpDir, 'gh');
    writeFileSync(ghPath, script, { mode: 0o755 });
    chmodSync(ghPath, 0o755);
    process.env.PATH = `${tmpDir}${pathDelimiter()}${originalPath}`;
  }

  before(() => {
    tmpDir = makeTempDir('pr-watch-4144-');
    originalPath = process.env.PATH;
  });

  after(() => {
    process.env.PATH = originalPath;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not throw "ghPrChecksFn is not a function" and resolves via the real spawn', async (t) => {
    if (process.platform === 'win32') {
      // The fake-gh shim is a POSIX shell script. The wiring contract
      // (defaulted ports, no TypeError) is platform-independent and the
      // default-port resolution is exercised on Linux/macOS CI.
      t.skip('POSIX shell shim only');
      return;
    }

    // Fake `gh`: every required check green, merge state CLEAN (no BEHIND
    // recovery). `gh pr checks` is invoked with `--json`; `gh pr view`
    // with `mergeStateStatus`.
    installFakeGh(
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *"pr checks"*)',
        '    echo \'[{"name":"Validate and Test","state":"SUCCESS","bucket":"pass"}]\'',
        '    ;;',
        '  *"pr view"*)',
        '    echo \'{"mergeStateStatus":"CLEAN"}\'',
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );

    const { print, lines } = collectPrint();
    let code;
    await assert.doesNotReject(async () => {
      code = await runPrWatch({
        prNumber: 4144,
        maxPolls: 2,
        pollIntervalMs: 0,
        sleepFn: async () => {},
        logger: quietLogger(),
        print,
      });
    }, 'CLI path must not throw "ghPrChecksFn is not a function"');

    assert.equal(code, 0, 'all-green CLI watch exits 0');
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, true);
    assert.equal(out.terminal, true);
    assert.deepEqual(out.checkOutcomes, {
      'Validate and Test': 'success',
    });
  });

  function fakeGhWithView(viewOutput) {
    installFakeGh(
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *"pr checks"*)',
        '    echo \'[{"name":"ci","state":"SUCCESS","bucket":"pass"}]\'',
        '    ;;',
        '  *"pr view"*)',
        `    echo '${viewOutput}'`,
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );
  }

  it('reads the PR state through the real gh pr view spawn', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    // Answers only the fields asked for, as `gh --json` does.
    const fakeGhWithState = (state, mergeState) =>
      installFakeGh(
        [
          '#!/usr/bin/env bash',
          'case "$*" in',
          '  *"pr checks"*)',
          '    echo \'[{"name":"ci","state":"SUCCESS","bucket":"pass"}]\'',
          '    ;;',
          '  *"pr view"*"state,mergeStateStatus"*)',
          `    echo '{"state":"${state}","mergeStateStatus":"${mergeState}"}'`,
          '    ;;',
          '  *"pr view"*)',
          `    echo '{"mergeStateStatus":"${mergeState}"}'`,
          '    ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
    for (const [state, mergeState, expected] of [
      ['MERGED', 'UNKNOWN', 0],
      ['OPEN', 'UNKNOWN', STILL_RUNNING_EXIT_CODE],
      ['OPEN', 'BLOCKED', STILL_RUNNING_EXIT_CODE],
    ]) {
      fakeGhWithState(state, mergeState);
      const { print, lines } = collectPrint();
      const code = await runPrWatch({
        prNumber: 4144,
        maxPolls: 2,
        pollIntervalMs: 0,
        sleepFn: async () => {},
        logger: quietLogger(),
        print,
      });
      assert.equal(code, expected, `${state}/${mergeState}: ${lines[0]}`);
      assert.equal(
        JSON.parse(lines[0]).reconciliation.merged,
        state === 'MERGED',
      );
    }
  });

  async function watchDefaultPorts() {
    return watchPrToTerminal({
      prUrl: '7',
      cwd: tmpDir,
      maxPolls: 2,
      maxUpdates: 1,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      logger: quietLogger(),
    });
  }

  it('updates a BEHIND branch through the real update-branch spawn', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    fakeGhWithView('{"mergeStateStatus":"BEHIND"}');
    const result = await watchDefaultPorts();
    assert.equal(result.updatesApplied, 1);
    assert.equal(result.green, true);
  });

  it('reads a malformed, empty or field-less pr view payload as not BEHIND', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    for (const view of ['not-json', '', '{}']) {
      fakeGhWithView(view);
      const result = await watchDefaultPorts();
      assert.equal(result.updatesApplied, 0, `view=${view}`);
      assert.equal(result.green, true);
    }
  });

  it('discounts a cancelled-run red through the real gh api spawn (Story #5534)', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    installFakeGh(
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *"pr checks"*)',
        '    echo \'[{"name":"ci-required","state":"FAILURE","bucket":"fail","link":"https://github.com/o/r/actions/runs/100/job/1"}]\'',
        '    ;;',
        '  *"actions/runs/100"*)',
        '    echo \'{"conclusion":"cancelled","head_sha":"sha","workflow_id":7}\'',
        '    ;;',
        '  *"workflows/7/runs"*)',
        '    echo \'{"workflow_runs":[{"id":100,"status":"completed","conclusion":"cancelled"},{"id":101,"status":"completed","conclusion":"success"}]}\'',
        '    ;;',
        '  *"pr view"*)',
        '    echo \'{"mergeStateStatus":"CLEAN"}\'',
        '    ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 5534,
      repo: 'o/r',
      maxPolls: 2,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      logger: quietLogger(),
      print,
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(lines[0]).checkOutcomes, {
      'ci-required': 'success',
    });
  });
});

/**
 * The attach window has to survive the arrival latency of the
 * SLOWEST required context, and exhausting it is a slow condition, not a red
 * check.
 *
 * This
 * repository's required context is an aggregator job gated on every other
 * tier, so it is by construction the last check to appear — a measured case
 * attached 16m52s after the PR opened.
 */
describe('runPrWatch — required-context attach window (Stories #4873, #4890)', () => {
  // `gh` overloads exit 1 for "no required check is attached right now" and for
  // a genuine fault, and its stderr is human-readable prose, not a contract —
  // the classification must never be a match against this string.
  const emptyProbe = {
    status: 1,
    stdout: '',
    stderr: 'no required checks reported on the story-4890 branch',
  };
  const cleanView = () => ({
    status: 0,
    stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
    stderr: '',
  });

  it('converges on a required context that attaches ~17 minutes after the PR opens (AC-1)', async () => {
    const { print, lines } = collectPrint();
    // The measured aggregator attached at 16m52s. 102 empty probes at the 10s
    // default cadence advances the simulated clock to 17m00s — past the
    // measured case.
    const emptyProbes = 102;
    let calls = 0;
    let now = 0;
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {
        now += 10_000;
      },
      nowMsFn: () => now,
      ghPrChecksFn: () => {
        calls += 1;
        return calls <= emptyProbes ? emptyProbe : greenChecks;
      },
      ghPrViewFn: cleanView,
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 0, 'a late-attaching required set is not a failure');
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, true);
    assert.equal(out.attachRetries, emptyProbes);
    assert.equal(
      out.requiredChecksEmpty,
      undefined,
      'the converged watch reports the real required set, not the empty-set verdict',
    );
    assert.deepEqual(out.requiredChecks, ['Validate and Test', 'baselines']);
    assert.ok(
      now >= 17 * 60_000,
      `the context must attach past the measured 16m52s; clock reached ${now}ms`,
    );
  });

  it('reports the slow-but-not-red verdict and exits 2 once the window is spent (AC-2)', async () => {
    const { print, lines } = collectPrint();
    const warnings = [];
    let now = 0;
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {
        now += 30_000;
      },
      nowMsFn: () => now,
      ghPrChecksFn: () => emptyProbe,
      ghPrViewFn: cleanView,
      logger: { ...quietLogger(), warn: (m) => warnings.push(m) },
      print,
    });

    assert.equal(
      code,
      STILL_RUNNING_EXIT_CODE,
      'a still-empty required set is slow, never red',
    );
    const out = JSON.parse(lines[0]);
    assert.equal(out.requiredChecksEmpty, true);
    assert.equal(out.notYetStarted, true);
    assert.equal(out.green, false, 'and never a green verdict either');
    assert.ok(
      now >= REQUIRED_CONTEXT_ATTACH_WINDOW_MS,
      'the window is bounded — it does not poll forever',
    );
    assert.ok(warnings.some((m) => /has not started/.test(m)));
  });

  it('honours a caller-supplied window, so the wait is tunable per run', async () => {
    const { print, lines } = collectPrint();
    let calls = 0;
    let now = 0;
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      attachWindowMs: 0,
      sleepFn: async () => {
        now += 10_000;
      },
      nowMsFn: () => now,
      ghPrChecksFn: () => {
        calls += 1;
        return emptyProbe;
      },
      ghPrViewFn: cleanView,
      logger: quietLogger(),
      print,
    });

    assert.equal(code, STILL_RUNNING_EXIT_CODE);
    assert.equal(calls, 1, 'a zero window re-resolves nothing');
    assert.equal(JSON.parse(lines[0]).notYetStarted, true);
  });

  it('pins the window wide enough for a late aggregator (AC-1)', () => {
    assert.ok(
      REQUIRED_CONTEXT_ATTACH_WINDOW_MS >= 17 * 60_000,
      `the measured attach was 16m52s; window is ${REQUIRED_CONTEXT_ATTACH_WINDOW_MS}ms`,
    );
    assert.equal(
      WATCH_DEFAULTS.attachWindowMs,
      REQUIRED_CONTEXT_ATTACH_WINDOW_MS,
    );
  });
});

describe('resolveWatchKnobs — attachWindowMs ladder (Story #4890 AC-4, #5382)', () => {
  it('falls back to the framework default when no flag supplies one', () => {
    assert.equal(
      resolveWatchKnobs({}).attachWindowMs,
      WATCH_DEFAULTS.attachWindowMs,
    );
  });

  it('ignores a leftover delivery.ci.watch block — the config rung was removed', () => {
    const resolved = resolveWatchKnobs({
      config: { delivery: { ci: { watch: { attachWindowMs: 300_000 } } } },
    });
    assert.equal(resolved.attachWindowMs, WATCH_DEFAULTS.attachWindowMs);
  });

  it('lets a CLI flag override the default', () => {
    assert.equal(
      resolveWatchKnobs({ flags: { attachWindowMs: '45000' } }).attachWindowMs,
      45_000,
    );
  });
});

/**
 * `gh` has no `<owner/repo>#<number>` argument form; it
 * parses that string as a BRANCH NAME. The repository
 * must reach `gh` as a real flag.
 */
describe('runPrWatch — --repo is passed to gh as a real flag (Story #4890)', () => {
  it('never composes an <owner/repo>#<number> ref, and threads --repo to the checks port', async () => {
    const { print } = collectPrint();
    const seen = [];
    await runPrWatch({
      prNumber: 4890,
      repo: 'dsj1984/mandrel',
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: (args) => {
        seen.push(args);
        return greenChecks;
      },
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
        stderr: '',
      }),
      logger: quietLogger(),
      print,
    });

    assert.ok(seen.length > 0, 'the checks port was invoked');
    for (const args of seen) {
      assert.equal(args.repo, 'dsj1984/mandrel', 'repo travels as its own key');
      assert.equal(args.prUrl, '4890', 'the ref stays a bare PR number');
      assert.ok(
        !String(args.prUrl).includes('#'),
        `no gh argument may carry the composed form: ${args.prUrl}`,
      );
    }
  });

  it('omits --repo entirely when no repository is given, so gh infers it', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    // The flag-building helper is module-private; assert it through the argv
    // the ports actually spawn. A blank repo must add no argument at all —
    // an empty `--repo ''` would make gh resolve nothing.
    const tmpDir = makeTempDir('pr-watch-4890-norepo-');
    const argvLog = join(tmpDir, 'argv.log');
    const originalPath = process.env.PATH;
    try {
      const ghPath = join(tmpDir, 'gh');
      writeFileSync(
        ghPath,
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}`,
          'case "$*" in',
          '  *"pr checks"*)',
          '    echo \'[{"name":"baselines","state":"SUCCESS","bucket":"pass"}]\'',
          '    ;;',
          '  *"pr view"*)',
          '    echo \'{"mergeStateStatus":"CLEAN"}\'',
          '    ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      chmodSync(ghPath, 0o755);
      process.env.PATH = `${tmpDir}${process.platform === 'win32' ? ';' : ':'}${originalPath}`;

      const { print, lines } = collectPrint();
      const code = await runPrWatch({
        prNumber: 4890,
        maxPolls: 2,
        pollIntervalMs: 0,
        sleepFn: async () => {},
        logger: quietLogger(),
        print,
      });

      assert.equal(code, 0, 'an inferred-repo invocation still resolves');
      assert.equal(JSON.parse(lines[0]).green, true);
      const argv = readFileSync(argvLog, 'utf8');
      assert.ok(
        !argv.includes('--repo'),
        `a nullish repo must contribute no flag, got:\n${argv}`,
      );
    } finally {
      process.env.PATH = originalPath;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves the pull request through the real spawn, with --repo in the argv', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX shell shim only');
      return;
    }
    const tmpDir = makeTempDir('pr-watch-4890-repo-');
    const argvLog = join(tmpDir, 'argv.log');
    const originalPath = process.env.PATH;
    try {
      const ghPath = join(tmpDir, 'gh');
      writeFileSync(
        ghPath,
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}`,
          'case "$*" in',
          '  *"pr checks"*)',
          '    echo \'[{"name":"baselines","state":"SUCCESS","bucket":"pass"}]\'',
          '    ;;',
          '  *"pr view"*)',
          '    echo \'{"mergeStateStatus":"CLEAN"}\'',
          '    ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      chmodSync(ghPath, 0o755);
      process.env.PATH = `${tmpDir}${process.platform === 'win32' ? ';' : ':'}${originalPath}`;

      const { print, lines } = collectPrint();
      const code = await runPrWatch({
        prNumber: 4890,
        repo: 'dsj1984/mandrel',
        maxPolls: 2,
        pollIntervalMs: 0,
        sleepFn: async () => {},
        logger: quietLogger(),
        print,
      });

      assert.equal(
        code,
        0,
        'a --repo invocation resolves the PR and goes green',
      );
      assert.equal(JSON.parse(lines[0]).green, true);
      const argv = readFileSync(argvLog, 'utf8');
      assert.match(
        argv,
        /pr checks 4890 .*--repo dsj1984\/mandrel/,
        `gh pr checks must carry --repo, got:\n${argv}`,
      );
      assert.ok(
        !argv.includes('dsj1984/mandrel#'),
        `no gh invocation may build the branch-name-shaped ref:\n${argv}`,
      );
    } finally {
      process.env.PATH = originalPath;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('runPrWatch — green-verdict reconciliation (Story #4873 AC-4)', () => {
  it('withholds green and reports unresolved when GitHub still reports the PR BLOCKED', async () => {
    const { print, lines } = collectPrint();
    const warnings = [];
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => greenChecks,
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify({ mergeStateStatus: 'BLOCKED' }),
        stderr: '',
      }),
      logger: { ...quietLogger(), warn: (m) => warnings.push(m) },
      print,
    });

    assert.equal(
      code,
      STILL_RUNNING_EXIT_CODE,
      'unresolved is keep-watching, never a green and never a red',
    );
    const out = JSON.parse(lines[0]);
    assert.equal(out.green, true, 'the observed set is reported honestly');
    assert.equal(out.reconciliation.reconciled, false);
    assert.equal(out.reconciliation.mergeStateStatus, 'BLOCKED');
    assert.ok(warnings.some((m) => /withholding the green verdict/.test(m)));
  });

  it('withholds green when the repository verdict cannot be read at all', async () => {
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => greenChecks,
      ghPrViewFn: () => ({ status: 1, stdout: '', stderr: 'boom' }),
      logger: quietLogger(),
      print,
    });

    assert.equal(code, STILL_RUNNING_EXIT_CODE);
    const out = JSON.parse(lines[0]);
    assert.equal(out.reconciliation.reconciled, false);
    assert.equal(out.reconciliation.mergeStateStatus, null);
  });

  it('reconciles a green set the repository agrees with, and reports it on the envelope', async () => {
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => greenChecks,
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
        stderr: '',
      }),
      logger: quietLogger(),
      print,
    });

    assert.equal(code, 0);
    const out = JSON.parse(lines[0]);
    assert.equal(out.reconciliation.reconciled, true);
    assert.equal(out.reconciliation.mergeStateStatus, 'CLEAN');
  });

  async function settle(view) {
    const { print, lines } = collectPrint();
    const code = await runPrWatch({
      prNumber: 42,
      pollIntervalMs: 0,
      sleepFn: async () => {},
      ghPrChecksFn: () => greenChecks,
      ghPrViewFn: () => ({
        status: 0,
        stdout: JSON.stringify(view),
        stderr: '',
      }),
      logger: quietLogger(),
      print,
    });
    return { code, reconciliation: JSON.parse(lines[0]).reconciliation };
  }

  it('exits 0 on a merged PR, whose merge state GitHub reports as UNKNOWN', async () => {
    const { code, reconciliation } = await settle({
      state: 'MERGED',
      mergeStateStatus: 'UNKNOWN',
    });
    assert.equal(code, 0);
    assert.equal(reconciliation.reconciled, true);
    assert.equal(reconciliation.merged, true);
    assert.match(reconciliation.reason, /has already merged/);
    assert.doesNotMatch(reconciliation.reason, /branch protection/);
  });

  it('withholds green on a PR that has not merged and reads UNKNOWN or BLOCKED', async () => {
    for (const [state, mergeStateStatus] of [
      ['OPEN', 'UNKNOWN'],
      ['OPEN', 'BLOCKED'],
      ['CLOSED', 'UNKNOWN'],
    ]) {
      const { code, reconciliation } = await settle({
        state,
        mergeStateStatus,
      });
      const label = `${state}/${mergeStateStatus}`;
      assert.equal(code, STILL_RUNNING_EXIT_CODE, label);
      assert.equal(reconciliation.reconciled, false, label);
      assert.equal(reconciliation.merged, false, label);
    }
  });

  it('reconcileGreenVerdict: only a settled, non-blocking merge state reconciles', () => {
    for (const state of ['CLEAN', 'UNSTABLE', 'HAS_HOOKS', 'BEHIND']) {
      assert.equal(
        reconcileGreenVerdict({
          observedRequired: ['a'],
          mergeStateStatus: state,
        }).reconciled,
        true,
        state,
      );
    }
    for (const state of ['BLOCKED', 'UNKNOWN', 'DIRTY', '', null, undefined]) {
      assert.equal(
        reconcileGreenVerdict({
          observedRequired: ['a'],
          mergeStateStatus: state,
        }).reconciled,
        false,
        String(state),
      );
    }
  });
});
