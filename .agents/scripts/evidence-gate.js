#!/usr/bin/env node

/**
 * Runs one gate, skipping it when evidence shows the same gate already
 * passed over the committed content, and recording a pass for the next
 * caller. `--standalone` is required: it keys evidence by Story id, the one
 * keyspace the handoff and a project's push hook share.
 * `--gate test` is admitted through the full-suite lock.
 */

import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { claimLockEventSink, lockEventHooks } from './lib/close-lock-events.js';
import {
  changedSinceError,
  scopedEvidenceRun,
} from './lib/close-validation/skip-branch-test.js';
import { getQuality, resolveConfig } from './lib/config-resolver.js';
import { COVERAGE_HOST_RESOURCES_EXIT_CODE } from './lib/coverage-capture.js';
import {
  fullSuiteLockPolicy,
  LOCK_WAIT_EXPIRED_EXIT_CODE,
  withFullSuiteLockAsync,
} from './lib/full-suite-lock.js';
import { gitSpawn } from './lib/git-utils.js';
import { Logger } from './lib/Logger.js';
import { PROJECT_ROOT } from './lib/project-root.js';
import {
  formatSuiteTimings,
  runSupervisedSuite,
} from './lib/supervised-suite.js';
import {
  contentDigests,
  digestFor,
  dirtyTreeReason,
  hashCommandConfig,
  recordPass,
  shouldSkip,
} from './lib/validation-evidence.js';

const FULL_SUITE_GATE = 'test';

export function splitOnDashDash(argv) {
  const idx = argv.indexOf('--');
  if (idx === -1) return { wrapperArgs: argv, runnerArgs: [] };
  return {
    wrapperArgs: argv.slice(0, idx),
    runnerArgs: argv.slice(idx + 1),
  };
}

export function parseWrapperArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'scope-id': { type: 'string' },
      gate: { type: 'string' },
      'no-evidence': { type: 'boolean', default: false },
      standalone: { type: 'boolean', default: false },
      cwd: { type: 'string' },
      worktree: { type: 'string' },
      'changed-since': { type: 'string' },
    },
    strict: false,
  });
  const scopeId = Number.parseInt(values['scope-id'] ?? '', 10);
  return {
    scopeId: Number.isNaN(scopeId) || scopeId <= 0 ? null : scopeId,
    standalone: values.standalone === true,
    gate: values.gate ?? null,
    useEvidence: values['no-evidence'] !== true,
    cwd: values.cwd ?? PROJECT_ROOT,
    worktreePath: values.worktree ?? null,
    changedSince: values['changed-since'] ?? null,
  };
}

const USAGE =
  'Usage: node evidence-gate.js --standalone --scope-id <id> --gate <name> [--worktree <path>] [--no-evidence] [--changed-since <sha>] -- <cmd> [args...]';

function usageError({ scopeId, standalone, gate, runnerArgs, changedSince }) {
  if (!scopeId || !standalone || !gate || !runnerArgs?.length) return USAGE;
  const scoped = changedSinceError(gate, changedSince);
  return scoped ? `[evidence-gate] ${scoped}` : null;
}

function resolveRun({ runnerArgs, changedSince }, cwd, loadConfigFn) {
  const [cmd, ...args] = runnerArgs;
  return changedSince
    ? scopedRun({ cmd, args, since: changedSince, cwd, loadConfigFn })
    : plainRun(cmd, args, cwd);
}

function scopedRun({ loadConfigFn, ...run }) {
  return scopedEvidenceRun({ ...run, config: loadConfigFn(run.cwd) });
}

function plainRun(cmd, args, cwd) {
  const configHash = hashCommandConfig({ cmd, args, cwd });
  return { cmd, cmdArgs: args, configHash, note: {} };
}

/**
 * The digest of what `gate` reads in the spawn cwd's HEAD, or `null` when
 * evidence is off, the tree differs from HEAD or HEAD cannot be read.
 *
 * @param {{ gate: string, spawnCwd: string, gitSpawnFn: Function, useEvidence: boolean, logger: object }} args
 * @returns {string|null}
 */
function creditDigest({ gate, spawnCwd, gitSpawnFn, useEvidence, logger }) {
  if (!useEvidence) return null;
  const digest = digestFor(gate, contentDigests(spawnCwd, gitSpawnFn));
  if (!digest) return null;
  const reason = dirtyTreeReason(spawnCwd, gitSpawnFn);
  if (!reason) return digest;
  logger.info(`[evidence-gate] ⚠ ${gate} evidence bypassed (${reason})`);
  return null;
}

