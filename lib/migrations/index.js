/**
 * Migration runner: the version-keyed steps in range, then the retired config
 * keys, whatever the range — last, so a step can still read a block the list
 * removes. A step is `{ version, description, detect(ctx), apply(ctx) }`;
 * `detect` MUST return false once `apply` has run on the same ctx, which makes
 * a repeat pass a no-op.
 */

import { compareVersions } from '../cli/version-helpers.js';
import { RETIRED_KEYS, retireKeys } from './retired-keys.js';
import { retireMiDropKnobs } from './steps/2.1.0-retire-mi-drop-knobs.js';
import { retireVerifyConcurrencyCap } from './steps/2.1.0-retire-verify-concurrency-cap.js';
import { retireEpicAcTags } from './steps/2.2.0-retire-epic-ac-tags.js';
import { retireMaxSeedWords } from './steps/2.11.0-retire-max-seed-words.js';
import { retireCodebaseSnapshot } from './steps/2.20.0-retire-codebase-snapshot.js';
import { retireLintBaselineCommand } from './steps/2.32.0-retire-lint-baseline-command.js';
import { retireDeliveryLimitKnobs } from './steps/2.57.0-retire-delivery-limit-knobs.js';
import { retirePlanningLimitKnobs } from './steps/2.57.0-retire-planning-limit-knobs.js';
import { retireAuditResultsAutoFile } from './steps/2.60.0-retire-audit-results-autofile.js';
import { baselineMergeQueueShape } from './steps/2.63.0-baseline-merge-queue-shape.js';
import { foldClaudeMdIntoAgentsMdStep } from './steps/2.65.0-fold-claude-md-into-agents-md.js';
import { retireAuditLedger } from './steps/2.70.0-retire-audit-ledger.js';
import { containerSafeProjections } from './steps/2.79.0-container-safe-projections.js';
import { hoistSystemPromptBlockStep } from './steps/2.84.0-hoist-system-prompt-block.js';
import { moveSharedCrapCaptureScript } from './steps/2.91.0-move-shared-crap-capture-script.js';
import { retireDuplicationFormats } from './steps/2.91.0-retire-duplication-formats.js';
import { unsetNullLintCommand } from './steps/2.91.0-unset-null-lint-command.js';
import { retireQualityNavigability } from './steps/2.97.0-retire-quality-navigability.js';
import { retireDuplicationBaseline } from './steps/retire-duplication-baseline.js';
import { retireMaintainabilityGate } from './steps/retire-maintainability-gate.js';
import { retireNotificationEvents } from './steps/retire-notification-events.js';
import { retireQualityWatchAndBundleLimit } from './steps/retire-quality-watch-and-bundle-limit.js';
import { retireReviewProviders } from './steps/retire-review-providers.js';
import { stripRemovedAgentrcKeys } from './steps/strip-removed-agentrc-keys.js';

/**
 * MUST stay sorted ascending by `version`.
 *
 * @type {Array<{
 *   version: string,
 *   description: string,
 *   detect: (ctx: unknown) => boolean,
 *   apply: (ctx: unknown) => void,
 * }>}
 */
export const migrations = [
  retireMiDropKnobs,
  retireVerifyConcurrencyCap,
  retireEpicAcTags,
  retireMaxSeedWords,
  retireCodebaseSnapshot,
  retireLintBaselineCommand,
  retirePlanningLimitKnobs,
  retireDeliveryLimitKnobs,
  retireAuditResultsAutoFile,
  stripRemovedAgentrcKeys,
  baselineMergeQueueShape,
  foldClaudeMdIntoAgentsMdStep,
  retireAuditLedger,
  containerSafeProjections,
  hoistSystemPromptBlockStep,
  moveSharedCrapCaptureScript,
  unsetNullLintCommand,
  retireDuplicationFormats,
  retireQualityNavigability,
  retireMaintainabilityGate,
  retireDuplicationBaseline,
  retireQualityWatchAndBundleLimit,
  retireNotificationEvents,
  retireReviewProviders,
];

export { compareVersions };

/**
 * `fromVersion < step.version <= toVersion`, ascending; no `toVersion` means
 * no upper bound.
 *
 * @returns {Array<object>}
 */
function selectStepsInRange({ registry, fromVersion, toVersion }) {
  return registry
    .filter(({ version }) => compareVersions(version, fromVersion) > 0)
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
 *   fromVersion: string,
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
