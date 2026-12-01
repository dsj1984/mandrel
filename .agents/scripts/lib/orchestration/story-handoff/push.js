/** The push stage: push the Story branch and confirm the remote ref equals HEAD. */

import { remoteBranchSha } from '../../git-branch-lifecycle.js';
import { retryTransient } from '../../util/retry-transient.js';
import { blocked, fixRequired, ran, runLogged, skipped } from './shared.js';

// GitHub's ruleset engine failing mid-evaluation; it prints a `[remote
// rejected]` line too, so it must match first.
const RULESET_EVAL_FAILED = /fatal error in commit_refs_rules/i;

const REMOTE_REJECTED =
  /\[remote rejected\]|permission to \S+ denied|returned error: 403/i;

const REF_BEHIND = /\[rejected\].*\((non-fast-forward|fetch first)\)/;

const REMOTE_UNREACHABLE =
  /could not resolve host|unable to access|could not read from remote|connection (refused|timed out|reset)|network is unreachable/i;

const PUSH_FAILURES = [
  [RULESET_EVAL_FAILED, 'ruleset-eval-failed'],
  [REMOTE_REJECTED, 'push-rejected'],
  [REMOTE_UNREACHABLE, 'remote-unreachable'],
  [REF_BEHIND, 'ref-behind'],
];

// shortcut: a fixed stride of 3 first-parent commits per push step; make it
// configurable once a stepped push still ends `ruleset-eval-failed`.
const PUSH_STRIDE = 3;

/**
 * A push the remote refused or could not be reached is blocked; a branch
 * behind its remote, a ruleset-evaluation failure or a failing `pre-push`
 * hook is the worker's to fix.
 *
 * @param {string} output
 * @returns {'ruleset-eval-failed'|'push-rejected'|'remote-unreachable'|'ref-behind'|null}
 */
function classifyPushFailure(output) {
  for (const [pattern, reason] of PUSH_FAILURES) {
    if (pattern.test(output)) return reason;
  }
  return null;
}

/** @param {object} ctx @param {object} evidence @returns {StepResult} */
function refBehind(ctx, evidence) {
  return fixRequired(
    'push',
    `origin/${ctx.branch} has commits HEAD lacks — git fetch origin ${ctx.branch}, git merge origin/${ctx.branch}, re-run`,
    { ...evidence, cause: 'ref-behind' },
  );
}

/** @param {object} ctx @param {string} sha */
const refPush = (ctx, sha) => [
  'push',
  'origin',
  `${sha}:refs/heads/${ctx.branch}`,
];

/** @param {object} ctx @param {string[]} range @param {object} evidence */
function rulesetFailure(ctx, range, evidence) {
  const shas = range.length > 0 ? range : ['<sha>'];
  const recipe = shas.map((sha) => `git ${refPush(ctx, sha).join(' ')}`);
  return fixRequired(
    'push',
    `GitHub ruleset evaluation failed (commit_refs_rules) even when stepped — push each first-parent commit oldest first: ${recipe.join('; ')}; then re-run`,
    { ...evidence, reason: 'ruleset-eval-failed' },
  );
}

/**
 * Every PUSH_STRIDE-th commit of the range before HEAD (each one in a short
 * range).
 *
 * @param {string[]} range
 * @returns {string[]}
 */
function stepTargets(range) {
  const last = range.length - 1;
  return range.filter(
    (_, i) => i < last && (last < PUSH_STRIDE || (i + 1) % PUSH_STRIDE === 0),
  );
}

const FIXABLE_PUSH = Object.freeze({
  'ref-behind': (ctx, evidence) => refBehind(ctx, evidence),
  'ruleset-eval-failed': (ctx, ev, range) => rulesetFailure(ctx, range, ev),
});

/**
 * @param {object} ctx
 * @param {{ output: string, evidencePath: string|null }} push
 * @param {string[]} [range] first-parent commits, oldest first.
 * @returns {StepResult}
 */
function pushFailure(ctx, push, range = []) {
  const reason = classifyPushFailure(push.output);
  const evidence = { evidencePath: push.evidencePath };
  const fixable = FIXABLE_PUSH[reason];
  if (fixable) return fixable(ctx, evidence, range);
  return reason
    ? blocked('push', reason, `git push failed (${reason})`, evidence)
    : fixRequired(
        'push',
        'git push failed locally (a pre-push hook?) — fix the cause with a NEW commit, re-run',
        { ...evidence, cause: 'push-hook' },
      );
}

