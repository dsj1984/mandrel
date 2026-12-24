/**
 * What close's in-process handoff returns, for tests of the phases around it.
 * The real one is covered by `tests/scripts/story-handoff.test.js`.
 */

const READY_GATES = Object.freeze({
  typecheck: 'passed',
  lint: 'passed',
  'coverage-capture': 'passed',
  format: 'passed',
});

/** A `ready` envelope; `overrides` win. */
export const readyEnvelope = (overrides = {}) => ({
  kind: 'story-handoff',
  status: 'ready',
  headSha: 'a'.repeat(40),
  depositor: 'coverage-capture',
  steps: [{ name: 'credited-run', outcome: 'ran', detail: '', spawns: [] }],
  gates: { ...READY_GATES },
  lockWait: null,
  suiteTimings: null,
  ...overrides,
});

/** An envelope stopped at `step`, whose fields the caller names. */
export const stoppedEnvelope = (step, overrides = {}) => ({
  ...readyEnvelope(),
  status: 'fix-required',
  gates: undefined,
  failedStep: step.name,
  steps: [{ outcome: 'failed', detail: '', ...step }],
  ...overrides,
});

/**
 * An `injectedRunHandoff` that settles `envelope`, recording what close handed
 * it in `calls`.
 *
 * @param {object|(() => object|Promise<object>)} [envelope]
 */
export function fakeHandoff(envelope = readyEnvelope()) {
  const calls = [];
  const run = async (input) => {
    calls.push(input);
    const settled =
      typeof envelope === 'function' ? await envelope(input) : envelope;
    return { envelope: settled, exitCode: 0 };
  };
  return Object.assign(run, { calls });
}
