import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runCoverageCapture } from '../../../.agents/scripts/coverage-capture.js';
import {
  classifyVerifyEntries,
  normalizeVerifyCommand,
  parseVerifyEntry,
  planVerifyExecution,
  resolveVerifyCredit,
  runScopedVerifyEntry,
  verifyInvocation,
} from '../../../.agents/scripts/lib/orchestration/verify-credit.js';

const SCOPED = 'node --test tests/a.test.js';

/** Whether the credited run covers the command: required, but never run. */
const isFullSuiteCommand = (command) => {
  const { required, scoped } = classifyVerifyEntries([command]);
  return required.length > scoped.length;
};

describe('verify[] credit — the suite is paid for once', () => {
  const credited = (command, over = {}) =>
    resolveVerifyCredit(
      { command, storyId: 5174, worktree: '/abs/worktree', cwd: '/abs/repo' },
      {
        resolveConfigImpl: () => ({}),
        getQualityImpl: () => ({
          crap: {
            enabled: true,
            coveragePath: 'coverage/coverage-final.json',
            targetDirs: ['.agents/scripts'],
          },
        }),
        readPackageScriptsImpl: () => ({ 'test:coverage': 'node --test' }),
        hasNpmScriptImpl: () => true,
        isCoverageFreshImpl: () => ({ fresh: true, reason: 'fresh' }),
        ...over,
      },
    );

  it('classifies whole-suite runners and leaves scoped commands alone', () => {
    // A false positive here is the dangerous direction: it would report a
    // SCOPED command as already covered and never run it, which is how a gate
    // stops gating. So anything carrying its own path argument is scoped.
    for (const full of [
      'npm test',
      'npm run test',
      'pnpm test',
      'pnpm run test',
      'yarn test',
      'npm run test:coverage',
      'node --test',
    ]) {
      assert.equal(
        isFullSuiteCommand(full),
        true,
        `${full} is the whole suite`,
      );
    }
    for (const scoped of [
      'npm test -- tests/a.test.js',
      'node --test tests/a.test.js',
      'npm run lint',
      'node .agents/scripts/check-context-budget.js',
      '',
    ]) {
      assert.equal(isFullSuiteCommand(scoped), false, `${scoped} is scoped`);
    }
  });

  // a positional path is not the only way to narrow a
  // run. Node's filter flags select a fraction of the suite while the argv
  // still reads as a bare `node --test`, so crediting one against the
  // full-suite stamp reports a filtered run as the whole thing.
  it('AC-10: a narrowing filter flag makes the command scoped, not full', () => {
    for (const narrowed of [
      'node --test --test-name-pattern=close',
      'node --test --test-name-pattern close',
      'node --test --test-skip-pattern=slow',
      'node --test --test-only',
      'npm test -- --test-name-pattern=close',
    ]) {
      assert.equal(
        isFullSuiteCommand(narrowed),
        false,
        `${narrowed} runs a fraction of the suite`,
      );
    }
  });

  it('AC-10: a non-narrowing flag still reads as the whole suite', () => {
    for (const full of [
      'node --test --experimental-test-coverage',
      'node --test --test-reporter=tap',
      'node --test --experimental-test-module-mocks',
    ]) {
      assert.equal(isFullSuiteCommand(full), true, `${full} is the suite`);
    }
  });

  it('strips the Story body tier tag before classifying', () => {
    // verify[] lines are written `<command> (<tier>)`. Left attached, the tag
    // makes every entry look like it carries an argument — i.e. scoped — and
    // the credit would never fire on a real Story body.
    assert.deepEqual(parseVerifyEntry('npm test (unit)'), {
      command: 'npm test',
      tier: 'unit',
    });
    assert.equal(
      isFullSuiteCommand(parseVerifyEntry('npm test (unit)').command),
      true,
    );
  });

  it('the capture-mode probe keys on an own CRAP source captureScript and artifact', () => {
    const probedScripts = [];
    const probedPaths = [];
    const verdict = credited('npm test', {
      getQualityImpl: () => ({
        crap: {
          enabled: true,
          coveragePath: 'coverage-py/coverage-final.json',
          captureScript: 'test:coverage:py',
          ownCoverageSource: true,
          targetDirs: ['src'],
        },
      }),
      hasNpmScriptImpl: (_scripts, name) => {
        probedScripts.push(name);
        return name === 'test:coverage:py';
      },
      isCoverageFreshImpl: ({ coveragePath }) => {
        probedPaths.push(coveragePath);
        return { fresh: true, reason: 'fresh' };
      },
    });
    assert.deepEqual(probedScripts, ['test:coverage:py']);
    assert.deepEqual(probedPaths, ['coverage-py/coverage-final.json']);
    assert.equal(verdict.mode, 'capture');
    assert.equal(verdict.reason, 'capture-stamp-fresh');
  });

  it('reports a full-suite entry as credited against a fresh capture stamp', () => {
    const verdict = credited('npm test');
    assert.equal(verdict.fullSuite, true);
    assert.equal(verdict.credited, true);
    assert.equal(verdict.spawn, false);
    assert.equal(verdict.mode, 'capture');
    assert.equal(verdict.reason, 'capture-stamp-fresh');
    assert.match(verdict.warning, /scoped entries plus the single credited/);
  });

  it('a stale stamp still credits a full-suite entry when a green bare `npm test` deposited the test evidence', () => {
    const verdict = credited('npm test', {
      isCoverageFreshImpl: () => ({ fresh: false, reason: 'stale' }),
      gitSpawnFn: (_cwd, ...args) => ({
        status: 0,
        stdout: args.includes('HEAD^{tree}') ? 'b'.repeat(40) : 'a'.repeat(40),
      }),
      shouldSkipImpl: (input) => {
        assert.equal(input.gateName, 'test');
        assert.equal(input.inputFingerprint, `tree:${'b'.repeat(40)}`);
        return { skip: true, reason: 'fingerprint-match' };
      },
    });
    assert.equal(verdict.credited, true);
    assert.equal(verdict.spawn, false);
    assert.equal(verdict.reason, 'fingerprint-match');
  });

  it('runs the command for real when the stamp is stale — credit never manufactures a pass', () => {
    const verdict = credited('npm test', {
      isCoverageFreshImpl: () => ({ fresh: false, reason: 'stale' }),
    });
    assert.equal(verdict.credited, false);
    assert.equal(verdict.spawn, true);
    assert.equal(verdict.reason, 'stale');
  });

  it('falls back to the evidence record when no capture stamp is configured', () => {
    const seen = [];
    const verdict = resolveVerifyCredit(
      {
        command: 'npm test',
        storyId: 5174,
        worktree: '/abs/wt',
        cwd: '/abs/repo',
      },
      {
        resolveConfigImpl: () => ({}),
        getQualityImpl: () => ({ crap: { enabled: false } }),
        readPackageScriptsImpl: () => ({}),
        hasNpmScriptImpl: () => false,
        hashCommandConfigImpl: (input) => {
          seen.push(input);
          return 'hash-1';
        },
        shouldSkipImpl: (input) => {
          seen.push(input);
          return { skip: true, reason: 'evidence-match' };
        },
        gitSpawnFn: () => ({ status: 0, stdout: 'abc1234\n' }),
      },
    );
    assert.equal(verdict.mode, 'evidence');
    assert.equal(verdict.credited, true);
    assert.equal(verdict.spawn, false);
    // Keyed on the WORKTREE tree, matching how the crediting invocation is
    // documented — a main-checkout cwd would hash to a different config.
    assert.equal(seen[0].cwd, '/abs/wt');
    assert.equal(seen[1].currentSha, 'abc1234');
    assert.equal(seen[1].gateName, 'test');
  });

  it('plans a whole verify[] array in one pass', () => {
    const plan = planVerifyExecution(
      ['npm run lint (validate)', 'npm test (unit)'],
      { storyId: 5174, worktree: '/abs/wt', cwd: '/abs/repo' },
      {
        resolveConfigImpl: () => ({}),
        getQualityImpl: () => ({
          crap: { enabled: true, coveragePath: 'c.json', targetDirs: ['x'] },
        }),
        readPackageScriptsImpl: () => ({ 'test:coverage': 'x' }),
        hasNpmScriptImpl: () => true,
        isCoverageFreshImpl: () => ({ fresh: true, reason: 'fresh' }),
      },
    );
    assert.deepEqual(
      plan.map((p) => [p.command, p.spawn, p.tier]),
      [
        ['npm run lint', true, 'validate'],
        ['npm test', false, 'unit'],
      ],
    );
  });
});

