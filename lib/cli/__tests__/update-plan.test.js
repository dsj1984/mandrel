/**
 * Tier: unit (testing-standards § Unit). The function is pure — no network,
 * filesystem, child-process, or time source is touched.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planUpdate } from '../update.js';

const FULL_UPGRADE_LABELS = ['npm-update', 'runSync', 'doctor'];

const DRIFT_HEAL_LABELS = ['runSync'];

const syncFailMessage = (binary) =>
  `mandrel update: \`mandrel sync\` from ${binary} binary exited non-zero — ` +
  'the project is only partly upgraded, so do not commit it. Fix the cause ' +
  'named above, then run `npx mandrel sync` and `npx mandrel doctor`.';

describe('planUpdate — decision matrix (Story #4182)', () => {
  /**
   * Each row pins one input combination to its expected action / variant and
   * the ordered `label`s of the returned steps. `current`/`target` encode the
   * "version current" axis (target <= current) vs the "version bump" axis
   * (target > current); `dryRun` and `hasDrift` are the two flags.
   */
  const cases = [
    {
      name: 'version current + no drift → up-to-date (true no-op)',
      input: {
        current: '1.61.0',
        target: '1.61.0',
        dryRun: false,
        hasDrift: false,
      },
      action: 'up-to-date',
      variant: undefined,
      labels: [],
    },
    {
      name: 'version current + drift → resynced (sync heal)',
      input: {
        current: '1.61.0',
        target: '1.61.0',
        dryRun: false,
        hasDrift: true,
      },
      action: 'resynced',
      variant: undefined,
      labels: DRIFT_HEAL_LABELS,
    },
    {
      name: 'version current + drift + dry-run → dry-run (drift-heal variant)',
      input: {
        current: '1.61.0',
        target: '1.61.0',
        dryRun: true,
        hasDrift: true,
      },
      action: 'dry-run',
      variant: 'drift-heal',
      labels: [],
    },
    {
      name: 'version current + no drift + dry-run → up-to-date (dryRun is moot without drift)',
      input: {
        current: '1.61.0',
        target: '1.61.0',
        dryRun: true,
        hasDrift: false,
      },
      action: 'up-to-date',
      variant: undefined,
      labels: [],
    },
    {
      name: 'version bump + no dry-run → updated (full upgrade)',
      input: {
        current: '1.43.0',
        target: '1.44.0',
        dryRun: false,
        hasDrift: false,
      },
      action: 'updated',
      variant: undefined,
      labels: FULL_UPGRADE_LABELS,
    },
    {
      name: 'version bump + dry-run → dry-run (full-upgrade variant)',
      input: {
        current: '1.43.0',
        target: '1.44.0',
        dryRun: true,
        hasDrift: false,
      },
      action: 'dry-run',
      variant: 'full-upgrade',
      labels: [],
    },
    {
      name: 'version bump + drift is irrelevant on the upgrade path → updated',
      input: {
        current: '1.43.0',
        target: '1.44.0',
        dryRun: false,
        hasDrift: true,
      },
      action: 'updated',
      variant: undefined,
      labels: FULL_UPGRADE_LABELS,
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const plan = planUpdate(c.input);
      assert.equal(plan.action, c.action, 'action');
      assert.equal(plan.variant, c.variant, 'variant');
      assert.deepEqual(
        plan.steps.map((s) => s.label),
        c.labels,
        'ordered step labels',
      );
    });
  }
});

describe('planUpdate — step descriptor shape', () => {
  it('marks the first step as the npm-update kind and the doctor step as the doctor kind', () => {
    const plan = planUpdate({
      current: '1.43.0',
      target: '1.44.0',
      dryRun: false,
      hasDrift: false,
    });
    assert.equal(plan.steps[0].kind, 'npm-update');
    const doctor = plan.steps.find((s) => s.label === 'doctor');
    assert.equal(doctor.kind, 'doctor');
    // The doctor step is soft-fail — it carries no fatal failMessage.
    assert.equal(doctor.failMessage, undefined);
  });

  it('gives the fatal sync step a failMessage that leads on to `mandrel sync`', () => {
    const plan = planUpdate({
      current: '1.43.0',
      target: '1.44.0',
      dryRun: false,
      hasDrift: false,
    });
    const fatal = plan.steps.filter((step) => step.kind === 'spawn');
    assert.deepEqual(
      fatal.map((step) => step.phase),
      ['sync'],
    );
    assert.equal(fatal[0].failMessage, syncFailMessage('new'));
  });

  it('drift-heal is the sync alone (no npm-update or doctor)', () => {
    const plan = planUpdate({
      current: '1.61.0',
      target: '1.61.0',
      dryRun: false,
      hasDrift: true,
    });
    assert.deepEqual(
      plan.steps.map((s) => s.phase),
      ['sync'],
    );
    assert.equal(plan.steps[0].failMessage, syncFailMessage('installed'));
    assert.ok(
      plan.steps.every((s) => s.kind === 'spawn'),
      'every drift-heal step is a spawn (no npm-update / doctor kinds)',
    );
  });

  it('returns an empty step list for every non-executing action', () => {
    for (const input of [
      { current: '1.61.0', target: '1.61.0', dryRun: false, hasDrift: false }, // up-to-date
      { current: '1.61.0', target: '1.61.0', dryRun: true, hasDrift: true }, // dry-run (heal)
      { current: '1.43.0', target: '1.44.0', dryRun: true, hasDrift: false }, // dry-run (upgrade)
    ]) {
      assert.deepEqual(planUpdate(input).steps, [], JSON.stringify(input));
    }
  });
});
