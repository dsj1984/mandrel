/**
 * `project.commands.test` is the `test` gate's command and the one identity
 * every `test` credit hashes.
 *
 * Pins, through the public seams only: the resolver's fallback and trim; the
 * argv `buildDefaultGates` registers for the plain `test` gate; and that a
 * green run's deposit (`depositTestRunCredit`) and the handoff's own run
 * (`evidence-gate.js --gate test`) both hash that same argv —
 * byte-identical to `npm test` while the key is unset, so existing credits
 * stay valid. The schema half pins that the key rejects shell composition
 * exactly as its sibling `commands.*` keys do.
 *
 * Tier: unit. Every git / evidence seam is injected; nothing spawns a
 * process or writes under temp/.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runEvidenceGate } from '../../../evidence-gate.js';
import {
  COMMANDS_DEFAULTS,
  resolveProjectCommand,
} from '../../config/commands.js';
import { getAgentrcValidator } from '../../config-settings-schema.js';
import { depositTestRunCredit } from '../../test-run-credit.js';
import { hashCommandConfig } from '../../validation-evidence.js';
import { resolveTestGateArgv } from '../commands.js';
import { buildDefaultGates } from '../gates.js';

const PYTHON_SUITE = 'python3 scripts/validation.py';
const REPO = path.resolve('/repo');
const WORKTREE = path.join(REPO, '.worktrees', 'story-5582');

const configWith = (test) => ({
  project: { commands: test === undefined ? {} : { test } },
  delivery: { quality: { gates: { crap: { enabled: false } } } },
});

/** Answers the git questions the depositor and probes ask. */
const git = (_cwd, ...args) => {
  const answers = {
    'rev-parse --abbrev-ref HEAD': 'story-5582',
    'ls-tree --full-tree HEAD': `040000 tree ${'b'.repeat(40)}\tsrc`,
    'status --porcelain --untracked-files=normal': '',
    'rev-parse --git-common-dir': path.join(REPO, '.git'),
  };
  const out = answers[args.join(' ')];
  return out === undefined
    ? { status: 128, stdout: '' }
    : { status: 0, stdout: `${out}\n` };
};

const testGate = (config) =>
  buildDefaultGates({
    config,
    cwd: WORKTREE,
    packageScripts: { test: 'whatever' },
    presentBaselines: [],
  }).find((gate) => gate.name === 'test');

/** The configHash each credit path computes for `config`. */
async function creditHashes(config) {
  const hashes = {};
  depositTestRunCredit({
    cwd: WORKTREE,
    config,
    gitSpawnFn: git,
    recordPassFn: (record) => {
      hashes.deposit = record.configHash;
    },
  });
  const { cmd, args } = resolveTestGateArgv(config);
  const quiet = () => {};
  await runEvidenceGate(
    {
      scopeId: 5582,
      standalone: true,
      gate: 'test',
      useEvidence: true,
      cwd: REPO,
      worktreePath: WORKTREE,
      runnerArgs: [cmd, ...args],
    },
    {
      gitSpawnFn: git,
      logger: { info: quiet, warn: quiet, error: quiet, fatal: quiet },
      shouldSkipFn: (input) => {
        hashes.handoff = input.configHash;
        return { skip: true, reason: 'evidence-match' };
      },
    },
  );
  return hashes;
}

describe('resolveTestGateArgv', () => {
  const argvOf = (config) => {
    const { cmd, args } = resolveTestGateArgv(config);
    return [cmd, ...args];
  };

  it('defaults to npm test when unset or there is no config', () => {
    for (const config of [configWith(undefined), null, { project: null }]) {
      assert.deepEqual(argvOf(config), ['npm', 'test']);
    }
  });

  it('throws, never falls back, on a blank, null or non-string test', () => {
    for (const test of ['   ', null, 42]) {
      assert.throws(
        () => resolveTestGateArgv(configWith(test)),
        /project\.commands\.test/,
      );
    }
  });

  it('returns the configured command, trimmed', () => {
    assert.deepEqual(argvOf(configWith(` ${PYTHON_SUITE} `)), [
      'python3',
      'scripts/validation.py',
    ]);
  });
});

describe('the test gate argv (AC-1, AC-2)', () => {
  it('spawns the configured command', () => {
    const gate = testGate(configWith(PYTHON_SUITE));
    assert.equal(gate.cmd, 'python3');
    assert.deepEqual(gate.args, ['scripts/validation.py']);
  });

  it('spawns npm test, unchanged, when the key is unset', () => {
    const gate = testGate(configWith(undefined));
    assert.equal(gate.cmd, 'npm');
    assert.deepEqual(gate.args, ['test']);
  });
});