describe('verify[] credit — the fail-closed edges', () => {
  const evidenceDeps = (over = {}) => ({
    resolveConfigImpl: () => ({}),
    getQualityImpl: () => ({ crap: { enabled: false } }),
    readPackageScriptsImpl: () => ({}),
    hasNpmScriptImpl: () => false,
    hashCommandConfigImpl: () => 'hash-1',
    shouldSkipImpl: () => ({ skip: false, reason: 'no-record' }),
    gitSpawnFn: () => ({ status: 0, stdout: 'abc1234\n' }),
    ...over,
  });

  it('spawns rather than credits when HEAD cannot be read', () => {
    // No SHA means no key to check the evidence record against. The only safe
    // answer is to run the command — a credit here would be a guess.
    const verdict = resolveVerifyCredit(
      { command: 'npm test', storyId: 5174, worktree: '/abs/wt' },
      evidenceDeps({ gitSpawnFn: () => ({ status: 128, stdout: '' }) }),
    );
    assert.equal(verdict.credited, false);
    assert.equal(verdict.spawn, true);
    assert.equal(verdict.reason, 'no-head');
  });

  it('spawns when the evidence record does not match the current HEAD', () => {
    const verdict = resolveVerifyCredit(
      { command: 'npm test', storyId: 5174, worktree: '/abs/wt' },
      evidenceDeps({
        shouldSkipImpl: () => ({ skip: false, reason: 'sha-mismatch' }),
      }),
    );
    assert.equal(verdict.credited, false);
    assert.equal(verdict.reason, 'sha-mismatch');
  });

  it('reports an unreadable freshness verdict as unknown, never as fresh', () => {
    const verdict = resolveVerifyCredit(
      { command: 'npm test', storyId: 5174, worktree: '/abs/wt' },
      {
        resolveConfigImpl: () => ({}),
        getQualityImpl: () => ({
          crap: { enabled: true, coveragePath: 'c.json', targetDirs: ['x'] },
        }),
        readPackageScriptsImpl: () => ({ 'test:coverage': 'x' }),
        hasNpmScriptImpl: () => true,
        isCoverageFreshImpl: () => undefined,
      },
    );
    assert.equal(verdict.credited, false);
    assert.equal(verdict.spawn, true);
    assert.equal(verdict.reason, 'unknown');
  });

  it('survives a Story body that quotes the command or omits the tier', () => {
    assert.deepEqual(parseVerifyEntry('`npm test`'), {
      command: 'npm test',
      tier: null,
    });
    assert.deepEqual(parseVerifyEntry(undefined), { command: '', tier: null });
  });

  it('treats a missing verify[] array as nothing to plan', () => {
    assert.deepEqual(planVerifyExecution(undefined, { worktree: '/x' }), []);
  });
});

