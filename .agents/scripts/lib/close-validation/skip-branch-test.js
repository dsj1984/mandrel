/**
 * The skip-branch `test` run: when coverage-capture takes its incremental
 * skip, the handoff runs `project.commands.testChanged` keyed on the
 * `origin/<baseBranch>` merge-base instead of the full suite, credited under
 * the full-suite `test` identity as `scope: delta`.
 */

import { gitSpawn } from '../git-utils.js';
import { hashCommandConfig } from '../validation-evidence.js';
import { resolveTestGateArgv } from './commands.js';
import {
  NO_TEST_CHANGED,
  resolveTestChangedCommand,
  substituteChangedSince,
} from './test-delta.js';

const HEX_SHA = /^[0-9a-f]{7,64}$/i;

function readMergeBase(gitSpawnImpl, cwd, baseBranch) {
  try {
    const res = gitSpawnImpl(cwd, 'merge-base', `origin/${baseBranch}`, 'HEAD');
    return res?.status === 0 ? String(res.stdout ?? '').trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * `testChanged` and the merge-base it is keyed on, or the reason the full
 * suite runs instead.
 *
 * @returns {{ testChanged: object, since: string } | { fallback: string }}
 */
function resolveSkipBranchScope({
  config,
  cwd,
  baseBranch,
  gitSpawnImpl = gitSpawn,
}) {
  const testChanged = resolveTestChangedCommand(config);
  if (testChanged.disabled) return { fallback: NO_TEST_CHANGED };
  const since = readMergeBase(gitSpawnImpl, cwd, baseBranch);
  return since ? { testChanged, since } : { fallback: 'merge-base unreadable' };
}

/**
 * The handoff's `test` deposit tail for evidence-gate and its step label: the
 * scoped run, or the full `test` argv naming why.
 *
 * @returns {{ argv: string[], label: string, fallback?: string }}
 */
export function skipBranchDeposit({ config, cwd, baseBranch, gitSpawnImpl }) {
  const scope = resolveSkipBranchScope({
    config,
    cwd,
    baseBranch,
    gitSpawnImpl,
  });
  if (scope.fallback) {
    const { cmd, args } = resolveTestGateArgv(config);
    return {
      argv: ['--', cmd, ...args],
      label: `test (full suite: ${scope.fallback})`,
      fallback: scope.fallback,
    };
  }
  const { cmd, args } = scope.testChanged;
  return {
    argv: ['--changed-since', scope.since, '--', cmd, ...args],
    label: `test (testChanged since ${scope.since.slice(0, 12)})`,
  };
}

export function changedSinceError(gate, changedSince) {
  if (changedSince === null || changedSince === undefined) return null;
  if (gate !== 'test') return '--changed-since is valid only with --gate test';
  return HEX_SHA.test(String(changedSince))
    ? null
    : `--changed-since must be a hex commit sha, got "${changedSince}"`;
}

/**
 * evidence-gate's scoped run: the token substituted, the sha in the env, and
 * the pass credited under the full-suite `test` identity.
 */
export function scopedEvidenceRun({ cmd, args, since, config, cwd }) {
  const run = substituteChangedSince({ cmd, args }, since);
  return {
    cmd: run.cmd,
    cmdArgs: run.args,
    env: run.env,
    note: { scope: 'delta', since },
    configHash: hashCommandConfig({ ...resolveTestGateArgv(config), cwd }),
  };
}