describe('test credit identity (AC-1, AC-2)', () => {
  it('every credit path hashes the gate argv for a configured command', async () => {
    const config = configWith(PYTHON_SUITE);
    const gate = testGate(config);
    const gateHash = hashCommandConfig({
      cmd: gate.cmd,
      args: gate.args,
      cwd: WORKTREE,
    });
    assert.deepEqual(await creditHashes(config), {
      deposit: gateHash,
      handoff: gateHash,
    });
  });

  it('every credit hash is the npm test hash of today when the key is unset', async () => {
    const npmTestHash = hashCommandConfig({
      cmd: 'npm',
      args: ['test'],
      cwd: WORKTREE,
    });
    assert.deepEqual(await creditHashes(configWith(undefined)), {
      deposit: npmTestHash,
      handoff: npmTestHash,
    });
  });
});

describe('commands.test schema (AC-4)', () => {
  const validate = getAgentrcValidator();
  const agentrc = (commands) => ({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      commands,
    },
  });

  it('accepts a single-argv command', () => {
    assert.equal(validate(agentrc({ test: PYTHON_SUITE })), true);
  });

  for (const composed of [
    'npm test; rm -rf .',
    'npm test && echo ok',
    'npm test | tee log',
    'npm test `id`',
    'npm test $(id)',
  ]) {
    it(`rejects ${JSON.stringify(composed)} as the lint key does`, () => {
      assert.equal(validate(agentrc({ test: composed })), false);
      assert.equal(validate(agentrc({ lint: composed })), false);
    });
  }
});

describe('resolveProjectCommand — one tri-state for every key (Story #5737 AC-1)', () => {
  const withCommands = (commands) => ({ project: { commands } });
  const KEYS = Object.keys(COMMANDS_DEFAULTS);

  it('absent → the default, for every key', () => {
    for (const key of KEYS) {
      const resolved = resolveProjectCommand(withCommands({}), key);
      assert.equal(resolved.source, 'default');
      assert.equal(resolved.disabled, false);
      assert.equal(resolved.raw, COMMANDS_DEFAULTS[key]);
      assert.deepEqual(resolved.argv, COMMANDS_DEFAULTS[key].split(' '));
    }
  });

  it('a string → that command, trimmed and split, for every key', () => {
    for (const key of KEYS) {
      const resolved = resolveProjectCommand(
        withCommands({ [key]: ' tool --flag x ' }),
        key,
      );
      assert.equal(resolved.source, 'config');
      assert.equal(resolved.raw, 'tool --flag x');
      assert.deepEqual(resolved.argv, ['tool', '--flag', 'x']);
    }
  });

  it('own-present null → disabled for typecheck, lint and formatCheck only', () => {
    const OPTIONAL = ['typecheck', 'lint', 'formatCheck'];
    for (const key of KEYS) {
      const config = withCommands({ [key]: null });
      if (OPTIONAL.includes(key)) {
        assert.deepEqual(resolveProjectCommand(config, key), {
          argv: [],
          raw: null,
          disabled: true,
          source: 'disabled',
        });
      } else {
        assert.throws(() => resolveProjectCommand(config, key), /mandatory/);
      }
    }
  });

  it('an inherited null is not own-present, so it stays the default', () => {
    const commands = Object.create({ typecheck: null });
    assert.equal(
      resolveProjectCommand(withCommands(commands), 'typecheck').source,
      'default',
    );
  });

  it('a non-object project.commands or an unknown key throws', () => {
    for (const commands of [null, 'nope', ['npm test']]) {
      assert.throws(
        () => resolveProjectCommand(withCommands(commands), 'test'),
        /project\.commands must be an object/,
      );
    }
    assert.throws(
      () => resolveProjectCommand(withCommands({}), 'deploy'),
      /not a known command/,
    );
  });

  it('the schema rejects test: null and a non-object block, and accepts the optional nulls', () => {
    const validate = getAgentrcValidator();
    const paths = { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' };
    const valid = (commands) => validate({ project: { paths, commands } });
    assert.equal(valid({ test: null }), false);
    assert.equal(valid({ formatWrite: null }), false);
    assert.equal(valid('npm test'), false);
    assert.equal(
      valid({ typecheck: null, lint: null, formatCheck: null }),
      true,
    );
  });
});
