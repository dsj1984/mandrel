/**
 * Migration runner: the version-keyed steps in range, then the retired config
 * keys, whatever the range — last, so a step can still read a block the list
 * removes. A step is `{ version, description, detect(ctx), apply(ctx) }`;
 * `detect` MUST return false once `apply` has run on the same ctx, which makes
 * a repeat pass a no-op.
 */

import { compareVersions } from '../cli/version-helpers.js';
import { RETIRED_KEYS, retireKeys } from './retired-keys.js';
import { retireDuplicationBaseline } from './steps/retire-duplication-baseline.js';
import { retireMaintainabilityGate } from './steps/retire-maintainability-gate.js';
import { retireNotificationEvents } from './steps/retire-notification-events.js';
import { retireQualityWatchAndBundleLimit } from './steps/retire-quality-watch-and-bundle-limit.js';
import { retireReviewProviders } from './steps/retire-review-providers.js';

/**
 * MUST stay sorted ascending by `version`, and holds no step at or below the
 * support floor in `../cli/sync.js`.
 *
 * @type {Array<{
 *   version: string,
 *   description: string,
 *   detect: (ctx: unknown) => boolean,
 *   apply: (ctx: unknown) => void,
 * }>}
 */
export const migrations = [
  retireMaintainabilityGate,
  retireDuplicationBaseline,
  retireQualityWatchAndBundleLimit,
  retireNotificationEvents,
  retireReviewProviders,
];

export { compareVersions };

/**
 * `fromVersion < step.version <= toVersion`, ascending; a missing end means no
 * bound on that side.
 *
 * @returns {Array<object>}
 */
function selectStepsInRange({ registry, fromVersion, toVersion }) {
  return registry
    .filter(
      ({ version }) => compareVersions(version, fromVersion ?? '0.0.0') > 0,
    )
    .filter(
      ({ version }) => compareVersions(version, toVersion ?? version) <= 0,
    )
    .sort((a, b) => compareVersions(a.version, b.version));
}

/** An injected registry never pulls in the shipped key list. */
const keysFor = (registry) => (registry === migrations ? RETIRED_KEYS : []);

/**
 * What {@link runMigrations} would do for the same arguments, writing nothing.
 *
 * @returns {{ wouldApply: object[], wouldSkip: object[], retired: string[] }}
 *   The steps by `detect` verdict, and one line per retired key found.
 */
export function previewMigrations({
  fromVersion,
  toVersion,
  ctx,
  registry = migrations,
  retiredKeys = keysFor(registry),
}) {
  const steps = selectStepsInRange({ registry, fromVersion, toVersion });
  const wouldApply = steps.filter((step) => step.detect(ctx));
  return {
    wouldApply,
    wouldSkip: steps.filter((step) => !wouldApply.includes(step)),
    retired: retireKeys({ ctx, keys: retiredKeys, dryRun: true }),
  };
}

/** @returns {boolean} `false` when the step had nothing left to do. */
function applyStep(step, { ctx, log }) {
  if (!step.detect(ctx)) return false;
  step.apply(ctx);
  log(`migrated ${step.version}: ${step.description}`);
  return true;
}

/**
 * @param {{
 *   fromVersion?: string,
 *   toVersion?: string,
 *   ctx: unknown,
 *   log?: (message: string) => void,
 *   registry?: Array<{
 *     version: string,
 *     description: string,
 *     detect: (ctx: unknown) => boolean,
 *     apply: (ctx: unknown) => void,
 *   }>,
 *   retiredKeys?: typeof RETIRED_KEYS,
 * }} params
 * @returns {{ applied: string[], skipped: string[], retired: string[] }}
 *   Step versions by outcome, and one line per retired key applied.
 */
export function runMigrations({
  fromVersion,
  toVersion,
  ctx,
  log = console.log,
  registry = migrations,
  retiredKeys = keysFor(registry),
} = {}) {
  const applied = [];
  const skipped = [];
  for (const step of selectStepsInRange({ registry, fromVersion, toVersion })) {
    (applyStep(step, { ctx, log }) ? applied : skipped).push(step.version);
  }
  const retired = retireKeys({ ctx, keys: retiredKeys, log });
  return { applied, skipped, retired };
}

export default runMigrations;