describe('the credited run', () => {
  it('leaves the close coverage-capture gate nothing to do', async () => {
    // What the single spawn buys: close consults the stamp the worker wrote
    // and exits fresh, instead of paying for the identical suite again.
    const logs = [];
    const exit = await runCoverageCapture(
      ['node', 'coverage-capture.js', '--cwd', '/abs/wt'],
      {
        resolveConfigImpl: () => ({}),
        getQualityImpl: () => ({
          crap: {
            enabled: true,
            coveragePath: 'coverage/coverage-final.json',
            targetDirs: ['.agents/scripts'],
          },
          coverage: { enabled: true },
        }),
        readPackageScriptsImpl: () => ({ 'test:coverage': 'node --test' }),
        hasNpmScriptImpl: () => true,
        isCoverageFreshImpl: () => ({ fresh: true, reason: 'fresh' }),
        runCaptureImpl: () => {
          throw new Error('close re-ran the suite the worker already credited');
        },
        logger: {
          info: (m) => logs.push(m),
          warn: (m) => logs.push(m),
          error: (m) => logs.push(m),
        },
      },
    );
    assert.equal(exit, 0);
    assert.ok(
      logs.some((l) => /skipping capture/i.test(l)),
      `close must report the skip; got ${JSON.stringify(logs)}`,
    );
  });
});

