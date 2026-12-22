import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runCoverageCapture } from '../../../.agents/scripts/coverage-capture.js';
import {
  classifyVerifyEntries,
  normalizeVerifyCommand,
  parseVerifyEntry,
  runScopedVerifyEntry,
  verifyInvocation,
} from '../../../.agents/scripts/lib/orchestration/verify-credit.js';

const SCOPED = 'node --test tests/a.test.js';

/** Whether the credited run covers the command: required, but never run. */
const isFullSuiteCommand = (command) => {
  const { required, scoped } = classifyVerifyEntries([command]);
  return required.length > scoped.length;
};

describe('verify[] — what the credited suite run covers', () => {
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

  it('survives a Story body that quotes the command or omits the tier', () => {
    assert.deepEqual(parseVerifyEntry('`npm test`'), {
      command: 'npm test',
      tier: null,
    });
    assert.deepEqual(parseVerifyEntry(undefined), { command: '', tier: null });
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
