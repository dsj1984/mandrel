/**
 * The one CI check-state classifier: the merge wait, the recovery probe and
 * the cancelled-run discount read a GitHub state through it, so it means the
 * same to each. Pure.
 */

/** A `Map` so a key like `constructor` cannot hit a prototype member. */
const RAW_TO_OUTCOME = new Map([
  // Still running — the only non-terminal outcome.
  ['', 'pending'],
  ['pending', 'pending'],
  ['queued', 'pending'],
  ['in_progress', 'pending'],
  ['requested', 'pending'],
  ['waiting', 'pending'],
  ['expected', 'pending'],
  ['success', 'success'],
  ['completed', 'success'],
  ['pass', 'success'],
  ['failure', 'failure'],
  ['startup_failure', 'failure'],
  ['error', 'failure'],
  ['fail', 'failure'],
  ['neutral', 'neutral'],
  ['cancelled', 'cancelled'],
  ['cancel', 'cancelled'],
  ['timed_out', 'timed_out'],
  ['action_required', 'action_required'],
  ['stale', 'stale'],
  ['skipped', 'skipped'],
  ['skipping', 'skipped'],
]);

const NON_FAILING_OUTCOMES = new Set(['success', 'neutral', 'skipped']);

/**
 * Unknown → `skipped`, so a new GitHub state cannot wedge a poll loop.
 */
function classifyCheckState(raw) {
  const key = String(raw ?? '')
    .trim()
    .toLowerCase();
  return RAW_TO_OUTCOME.get(key) ?? 'skipped';
}

/**
 * @returns {'pass'|'fail'|'pending'}
 */
export function checkVerdict(outcome) {
  if (outcome === 'pending') return 'pending';
  return NON_FAILING_OUTCOMES.has(outcome) ? 'pass' : 'fail';
}

/**
 * CheckRun (`status`/`conclusion`) or legacy StatusContext (`state`).
 *
 * @param {{ status?: string, conclusion?: string, state?: string }} [check]
 */
export function classifyRollupEntry(check) {
  const conclusion = String(check?.conclusion ?? '').trim();
  if (conclusion) return classifyCheckState(conclusion);
  const status = String(check?.status ?? '').trim();
  if (status && status.toUpperCase() !== 'COMPLETED') return 'pending';
  return classifyCheckState(check?.state ?? status);
}
