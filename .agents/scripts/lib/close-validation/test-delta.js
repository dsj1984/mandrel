/**
 * test-delta.js — the changed-tests command, as the skip-branch `test` run and
 * the handoff's changed-tests guard spawn it.
 */

/**
 * `project.commands.testChanged`: absent or `null` is disabled with no argv —
 * it has no default. The schema guards it like every other command.
 */
export function resolveTestChangedCommand(config) {
  const raw = config?.project?.commands?.testChanged?.trim() || null;
  const [cmd, ...args] = raw ? raw.split(/\s+/) : [];
  return { cmd, args, raw, disabled: raw === null };
}

const CHANGED_SINCE_TOKEN = '$MANDREL_CHANGED_SINCE';

/**
 * `testChanged` keyed on `since`: no shell runs it, so the token is
 * substituted here and the sha is also handed over in the env.
 *
 * @param {{ cmd: string, args: string[] }} testChanged @param {string} since
 */
export function substituteChangedSince({ cmd, args }, since) {
  return {
    cmd,
    args: args.map((a) => (a === CHANGED_SINCE_TOKEN ? since : a)),
    env: { MANDREL_CHANGED_SINCE: since },
  };
}

export const NO_TEST_CHANGED = 'no `project.commands.testChanged`';