/**
 * HEAD's first-parent commits, oldest first, on neither the base nor the
 * remote Story branch tip.
 *
 * @param {object} ctx
 * @param {string|null} tip
 * @returns {string[]}
 */
function firstParentRange(ctx, tip) {
  const res = ctx.git(
    ctx.cwd,
    'rev-list',
    '--first-parent',
    '--reverse',
    'HEAD',
    `^origin/${ctx.baseBranch}`,
    ...(tip ? [`^${tip}`] : []),
  );
  if (res?.status !== 0) return [];
  return `${res.stdout ?? ''}`.split(/\s+/).filter(Boolean);
}

/**
 * Retry a ruleset-evaluation failure as a stepped push: the step targets,
 * then the branch itself.
 *
 * @param {object} ctx
 * @param {string|null} tip the remote Story branch sha before the push.
 * @param {{ evidencePath: string|null }} first the failed first push.
 * @returns {Promise<{ failure: StepResult }|{ evidencePath: string, how: string }>}
 */
async function steppedPush(ctx, tip, first) {
  if (
    tip &&
    ctx.git(ctx.cwd, 'merge-base', '--is-ancestor', tip, 'HEAD')?.status !== 0
  ) {
    return { failure: refBehind(ctx, { evidencePath: first.evidencePath }) };
  }
  const range = firstParentRange(ctx, tip);
  const pushes = [
    ...stepTargets(range).map((sha) => refPush(ctx, sha)),
    ['push', '-u', 'origin', ctx.branch],
  ];
  let push;
  for (const [i, args] of pushes.entries()) {
    push = await runLogged(ctx, `push-step-${i + 1}`, 'git', args);
    if (push.status !== 0) return { failure: pushFailure(ctx, push, range) };
  }
  return {
    evidencePath: push.evidencePath,
    how: ` in a stepped push of ${pushes.length} step(s) after a ruleset-evaluation failure`,
  };
}

/** The branch push, retried stepped on a ruleset-evaluation failure. */
async function pushOrStep(ctx, tip) {
  const args = ['push', '-u', 'origin', ctx.branch];
  const push = await runLogged(ctx, 'push', 'git', args);
  if (push.status === 0) return { evidencePath: push.evidencePath, how: '' };
  if (classifyPushFailure(push.output) !== 'ruleset-eval-failed') {
    return { failure: pushFailure(ctx, push) };
  }
  return steppedPush(ctx, tip, push);
}

/** Origin's tip for the Story branch, a transport-class failure retried. */
function readRemoteTip(ctx) {
  return retryTransient(() => remoteBranchSha(ctx.cwd, ctx.branch, ctx.git), {
    failureOf: (read) => (read.reachable ? null : read.detail),
    sleepFn: ctx.retrySleep,
  });
}

/** @param {object} ctx @returns {Promise<StepResult>} */
export async function stepPush(ctx) {
  const name = 'push';
  const before = await readRemoteTip(ctx);
  if (!before.reachable) {
    return blocked(name, 'remote-unreachable', before.detail);
  }
  if (before.sha === ctx.head) {
    return skipped(name, `origin/${ctx.branch} already at HEAD`);
  }
  const push = await pushOrStep(ctx, before.sha);
  if (push.failure) return push.failure;
  const after = await readRemoteTip(ctx);
  if (!after.reachable) {
    // The push may have landed; the re-run's already-at-HEAD check confirms it.
    return fixRequired(
      name,
      `pushed, but origin/${ctx.branch} could not be read back (${after.detail || 'no detail'}) — re-run`,
      { evidencePath: push.evidencePath, cause: 'other' },
    );
  }
  if (after.sha !== ctx.head) {
    return blocked(
      name,
      'push-unconfirmed',
      `origin/${ctx.branch} reads ${after.sha ?? 'nothing'} after the push, not HEAD ${ctx.head}`,
      { evidencePath: push.evidencePath },
    );
  }
  const detail = `pushed ${ctx.branch} → ${ctx.head.slice(0, 12)}${push.how}`;
  return ran(name, detail, { evidencePath: push.evidencePath });
}
