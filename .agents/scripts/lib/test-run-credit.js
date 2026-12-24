/**
 * A green full-tier `run-tests.js` run on a `story-<id>` branch deposits the
 * `test` evidence the handoff reads — a bonus; `evidence-gate.js` is the contract.
 * Other runners never load this, so absence of its line means nothing. Never
 * writes the coverage stamp (no coverage artifact exists). Never fails the run.
 *
 * @module lib/test-run-credit
 */

import path from 'node:path';

import { resolveTestGateArgv } from './close-validation/commands.js';
import { resolveConfig } from './config-resolver.js';
import { gitSpawn as defaultGitSpawn, parseStoryBranch } from './git-utils.js';
import {
  contentDigests,
  recordPass as defaultRecordPass,
  digestFor,
  hashCommandConfig,
} from './validation-evidence.js';

const GATE_NAME = 'test';

/**
 * The `test` credit identity. It must hash identically to the argv the
 * handoff credits, so both derive from {@link resolveTestGateArgv}
 * (`project.commands.test`, default `npm test`).
 */
function testGateConfigHash(config, cwd) {
  const { cmd, args } = resolveTestGateArgv(config);
  return hashCommandConfig({ cmd, args, cwd: path.resolve(cwd) });
}

/**
 * The injected config, else the checkout's resolved config, or null (→ the
 * `npm test` default) when it cannot be read — a deposit never fails the run.
 */
function depositConfig(config, cwd) {
  if (config !== undefined) return config;
  try {
    return resolveConfig({ cwd });
  } catch {
    return null;
  }
}

function gitLine(gitSpawnFn, cwd, args) {
  try {
    const res = gitSpawnFn(cwd, ...args);
    if (res?.status !== 0) return null;
    const line = String(res.stdout ?? '').trim();
    return line.length > 0 ? line : null;
  } catch {
    return null;
  }
}

/**
 * The main checkout (where the evidence store lives), via `--git-common-dir`.
 */
export function resolveEvidenceRoot(cwd, gitSpawnFn) {
  const common = gitLine(gitSpawnFn, cwd, ['rev-parse', '--git-common-dir']);
  if (!common) return null;
  const absolute = path.resolve(cwd, common);
  return path.basename(absolute) === '.git' ? path.dirname(absolute) : null;
}

/**
 * @param {{
 *   cwd: string,
 *   tier?: string,
 *   status?: number,
 *   durationMs?: number|null,
 *   config?: object|null,
 *   gitSpawnFn?: typeof defaultGitSpawn,
 *   recordPassFn?: typeof defaultRecordPass,
 * }} args
 *   `config` defaults to the checkout's resolved config.
 * @returns {{ deposited: boolean, reason: string, storyId?: number }}
 */
export function depositTestRunCredit({
  cwd,
  tier = 'full',
  status = 0,
  durationMs = null,
  config,
  gitSpawnFn = defaultGitSpawn,
  recordPassFn = defaultRecordPass,
} = {}) {
  if (status !== 0) return { deposited: false, reason: 'run-not-green' };
  if (tier !== 'full') return { deposited: false, reason: 'not-full-tier' };
  const storyId = parseStoryBranch(
    gitLine(gitSpawnFn, cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
  );
  if (storyId === null)
    return { deposited: false, reason: 'not-a-story-branch' };
  const digest = digestFor(GATE_NAME, contentDigests(cwd, gitSpawnFn));
  const evidenceRoot = resolveEvidenceRoot(cwd, gitSpawnFn);
  if (!digest || !evidenceRoot) {
    return { deposited: false, reason: 'tree-unreadable', storyId };
  }
  return writeRecord({
    storyId,
    digest,
    cwd,
    config: depositConfig(config, cwd),
    evidenceRoot,
    durationMs,
    recordPassFn,
  });
}

/**
 * @param {Parameters<typeof depositTestRunCredit>[0] & { log?: (line: string) => void }} args
 * @returns {ReturnType<typeof depositTestRunCredit>}
 */
export function reportTestRunCredit({
  log = (line) => process.stderr.write(`${line}\n`),
  ...args
} = {}) {
  const credit = depositTestRunCredit(args);
  log(
    credit.deposited
      ? `[run-tests] ✓ deposited the test credit for story #${credit.storyId}`
      : `[run-tests] no test credit deposited (${credit.reason})`,
  );
  return credit;
}

/**
 * @param {{ storyId: number, digest: string, cwd: string, config: object|null, evidenceRoot: string, durationMs: number|null, recordPassFn: Function }} args
 * @returns {{ deposited: boolean, reason: string, storyId: number }}
 */
function writeRecord({
  storyId,
  digest,
  cwd,
  config,
  evidenceRoot,
  durationMs,
  recordPassFn,
}) {
  try {
    recordPassFn(
      {
        storyId,
        gateName: GATE_NAME,
        digest,
        configHash: testGateConfigHash(config, cwd),
        exitCode: 0,
        durationMs,
      },
      { cwd: evidenceRoot, standalone: true },
    );
    return { deposited: true, reason: 'recorded', storyId };
  } catch (err) {
    return {
      deposited: false,
      reason: `record-failed: ${err?.message ?? err}`,
      storyId,
    };
  }
}
