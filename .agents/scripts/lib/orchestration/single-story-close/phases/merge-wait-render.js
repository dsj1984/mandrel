/**
 * The merge wait's rendered text: friction comment bodies, remedies, and the
 * per-poll heartbeat line.
 */

import { recoveryOf } from '../../block-class-recovery.js';
import { MERGED_FLIP_FAILED_BLOCK_CLASS } from '../../lifecycle/emit-merge-flip-failed.js';
import {
  ADVISORY_GATE_INCONCLUSIVE_CLASS,
  ADVISORY_GATE_RED_CLASS,
  CHECKS_FAILED_CLASS,
} from '../../merge-poll.js';
import { QUEUE_EJECTED_BLOCK_CLASS } from '../../merge-queue.js';
import { NEXT_COMMANDS } from '../../story-deliver-terminal.js';

/**
 * Advisory-gate remedy: the PR is mergeable (UNSTABLE over a non-required
 * red), so branch protection is not the fault. `inconclusive` never finished
 * and implicates nothing (re-run first); `red` reported a real violation.
 *
 * @param {{ storyId: number, blockClass: string }} args
 * @returns {string}
 */
function advisoryGateRemedy({ storyId, blockClass, redRecord }) {
  const mergeable =
    'GitHub reports this PR **mergeable regardless** ' +
    '(`mergeStateStatus=UNSTABLE`) — the check that blocked is **advisory** ' +
    '(non-required), so there is nothing wrong with branch protection or the ' +
    'required checks. Close refused to let native auto-merge land the PR ' +
    'over the failure, and disarmed it.';
  const act =
    blockClass === ADVISORY_GATE_INCONCLUSIVE_CLASS
      ? 'The job **failed without finishing** and reported no violation, so ' +
        'nothing here says the change is bad. Re-run it — ' +
        '`--rerun-advisory <n>` on this command, or ' +
        '`delivery.ci.rerunAdvisory` — rather than granting the permanent ' +
        'global exemption `delivery.ci.advisoryAllowlist` is. Merging by ' +
        'hand also lands it.'
      : 'The job reported a real violation, so the change **is** implicated. ' +
        'Fix it and push a new head, merge by hand to land over it ' +
        'deliberately, re-run the job (`--rerun-advisory <n>`, or ' +
        '`delivery.ci.rerunAdvisory`) if you believe it flaked, or exempt ' +
        'the job via `delivery.ci.advisoryAllowlist`.';
  return (
    `${mergeable}\n\n${disarmedOn(redRecord)}${act}\n\n` +
    'Then resume the land — once every disarming check reads green on this ' +
    'head, the resume re-arms auto-merge and lands it:\n\n' +
    `\`\`\`bash\n${NEXT_COMMANDS.resumeLand(storyId)}\n\`\`\``
  );
}

/** The disarming checks the advisory digest recorded, as a remedy line. */
function disarmedOn(redRecord) {
  const failures = redRecord?.failures ?? [];
  if (failures.length === 0) return '';
  const named = failures.map((f) => `\`${f.name}\`=${f.outcome}`).join(', ');
  return `**Disarming check(s):** ${named}.\n\n`;
}

/**
 * @param {{ storyId: number, prNumber: number|null, blockClass: string }} args
 * @returns {string}
 */
function unlandedRemedy(args) {
  const remedy = REMEDY_OF_CLASS[args.blockClass];
  if (remedy) return remedy(args);
  const { storyId } = args;
  return (
    `Resolve the underlying condition (branch protection, required checks, ` +
    `or a manual merge), then resume the land:\n\n` +
    `\`\`\`bash\n${NEXT_COMMANDS.resumeLand(storyId)}\n\`\`\``
  );
}

const REMEDY_OF_CLASS = Object.freeze({
  [CHECKS_FAILED_CLASS]: checksFailedRemedy,
  [QUEUE_EJECTED_BLOCK_CLASS]: queueEjectedRemedy,
  [ADVISORY_GATE_INCONCLUSIVE_CLASS]: advisoryGateRemedy,
  [ADVISORY_GATE_RED_CLASS]: advisoryGateRemedy,
});

/**
 * States what the red handling actually did — never claims a disarm or a
 * digest that did not happen — then names both ci-remediation routes.
 *
 * @param {{ storyId: number, prNumber: number|null, redRecord?: object }} args
 * @returns {string}
 */
function checksFailedRemedy({ storyId, prNumber, redRecord }) {
  const disarm = redRecord?.disarm;
  const armLine = disarm?.disarmed
    ? disarm.alreadyUnarmed
      ? 'Auto-merge was already un-armed.'
      : 'Auto-merge was **disarmed**; only a green on a new head SHA, or the one rerun a filed `capacity` / `unreproducible-tier` verdict admits, re-arms it.'
    : `⚠️ Auto-merge could **not** be disarmed (${disarm?.detail ?? 'the red handling did not run'}) — GitHub may still land the PR when the checks read green. Disarm it by hand.`;
  const watch = NEXT_COMMANDS.watchCi(storyId, prNumber);
  return (
    `A required check is **red**. ${armLine}\n\n${digestLineOf(redRecord, watch)}\n\n` +
    `Per \`.agents/rules/ci-remediation.md\`, either fix the failure and push a new commit on ` +
    `\`story-${storyId}\` (re-running the failed job is forbidden), or — when the root cause is ` +
    `outside this delivery — file it:\n\n` +
    `\`\`\`bash\nnode .agents/scripts/file-ci-gap.js --story ${storyId} --pr ${prNumber} ` +
    `--verdict <verdict> --owner <consumer|framework|platform> --evidence "<proof reading>"\n\`\`\`\n\n` +
    `Then watch the checks with:\n\n\`\`\`bash\n${watch}\n\`\`\``
  );
}

