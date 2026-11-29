/** What every handoff stage shares: step results, output signals, git reads, the logged runner. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStreamed } from '../evidence-stream.js';

export const SCRIPTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);

export const HANDOFF_STATUS = Object.freeze({
  READY: 'ready',
  FIX_REQUIRED: 'fix-required',
  BLOCKED: 'blocked',
});

export const EXIT_CODES = Object.freeze({
  [HANDOFF_STATUS.READY]: 0,
  [HANDOFF_STATUS.BLOCKED]: 1,
  [HANDOFF_STATUS.FIX_REQUIRED]: 2,
});

/** The § 5 output signals — a depositor that prints none deposited nothing. */
export const SIGNALS = Object.freeze({
  captureRan: /Wrote content-digest capture stamp/,
  // A `no changed files … — skipping capture` line ran no suite: not credit.
  captureFresh:
    /\bis fresh(?: \((?:incremental|affected)\))? — skipping capture/,
  testRan: /✓ test passed/,
  testFresh: /⏭ test skipped/,
  seated: /seated:\s*(\d+)/,
  gateFail: /\(gate fail\)/,
  offending: /^[+!] /,
});

export const MAX_OFFENDING_LINES = 10;

export const ran = (name, detail, extra = {}) => ({
  name,
  outcome: 'ran',
  detail,
  ...extra,
});

export const skipped = (name, detail, extra = {}) => ({
  name,
  outcome: 'skipped',
  detail,
  ...extra,
});

/** A skip that reuses a result already recorded for this HEAD. */
export const creditSkip = (name, detail, extra = {}) =>
  skipped(name, detail, { ...extra, skippedByCredit: true });

export const fixRequired = (name, detail, extra = {}) => ({
  name,
  outcome: 'failed',
  detail,
  stop: HANDOFF_STATUS.FIX_REQUIRED,
  ...extra,
});

export const blocked = (name, reason, detail, extra = {}) => ({
  name,
  outcome: 'failed',
  detail,
  reason,
  cause: reason,
  stop: HANDOFF_STATUS.BLOCKED,
  ...extra,
});

/**
 * @param {Function} git
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string|null} trimmed stdout, `null` on a non-zero exit.
 */
export function gitLine(git, cwd, args) {
  const res = git(cwd, ...args);
  if (res?.status !== 0) return null;
  return (res.stdout ?? '').toString().trim();
}

/** @param {object} ctx */
export function headSha(ctx) {
  return gitLine(ctx.git, ctx.cwd, ['rev-parse', 'HEAD']);
}

/**
 * A child's env with `AP_AGENTRC_CWD` pinned to the Story worktree and
 * `MANDREL_HANDOFF_STEP` naming the running step, layered last so a stale
 * inherited value cannot win: a gate judges the branch by the branch's own
 * `.agentrc.json`, and a consumer check can key on the step.
 *
 * @param {object} ctx
 * @param {Record<string, string|undefined>} [env] defaults to `ctx.env`.
 * @returns {Record<string, string|undefined>}
 */
function worktreeEnv(ctx, env) {
  return {
    ...(env ?? ctx.env),
    AP_AGENTRC_CWD: ctx.cwd,
    MANDREL_HANDOFF_STEP: ctx.stepName,
  };
}

/**
 * Run one child with its combined output streamed live into the step's
 * evidence log (announced, and recorded in story-progress, before it spawns).
 *
 * @param {object} ctx
 * @param {string} logName
 * @param {string} cmd
 * @param {string[]} args
 * @param {Record<string, string|undefined>} [env] the child's whole env.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ status: number, output: string, evidencePath: string }>}
 */
export async function runLogged(ctx, logName, cmd, args, env, signal) {
  ctx.progress(logName, `${cmd} ${args.join(' ')}`);
  const file = ctx.evidencePathFor(logName);
  ctx.storyProgress.evidence(file);
  return runStreamed({
    ...ctx.stream,
    runCommand: ctx.runCommand,
    progress: ctx.progress,
    cmd,
    args,
    opts: { cwd: ctx.cwd, env: worktreeEnv(ctx, env) },
    file,
    tag: logName,
    signal,
  });
}

const PORCELAIN_STATUS = /^\s*[ MADRCUT?!]{1,2}\s/;

/**
 * @param {Function} git
 * @param {string} cwd
 * @returns {string[]} paths `git status` reports changed.
 */
export function changedPaths(git, cwd) {
  const res = git(cwd, 'status', '--porcelain');
  if (res?.status !== 0) return [];
  // The runner trims stdout, so the first ` M path` line may arrive as
  // `M path`: strip the status code by shape, never by a fixed width.
  return (res.stdout ?? '')
    .toString()
    .split(/\r?\n/)
    .map((line) => line.replace(PORCELAIN_STATUS, '').trim())
    .filter((p) => p.length > 0);
}

/** `ctx` with the stage's `seams` read first; every write lands on `ctx`. */
export function stageView(ctx, seams) {
  return new Proxy(ctx, {
    get: (target, key) =>
      Object.hasOwn(seams, key) ? seams[key] : Reflect.get(target, key),
  });
}
