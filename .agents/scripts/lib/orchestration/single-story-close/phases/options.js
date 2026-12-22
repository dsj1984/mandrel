import path from 'node:path';
import {
  parseMergeWatchMode,
  parseOverrideReviewBlock,
  parseSprintArgs,
} from '../../../cli-args.js';
import { getDeliveryRouting } from '../../../config/delivery-routing.js';
import { PROJECT_ROOT } from '../../../project-root.js';
import { isOperatorMergeReason } from './auto-merge.js';

/**
 * Param beats parsed arg; `undefined` lets each caller apply its own default.
 * (A helper, since each `??` counts toward cyclomatic complexity.)
 *
 * @template T
 * @param {T|undefined} paramValue
 * @param {T|undefined} parsedValue
 * @returns {T|undefined}
 */
function resolveFlag(paramValue, parsedValue) {
  return paramValue ?? parsedValue;
}

function booleanFlag(paramValue, parsedValue) {
  return !!resolveFlag(paramValue, parsedValue);
}

/**
 * Junk reads as absent (so the config default applies), never coerced.
 */
function intAtLeast(value, min) {
  return Number.isInteger(value) && value >= min ? value : undefined;
}

/**
 * Precedence: `--no-wait-merge`; then an un-armed PR (operator owns the
 * merge — not even `--wait-merge` can land it); then `--wait-merge`; then
 * `delivery.routing.closeAndLand`.
 *
 * @param {{
 *   waitForMergeExplicit?: boolean,
 *   noWaitForMerge?: boolean,
 *   config?: object|null,
 *   autoMergeReason?: string|null,
 * }} args
 * @returns {{ waitForMerge: boolean, reason: 'opt-out-flag'|'operator-merge'|'explicit-flag'|'config-close-and-land' }}
 */
export function resolveWaitForMerge({
  waitForMergeExplicit,
  noWaitForMerge = false,
  config = null,
  autoMergeReason = null,
} = {}) {
  if (noWaitForMerge) {
    return { waitForMerge: false, reason: 'opt-out-flag' };
  }
  if (isOperatorMergeReason(autoMergeReason)) {
    return { waitForMerge: false, reason: 'operator-merge' };
  }
  if (typeof waitForMergeExplicit === 'boolean') {
    return { waitForMerge: waitForMergeExplicit, reason: 'explicit-flag' };
  }
  return {
    waitForMerge: getDeliveryRouting(config).closeAndLand,
    reason: 'config-close-and-land',
  };
}

/** Close's `--help` flag rows, and so the only flags its argv may carry. */
export const CLOSE_FLAGS = Object.freeze([
  ['--story <id>', 'GitHub issue number of the Story (required).'],
  [
    '--cwd <main-repo>',
    'Main-repo checkout to run from (default: project root).',
  ],
  ['--skip-validation', 'Skip the close-validation gate chain.'],
  ['--skip-sync', 'Skip the base-branch sync phase.'],
  ['--no-auto-merge', 'Open the PR without arming native auto-merge.'],
  ['--wait-merge', 'Force the in-close merge wait.'],
  [
    '--no-wait-merge',
    'The operator lands it: open the PR, arm no auto-merge, do not wait.',
  ],
  ['--max-wait-seconds <n>', 'Per-invocation merge-wait bound.'],
  [
    '--rerun-advisory <n>',
    'How many times this close may re-run a failed ADVISORY (non-required) workflow run before blocking on it. Overrides `delivery.ci.rerunAdvisory` for one invocation; BOTH default to 0, so close spends no CI minutes and issues no GitHub mutation on an advisory red unless you ask. At n > 0 the failed run(s) are re-run within that allowance and the merge wait keeps polling inside its existing budget, landing or blocking on the re-run verdict.',
  ],
  [
    '--merge-watch-mode <sync|async>',
    'Override delivery.mergeWatch.mode for this invocation only. `async` caps the merge wait to a short probe window and returns the resumable `pending` terminal instead of holding the foreground slot — pass it on every close of a multi-Story run. An invalid value exits non-zero before any phase runs.',
  ],
  [
    '--override-review-block <reason>',
    // Must not spell the merge CLI invocation: `check-lifecycle-lint.js`
    // forbids that literal outside `phases/auto-merge.js`.
    'Land despite a Story-scope code-review CRITICAL blocker you have reviewed and judged wrong. The reason is mandatory (≥12 chars) and is recorded on the Story, on the PR, and as a `review-block-overridden` friction signal; the terminal envelope reports `gates.codeReview: "overridden"`. Use this instead of merging the PR by hand with the GitHub CLI — a hand-merge bypasses the gate with no override record, and the land then records it as unreviewed or as a merged CRITICAL.',
  ],
  [
    '--worker-tokens <n>',
    'The story-worker’s host-reported total tokens, recorded in the close result’s `telemetry.workerTokens`. Best-effort: an absent or non-integer value records null with a warning and never changes the status or exit code.',
  ],
  [
    '--worker-model <model>',
    'The dispatched story-worker’s resolved model, recorded in the close result’s `telemetry.workerModel` beside `workerTokens`. deliver-run renders it on every worker-dispatched close (a multi-Story run); an inline close omits it and records null. Best-effort: an invalid value records null with a warning and never changes the status or exit code.',
  ],
]);

