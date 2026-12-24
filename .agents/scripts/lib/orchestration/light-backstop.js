/**
 * lib/orchestration/light-backstop.js — the light path's diff backstop: the
 * actual diff, not the prompt, is the real scope signal. Files come from the
 * canonical `computeChangeSet`, line counts from numstat; both read committed
 * state.
 */

import { resolveCaptureBaseRef } from '../changed-files.js';
import { gitSpawn } from '../git-utils.js';
import { computeChangeSet } from './change-set.js';
import { readNumstatRows, summarizeDiffMagnitude } from './diff-magnitude.js';
import { preserveRefusedWork, recordDiffRefusal } from './light-escalation.js';
import {
  checkLightDiffBackstop,
  LIGHT_REFUSAL_CLASSES,
} from './light-suitability.js';

/**
 * `baseRef` defaults to `origin/<baseBranch>`, the base handoff merges in.
 *
 * @param {{
 *   storyId: number,
 *   baseRef?: string,
 *   baseBranch?: string,
 *   cwd?: string,
 *   computeFn?: typeof computeChangeSet,
 *   readRowsFn?: typeof readNumstatRows,
 *   gitFn?: typeof gitSpawn,
 *   injectedRules?: object,
 * }} args
 * @returns {ReturnType<typeof checkLightDiffBackstop>}
 */
function runDiffBackstop({
  storyId,
  baseBranch = 'main',
  cwd = process.cwd(),
  gitFn = gitSpawn,
  baseRef = resolveCaptureBaseRef({ baseBranch, cwd, gitSpawnFn: gitFn }).ref,
  computeFn = computeChangeSet,
  readRowsFn = readNumstatRows,
  injectedRules,
} = {}) {
  const refs = { baseRef, headRef: `story-${storyId}`, cwd, gitSpawnFn: gitFn };
  const { files } = computeFn(refs);
  return checkLightDiffBackstop({
    changedFiles: files,
    magnitude: summarizeDiffMagnitude({
      changedFiles: files,
      rows: readRowsFn(refs),
    }),
    injectedRules,
  });
}

/**
 * Resolve the backstop into its verdict and, for a refused scope, the command
 * that owns the work next. A refusal first preserves the finished work on
 * `origin`, then is recorded as friction. A branch with nothing committed is
 * blocked too, but it is no refusal: nothing is pushed or recorded.
 *
 * @param {{
 *   storyId: number,
 *   config?: object,
 *   emitFn?: Function,
 *   preserveFn?: typeof preserveRefusedWork,
 * }} args Further keys forward to the backstop run.
 * @returns {Promise<{
 *   result: ReturnType<typeof checkLightDiffBackstop>,
 *   nextCommand: string|null,
 *   preservation: ReturnType<typeof preserveRefusedWork>|null,
 * }>}
 */
export async function resolveBackstopOutcome({
  storyId,
  config,
  emitFn,
  preserveFn = preserveRefusedWork,
  ...seams
} = {}) {
  const result = runDiffBackstop({ storyId, ...seams });
  if (
    !result.blocked ||
    result.refusalClass === LIGHT_REFUSAL_CLASSES.NOTHING_COMMITTED
  ) {
    return { result, nextCommand: null, preservation: null };
  }
  const { cwd, gitFn } = seams;
  const preservation = preserveFn({ storyId, cwd, gitFn });
  await recordDiffRefusal({ storyId, result, preservation, config, emitFn });
  return { result, nextCommand: `/mandrel-plan ${storyId}`, preservation };
}
