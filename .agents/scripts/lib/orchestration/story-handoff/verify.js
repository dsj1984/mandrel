/** The verify stage: the Story's scoped `verify[]` entries, run in the worktree. */

import { extractFailureRows, joinFailureRows } from '../../failure-rows.js';
import { runStreamed } from '../evidence-stream.js';
import { readVerifyWaivers } from '../story-contract.js';
import {
  classifyVerifyEntries,
  runScopedVerifyEntry,
  VERIFY_RUN_TIMEOUT_MS,
  verifyInvocation,
} from '../verify-credit.js';
import { recordResult, resultOf } from './results.js';
import {
  creditSkip,
  fixRequired,
  MAX_OFFENDING_LINES,
  ran,
  worktreeEnv,
} from './shared.js';

const NAME = 'verify';

/** One entry through the shared runner; its output is the evidence log. */
async function runEntry(ctx, command, index) {
  const file = ctx.evidencePathFor(`${NAME}-${index + 1}`);
  let output = '';
  const spawnImpl = async (line, cwd) => {
    const { cmd, args, opts } = verifyInvocation(line, worktreeEnv(ctx));
    ctx.progress(NAME, line);
    ctx.storyProgress.evidence(file);
    const run = await runStreamed({
      ...ctx.stream,
      timeoutMs: VERIFY_RUN_TIMEOUT_MS,
      runCommand: ctx.runCommand,
      progress: ctx.progress,
      cmd,
      args,
      opts: { ...opts, cwd },
      file,
      tag: NAME,
    });
    output = run.output;
    return run.status;
  };
  const result = await runScopedVerifyEntry(
    command,
    { cwd: ctx.cwd },
    { spawnImpl },
  );
  return { ...result, output, file };
}

function findingOf({ command, exitCode, deadPaths, output, file }) {
  if (deadPaths.length > 0) {
    return {
      check: NAME,
      detail: `\`${command}\` selects no test file at ${deadPaths.join(', ')}`,
    };
  }
  const rows = extractFailureRows(output, { max: MAX_OFFENDING_LINES });
  const quoted =
    rows.length > 0 ? `: ${joinFailureRows(rows, rows.dropped)}` : '';
  return {
    check: NAME,
    detail: `\`${command}\` exited ${exitCode}${quoted}`,
    evidencePath: file,
  };
}

/**
 * A full-suite entry is the credited run's and a `manual:` one is nobody's.
 * Every entry runs even after a failure, so one stop names them all.
 */
export async function stepVerify(ctx) {
  const { scoped } = classifyVerifyEntries(ctx.contract.verify);
  if (scoped.length === 0) return [];
  ctx.verifyWaivers = readVerifyWaivers({
    cwd: ctx.cwd,
    base: `origin/${ctx.baseBranch}`,
    head: ctx.head,
    entries: scoped,
    git: ctx.git,
  });
  const waived = new Set(ctx.verifyWaivers.map((w) => w.command));
  const commands = scoped.filter((command) => !waived.has(command));
  // One result for the set: `commands` says which entries it covers.
  const passed = resultOf(ctx, NAME, NAME);
  if (passed && commands.every((c) => passed.commands.includes(c))) {
    return creditSkip(NAME, 'verify[] already passed over this content');
  }
  const findings = [];
  for (const [index, command] of commands.entries()) {
    const result = await runEntry(ctx, command, index);
    if (result.outcome !== 'pass') findings.push(findingOf(result));
  }
  if (findings.length > 0) {
    return fixRequired(
      NAME,
      [
        ...findings.map((f) => f.detail),
        'fix and commit, then re-run; an entry that cannot pass for a reason outside this change is waived with a `Verify-waiver: <command> — <reason>` line in a branch commit',
      ].join('\n'),
      { cause: NAME, evidencePath: findings[0].evidencePath, findings },
    );
  }
  recordResult(ctx, NAME, NAME, { commands });
  return ran(NAME, `${commands.length} passed, ${waived.size} waived`);
}
