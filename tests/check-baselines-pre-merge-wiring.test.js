// The unsplit `check-baselines`
// name survives for the empty / unresolvable kind set. The chain-membership
// and `BASELINE_REF` contracts below bind whichever names the config
// registers, so they are asserted against `BASELINES_GATE_NAMES` rather than
// a literal.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BASELINES_GATE_NAMES,
  buildDefaultGates,
} from '../.agents/scripts/lib/close-validation/gates.js';
import {
  baselineComparePreflight,
  postCaptureGates,
} from '../.agents/scripts/lib/orchestration/handoff-gates.js';

describe('pre-merge gate chain — Task #1917 contract', () => {
  it('buildDefaultGates includes the unified check-baselines gate', () => {
    const gates = buildDefaultGates({
      config: { delivery: { quality: { gates: { crap: { enabled: true } } } } },
    });
    const names = gates.map((g) => g.name);
    // `crap` is coverage-consuming, so this config registers exactly the
    // serial half of the split pair.
    assert.ok(
      names.includes(BASELINES_GATE_NAMES.coverage),
      `expected a baselines gate in the chain; got ${names.join(', ')}`,
    );
  });

  it('per-kind in-process regression gates are absent (Story #2210 retirement)', () => {
    const gates = buildDefaultGates({
      config: { delivery: { quality: { gates: { crap: { enabled: true } } } } },
    });
    const names = gates.map((g) => g.name);
    for (const kind of [
      'check-maintainability',
      'check-crap',
      'check-mutation',
    ]) {
      assert.ok(
        !names.includes(kind),
        `retired per-kind gate \`${kind}\` must not appear in the chain; got: ${names.join(', ')}`,
      );
    }
  });

  it('check-baselines invokes the new CLI', () => {
    // No config → no enabled kinds → the unsplit fallback entry.
    const gates = buildDefaultGates({});
    const gate = gates.find((g) => g.name === BASELINES_GATE_NAMES.single);
    assert.ok(gate);
    assert.equal(gate.cmd, 'node');
    assert.deepEqual(gate.args, [
      '.agents/scripts/check-baselines.js',
      '--format',
      'text',
    ]);
  });
});

describe('check-baselines epic baseRef threading — Story #3890', () => {
  it('pins BASELINE_REF to origin/<baseBranch> when an epic branch is supplied', () => {
    const gates = buildDefaultGates({ baseBranch: 'epic/3865' });
    const gate = gates.find((g) => g.name === BASELINES_GATE_NAMES.single);
    assert.ok(gate);
    assert.deepEqual(
      gate.env,
      { BASELINE_REF: 'origin/epic/3865' },
      'the unified baselines gate must compare against the epic integration branch',
    );
  });

  it('pins BASELINE_REF to origin/<baseBranch> for the standalone path', () => {
    const gates = buildDefaultGates({ baseBranch: 'main' });
    const gate = gates.find((g) => g.name === BASELINES_GATE_NAMES.single);
    assert.ok(gate);
    assert.deepEqual(gate.env, { BASELINE_REF: 'origin/main' });
  });

  it('omits the env overlay entirely when no integration branch is supplied', () => {
    const gate = buildDefaultGates({}).find(
      (g) => g.name === BASELINES_GATE_NAMES.single,
    );
    assert.ok(gate);
    assert.ok(
      !('env' in gate),
      'no epic branch → no BASELINE_REF overlay → gate keeps default/consumer-config base',
    );
  });
});

describe('baselines fail-fast ordering — Story #5172', () => {
  const splitConfig = {
    delivery: {
      quality: {
        gates: {
          mutation: { enabled: true },
          duplication: { enabled: true },
          coverage: { enabled: true },
          crap: { enabled: true },
        },
      },
    },
  };
  /** The handoff's context over that config, with nothing proved yet. */
  const ctx = () => ({
    cwd: '/work',
    config: splitConfig,
    baseBranch: 'epic/4242',
    depositor: 'coverage-capture',
    scripts: { 'test:coverage': 'c8 node --test' },
    presentBaselines: ['mutation', 'duplication', 'coverage', 'crap'],
    getChangedFilesFn: () => null,
    digests: null,
    state: { results: {} },
  });

  it('compares at preflight what needs no coverage, ahead of the capture', () => {
    const [compare, ...others] = baselineComparePreflight(ctx());
    assert.deepEqual(others, []);
    assert.equal(compare.key, BASELINES_GATE_NAMES.independent);
    assert.ok(compare.args.includes('mutation,duplication'));
    assert.deepEqual(compare.env, { BASELINE_REF: 'origin/epic/4242' });
  });

  it('scores behind the capture only what reads its artifact', () => {
    const gates = postCaptureGates(ctx());
    assert.deepEqual(
      gates.map((g) => g.name),
      ['quality-preview-crap', BASELINES_GATE_NAMES.coverage],
    );
    assert.deepEqual(gates[1].env, { BASELINE_REF: 'origin/epic/4242' });
    assert.equal(process.env.BASELINE_REF, undefined, 'no overlay leaks');
  });
});