function digestLineOf(redRecord, rewrite) {
  return redRecord?.digestPaths
    ? `CI digest (run link + failure signature): \`${redRecord.digestPaths.jsonPath}\`.`
    : `⚠️ No CI digest was written (${redRecord?.digestError ?? 'no Story scope'}); \`${rewrite}\` rewrites it.`;
}

/** The queue run's own failure: fix on the Story branch, hand off again. */
function queueEjectedRemedy({ storyId, prNumber, redRecord }) {
  const run = redRecord?.queueRun ?? {};
  return (
    `The merge queue **ejected** PR #${prNumber}: queue run ${run.url ?? `#${run.id}`} ` +
    `concluded \`${run.conclusion}\` and the entry it was built on did not fail, so the ` +
    `failure is this change's own. Auto-merge was not re-armed.\n\n` +
    `${digestLineOf(redRecord, NEXT_COMMANDS.watchCi(storyId, prNumber))}\n\n` +
    `Fix it on \`story-${storyId}\` in the Story worktree, commit, and re-run the hand-off, ` +
    `which pushes the new head:\n\n` +
    `\`\`\`bash\nnode .agents/scripts/story-handoff.js --story ${storyId} --cwd <worktree>\n\`\`\`\n\n` +
    `Then resume the land:\n\n\`\`\`bash\n${NEXT_COMMANDS.resumeLand(storyId)}\n\`\`\``
  );
}

export function formatUnlandedFriction({
  storyId,
  prNumber,
  prUrl,
  blockClass,
  reason,
  elapsedSeconds,
  redRecord,
}) {
  const prLabel =
    Number.isInteger(prNumber) && prNumber > 0
      ? `PR #${prNumber}${prUrl ? ` (${prUrl})` : ''}`
      : (prUrl ?? 'the PR');
  const remedy = unlandedRemedy({ storyId, prNumber, blockClass, redRecord });
  return (
    `### close-and-land: merge did not land\n\n` +
    `Story #${storyId}: the close polled ${prLabel} for merge confirmation and ` +
    `gave up after ${elapsedSeconds}s without observing a confirmed merge.\n\n` +
    `**Block class:** \`${blockClass}\`\n\n` +
    `**Reason:** ${reason}\n\n` +
    `${recoveryLine(blockClass)}\n\n${remedy}`
  );
}

/** Agent-class blocks stay `agent::closing`: the session owns the fix. */
function recoveryLine(blockClass) {
  return recoveryOf(blockClass) === 'agent'
    ? 'Story stays at `agent::closing` — the delivering session fixes and resumes it (recovery: agent).'
    : 'Story transitioned to `agent::blocked` — an operator must act (recovery: operator).';
}

/** Friction for a merge that landed but whose `agent::done` write failed. */
export function formatFlipFailedFriction({
  storyId,
  prNumber,
  prUrl,
  reason,
  elapsedSeconds,
}) {
  const prLabel =
    Number.isInteger(prNumber) && prNumber > 0
      ? `PR #${prNumber}${prUrl ? ` (${prUrl})` : ''}`
      : (prUrl ?? 'the PR');
  return (
    `### merge landed; the agent::done flip failed\n\n` +
    `Story #${storyId}: ${prLabel} **merged successfully** after ${elapsedSeconds}s, ` +
    `but the \`agent::closing\` → \`agent::done\` label write failed. The code is ` +
    `on the base branch — this is a label-write fault, not a merge fault, so ` +
    `there is nothing to diagnose about branch protection or required checks.\n\n` +
    `**Block class:** \`${MERGED_FLIP_FAILED_BLOCK_CLASS}\`\n\n` +
    `**Reason:** ${reason}\n\n` +
    `Story transitioned to \`agent::blocked\` so the merged-but-mislabelled ` +
    `state is explicit rather than silently resting at \`agent::closing\`.\n\n` +
    `**Remedy:** re-run the merge confirmation — it is idempotent and flips ` +
    `the label from the already-merged PR:\n\n` +
    `\`\`\`bash\n${NEXT_COMMANDS.confirmMerge(storyId)}\n\`\`\``
  );
}

/** `{ name, outcome, runId? }` of a red rollup run, as the CI digest records it. */
export function failureOfRun(run) {
  return {
    name: run?.name ?? 'unknown',
    outcome: String(run?.conclusion ?? 'failure').toLowerCase(),
    ...runIdField(run),
  };
}

/** `{ runId }` when the rollup run carries one, else nothing. */
function runIdField(run) {
  return run?.runId ? { runId: run.runId } : {};
}

/** `policy-impact=failure, …` — the checks a block names. */
export function describeFailures(failures) {
  return failures.map((f) => `${f.name}=${f.outcome}`).join(', ');
}

export function pollHeartbeat({ polls, prNumber, probe, waitBudget }) {
  return (
    `⏱  poll ${polls}: PR #${prNumber} state=${probe.state ?? 'unknown'} ` +
    `checks=${probe.checksStatus ?? 'unknown'} ` +
    `mergeState=${probe.mergeStateStatus ?? 'unknown'} ` +
    `(${waitBudget.waitedSeconds}s of ${waitBudget.maxWaitSeconds}s this invocation; ` +
    `${waitBudget.cumulativeSeconds}s of ${waitBudget.maxBudgetSeconds}s cumulative)` +
    (probe.error ? ` — probe error: ${probe.error}` : '')
  );
}