describe('verify[] normalisation and classification', () => {
  it('strips tier tags and backticks and collapses whitespace', () => {
    assert.equal(
      normalizeVerifyCommand('`node  --test   tests/a.test.js` (unit)'),
      SCOPED,
    );
  });

  it('AC-5: requires full-suite entries as evidence but never runs them; manual entries are neither', () => {
    assert.deepEqual(
      classifyVerifyEntries(['npm test', SCOPED, 'manual: eyeball it']),
      { required: ['npm test', SCOPED], scoped: [SCOPED] },
    );
    assert.deepEqual(classifyVerifyEntries(undefined), {
      required: [],
      scoped: [],
    });
  });
});

describe('runScopedVerifyEntry', () => {
  it('AC-4: a dead node --test path fails the entry unspawned', async () => {
    const spawned = [];
    const result = await runScopedVerifyEntry(
      'node --test --test-reporter spec tests/live.test.js tests/dead.test.js',
      { cwd: '/wt' },
      {
        globImpl: (p) => (p.includes('live') ? 1 : 0),
        spawnImpl: (c) => spawned.push(c),
      },
    );
    assert.equal(result.outcome, 'fail');
    assert.deepEqual(result.deadPaths, ['tests/dead.test.js']);
    assert.deepEqual(spawned, []);
  });

  it('AC-4: a vitest entry counts listed files, not the lister exit code', async () => {
    const listed = [];
    const deps = {
      listVitestImpl: (p) => {
        listed.push(p);
        return p === 'src/dead' ? 0 : 2;
      },
      spawnImpl: () => 0,
    };
    const dead = await runScopedVerifyEntry(
      'npx vitest run src/live src/dead',
      { cwd: '/wt' },
      deps,
    );
    assert.deepEqual(dead.deadPaths, ['src/dead']);
    assert.equal(dead.outcome, 'fail');
    const live = await runScopedVerifyEntry(
      'pnpm vitest run --config v.config.ts src/live',
      { cwd: '/wt' },
      deps,
    );
    assert.deepEqual(live, {
      command: 'pnpm vitest run --config v.config.ts src/live',
      exitCode: 0,
      outcome: 'pass',
      deadPaths: [],
    });
    assert.deepEqual(listed, ['src/live', 'src/dead', 'src/live']);
  });

  it('probes only simple vitest / node --test shapes', async () => {
    const probed = [];
    const deps = {
      globImpl: (p) => probed.push(['glob', p]),
      listVitestImpl: (p) => probed.push(['vitest', p]),
      spawnImpl: () => 0,
    };
    for (const command of [
      "npm exec vitest run 'a.test.ts'",
      'node --test a.js && echo hi',
      'npm run sync:commands',
      'npm vitest run x',
    ]) {
      await runScopedVerifyEntry(command, { cwd: '/wt' }, deps);
    }
    assert.deepEqual(probed, [['vitest', 'a.test.ts']]);
  });

  it('builds one shell line per platform', () => {
    assert.deepEqual(
      verifyInvocation('a | b', { PATH: 'x' }, { platform: 'linux' }),
      {
        cmd: '/bin/sh',
        args: ['-c', 'a | b'],
        opts: { env: { PATH: 'x' } },
      },
    );
    const win = verifyInvocation('a "b c"', {}, { platform: 'win32' });
    assert.equal(win.cmd, 'cmd.exe');
    assert.deepEqual(win.args, ['/d', '/s', '/c', '"a "b c""']);
    assert.equal(win.opts.windowsVerbatimArguments, true);
  });

  it('a non-zero exit fails the entry; a real glob counts files', async () => {
    const result = await runScopedVerifyEntry(
      'node --test tests/lib/orchestration/verify-credit.test.js',
      { cwd: process.cwd() },
      { spawnImpl: async () => 3 },
    );
    assert.deepEqual(result.deadPaths, []);
    assert.deepEqual([result.exitCode, result.outcome], [3, 'fail']);
  });
});