const ADVERTISED = CLOSE_FLAGS.map(([row]) => row.split(' ')[0]);

/**
 * The story-worker figures close records in its telemetry. Raw: validated
 * best-effort by the runner, never thrown on.
 *
 * @param {{ workerTokens?: unknown, workerModel?: unknown }} parsed
 * @returns {{ workerTokens: unknown, workerModel: unknown }}
 */
function workerFlags(tokensParam, modelParam, parsed) {
  return {
    workerTokens: resolveFlag(tokensParam, parsed.workerTokens),
    workerModel: resolveFlag(modelParam, parsed.workerModel),
  };
}

/**
 * Returns raw wait-for-merge intent; the runner resolves it after the arm.
 *
 * @param {{ storyIdParam, cwdParam, skipValidationParam, skipSyncParam, noAutoMergeParam, waitForMergeParam, noWaitForMergeParam, maxWaitSecondsParam, mergeWatchModeParam, rerunAdvisoryParam, overrideReviewBlockParam, workerTokensParam, workerModelParam }} raw
 * @returns {{ storyId, cwd, skipValidation, skipSync, noAutoMerge, waitForMergeExplicit, noWaitForMerge, maxWaitSeconds, mergeWatchMode, rerunAdvisory, overrideReviewBlock, workerTokens, workerModel }}
 */
export function parseCloseOptions({
  storyIdParam,
  cwdParam,
  skipValidationParam,
  skipSyncParam,
  noAutoMergeParam,
  waitForMergeParam,
  noWaitForMergeParam,
  maxWaitSecondsParam,
  mergeWatchModeParam,
  rerunAdvisoryParam,
  overrideReviewBlockParam,
  workerTokensParam,
  workerModelParam,
}) {
  // An injecting caller never reads argv: the host's flags are not its business.
  const parsed =
    storyIdParam === undefined
      ? parseSprintArgs(process.argv, { advertised: ADVERTISED })
      : {};
  // Undefined when unsupplied, so the closeAndLand default applies.
  const waitForMergeExplicit = resolveFlag(
    waitForMergeParam,
    parsed.waitForMerge,
  );
  const maxWaitSeconds = resolveFlag(
    maxWaitSecondsParam,
    parsed.maxWaitSeconds,
  );
  const rerunAdvisory = resolveFlag(rerunAdvisoryParam, parsed.rerunAdvisory);
  return {
    storyId: resolveFlag(storyIdParam, parsed.storyId),
    cwd: path.resolve(cwdParam ?? parsed.cwd ?? PROJECT_ROOT),
    // Unsupplied values stay `undefined` so config defaults apply; 0 is a
    // typo for a wait but a meaningful rerun allowance.
    maxWaitSeconds: intAtLeast(maxWaitSeconds, 1),
    mergeWatchMode: parseMergeWatchMode(
      resolveFlag(mergeWatchModeParam, parsed.mergeWatchMode),
    ),
    rerunAdvisory: intAtLeast(rerunAdvisory, 0),
    skipValidation: booleanFlag(skipValidationParam, parsed.skipValidation),
    skipSync: booleanFlag(skipSyncParam, parsed.skipSync),
    noAutoMerge: booleanFlag(noAutoMergeParam, parsed.noAutoMerge),
    waitForMergeExplicit:
      typeof waitForMergeExplicit === 'boolean'
        ? waitForMergeExplicit
        : undefined,
    noWaitForMerge: booleanFlag(noWaitForMergeParam, parsed.noWaitForMerge),
    // Both doors validate, so neither can arm a reasonless override.
    overrideReviewBlock: parseOverrideReviewBlock(
      resolveFlag(overrideReviewBlockParam, parsed.overrideReviewBlock),
    ),
    ...workerFlags(workerTokensParam, workerModelParam, parsed),
  };
}