/**
 * @param {object} params
 * @param {number}   params.scopeId
 * @param {boolean}  [params.standalone]
 * @param {string}   params.gate
 * @param {boolean}  params.useEvidence
 * @param {string}   params.cwd          — evidence cwd (locates the temp tree)
 * @param {string|null} [params.worktreePath] — spawn cwd and content source
 * @param {string[]} params.runnerArgs
 * @param {string|null} [params.changedSince] — skip-branch scoped `test` deposit
 * @param {object}   [deps]
 * @param {Function} [deps.gitSpawnFn]
 * @param {Function} [deps.spawnFn]
 * @param {Function} [deps.shouldSkipFn]
 * @param {Function} [deps.recordPassFn]
 * @param {object}   [deps.logger]
 * @param {Function} [deps.runSuiteFn]
 * @param {Function} [deps.loadConfigFn]
 * @returns {{ status: number, skipped: boolean }}
 */
export async function runEvidenceGate(params, deps = {}) {
  const {
    gitSpawnFn = gitSpawn,
    spawnFn = spawnSync,
    shouldSkipFn = shouldSkip,
    recordPassFn = recordPass,
    logger = Logger,
    runSuiteFn = runLockedSuite,
    loadConfigFn = loadConfig,
  } = deps;
  const {
    scopeId,
    standalone = false,
    gate,
    useEvidence,
    cwd,
    worktreePath,
  } = params ?? {};

  const usage = usageError(params ?? {});
  if (usage) {
    logger.fatal(usage);
    return { status: 1, skipped: false };
  }
  const evidenceStoreOpts = { cwd, standalone };

  // The gate runs in the worktree; evidence stays anchored to the main
  // checkout so the temp tree resolves under the main `.git/`.
  const spawnCwd = worktreePath ?? cwd;
  const { cmd, cmdArgs, env, note, configHash } = resolveRun(
    params,
    spawnCwd,
    loadConfigFn,
  );
  const digest = creditDigest({
    gate,
    spawnCwd,
    gitSpawnFn,
    useEvidence,
    logger,
  });

  if (digest) {
    const verdict = shouldSkipFn(
      { storyId: scopeId, gateName: gate, digest, configHash },
      evidenceStoreOpts,
    );
    if (verdict.skip) {
      const ts = verdict.record?.timestamp ?? 'n/a';
      logger.info(
        `[evidence-gate] ⏭ ${gate} skipped (${verdict.reason}, recorded ${ts})`,
      );
      return { status: 0, skipped: true };
    }
  }

  const startedAt = Date.now();
  logger.info(
    `[evidence-gate] ▶ ${gate} → ${cmd} ${cmdArgs.join(' ')} (cwd=${spawnCwd})`,
  );
  const status = await runGateCommand({
    gate,
    cmd,
    cmdArgs,
    env,
    spawnCwd,
    logger,
    spawnFn,
    runSuiteFn,
  });
  if (status !== 0) {
    process.exitCode = status;
    reportGateExit({ gate, status, spawnCwd, logger });
    return { status, skipped: false };
  }

  logger.info(`[evidence-gate] ✓ ${gate} passed`);
  if (digest) {
    try {
      recordPassFn(
        {
          storyId: scopeId,
          gateName: gate,
          digest,
          configHash,
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          ...note,
        },
        evidenceStoreOpts,
      );
    } catch (err) {
      logger.warn?.(
        `[evidence-gate]   ⚠ failed to record evidence: ${err?.message ?? err}`,
      );
    }
  }
  return { status: 0, skipped: false };
}

/**
 * @param {{ cmd: string, args: string[], cwd: string, log: (m: string) => void, childEnv?: Record<string, string> }} run
 * @param {{ config?: object|null, env?: object, lockOptions?: object, runSuiteImpl?: typeof runSupervisedSuite }} [seams]
 * @returns {Promise<number>} 75 when the lock wait expired.
 */
export function runLockedSuite(
  { cmd, args, cwd, log, childEnv },
  {
    config = loadConfig(cwd),
    env = process.env,
    lockOptions = {},
    runSuiteImpl = runSupervisedSuite,
  } = {},
) {
  const timeoutMs = getQuality(config).coverage?.timeoutMs;
  const lockHooks = lockEventHooks(claimLockEventSink(env));
  return withFullSuiteLockAsync(
    {
      ...fullSuiteLockPolicy(config, env, [cmd, ...args]),
      cwd,
      log,
      rerunCommand: ['node', ...process.argv.slice(1)].join(' '),
      onLockOutcome: lockHooks.onLockOutcome,
      onLockProgress: lockHooks.onLockProgress,
      ...lockOptions,
    },
    (lock) =>
      runSuiteImpl({
        cmd,
        args,
        cwd,
        timeoutMs,
        ...lock,
        env: { ...childEnv, ...lock.env },
        onTimings: (t) => {
          log(`[evidence-gate] ${formatSuiteTimings(t)}`);
          lockHooks.onTimings(t);
        },
        onTimeout: () =>
          log(
            `[evidence-gate] ⏱ ${cmd} ${args.join(' ')} exceeded ${timeoutMs}ms — killed its process group.`,
          ),
      }),
  );
}

