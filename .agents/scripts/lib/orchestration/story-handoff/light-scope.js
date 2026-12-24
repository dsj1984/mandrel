/** The light-scope check: a receipt Story's committed diff must have stayed small. */

import { resolveBackstopOutcome } from '../light-backstop.js';
import { blocked, fixRequired } from './shared.js';

/**
 * The precheck half: `null` for a planned Story or a diff within the limits.
 * A refusal has already pushed the branch and recorded the measured size; the
 * caller flips the label and posts the comment.
 *
 * @param {{ emitFriction: Function }} io
 * @returns {Promise<import('./shared.js').StepResult|null>}
 */
export async function lightScopeStop(ctx, { emitFriction }) {
  if (!ctx.contract.light) return null;
  const { result, nextCommand, preservation } = await resolveBackstopOutcome({
    storyId: ctx.storyId,
    baseBranch: ctx.baseBranch,
    cwd: ctx.cwd,
    config: ctx.config,
    gitFn: ctx.git,
    emitFn: emitFriction,
  });
  if (!result.blocked) return null;
  const reasons = result.reasons.join('; ');
  if (nextCommand === null) {
    return fixRequired(
      'precheck',
      `${reasons} — commit the implementation on ${ctx.branch}, then re-run`,
      { cause: 'precheck' },
    );
  }
  return blocked(
    'precheck',
    'light-scope',
    `${reasons}; ${preservation.detail}`,
    { nextCommand },
  );
}