async function runGateCommand({
  gate,
  cmd,
  cmdArgs,
  env,
  spawnCwd,
  logger,
  spawnFn,
  runSuiteFn,
}) {
  if (gate === FULL_SUITE_GATE) {
    const log = (m) => logger.info(m);
    return await runSuiteFn({
      cmd,
      args: cmdArgs,
      cwd: spawnCwd,
      log,
      childEnv: env,
    });
  }
  const result = spawnFn(cmd, cmdArgs, {
    cwd: spawnCwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  return result.status ?? 1;
}

function deferredLine(gate, status) {
  return `⏸ ${gate} deferred (exit ${status}) — another full suite still holds the host lock, so nothing ran and no evidence was recorded.`;
}

function hostResourcesLine(gate, status) {
  return `⛔ ${gate} lost workers to host memory (exit ${status}) — no test failed and no evidence was recorded.`;
}

/** Suite-gate exits that are not a failed gate, each logged as what happened. */
const NON_FAILURE_EXITS = {
  [LOCK_WAIT_EXPIRED_EXIT_CODE]: ['info', deferredLine],
  [COVERAGE_HOST_RESOURCES_EXIT_CODE]: ['error', hostResourcesLine],
};

function nonFailureExit(gate, status) {
  return gate === FULL_SUITE_GATE ? NON_FAILURE_EXITS[status] : undefined;
}

function reportGateExit({ gate, status, spawnCwd, logger }) {
  const exit = nonFailureExit(gate, status);
  if (exit) {
    logger[exit[0]](`[evidence-gate] ${exit[1](gate, status)}`);
    return;
  }
  logger.error(
    `[evidence-gate] ✖ ${gate} failed (exit ${status}) in ${spawnCwd}`,
  );
}

function loadConfig(cwd) {
  try {
    return resolveConfig({ cwd });
  } catch {
    return null;
  }
}

async function main() {
  const { wrapperArgs, runnerArgs } = splitOnDashDash(process.argv.slice(2));
  const args = parseWrapperArgs(wrapperArgs);
  await runEvidenceGate({ ...args, runnerArgs });
}

runAsCli(import.meta.url, main, {
  source: 'evidence-gate',
  usage: {
    invocation:
      'node .agents/scripts/evidence-gate.js --scope-id <id> --gate <name> [--standalone] [--no-evidence] [--cwd <path>] [--worktree <path>] [--changed-since <sha>] -- <cmd> [args...]',
    summary:
      'Run one named gate, reusing a prior pass over the same content instead of re-running it.',
    flags: [
      ['--scope-id <id>', 'Story id the evidence is scoped to (required).'],
      ['--gate <name>', 'Gate to run (e.g. lint, typecheck) (required).'],
      ['--standalone', 'Run outside a close pipeline and stamp the evidence.'],
      [
        '--no-evidence',
        'Ignore and do not write evidence — always run the gate.',
      ],
      ['--cwd <path>', 'Repository root (default: project root).'],
      ['--worktree <path>', 'Worktree the gate runs in.'],
      [
        '--changed-since <sha>',
        "With --gate test only: substitute $MANDREL_CHANGED_SINCE in the command, set it in the env, and credit the run as close's full-suite test (scope: delta).",
      ],
      [
        '-- <cmd> [args...]',
        'Required. The command this gate runs, passed through verbatim (never via a shell).',
      ],
    ],
    notes: [
      [
        'Everything after the first `--` is the gate. The stamp therefore describes',
        'what actually ran, whatever that is — which is how a project on any test',
        'runner earns the close `test` credit:',
        '',
        '  node .agents/scripts/evidence-gate.js --standalone --scope-id 4250 \\',
        '    --gate lint --worktree .worktrees/story-4250 -- npm run lint',
        '  node .agents/scripts/evidence-gate.js --standalone --scope-id 4250 \\',
        '    --gate test --worktree .worktrees/story-4250 -- npm test',
      ].join('\n'),
    ],
  },
});
