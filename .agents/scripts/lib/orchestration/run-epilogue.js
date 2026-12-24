/**
 * Per-run closeout after the last Story of a multi-Story run lands: friction
 * roll-up and a read-only container-Epic report.
 * Single-Story runs are `applicable: false`.
 *
 * @module lib/orchestration/run-epilogue
 */

import { graduateRetroProposals } from '../feedback-loop/retro-proposals-graduator.js';
import { Logger } from '../Logger.js';
import { gatherRunTelemetry } from '../observability/close-telemetry.js';
import { isEpicTicket } from './epic-container.js';
import { composeRoutedProposals } from './retro-proposals.js';
import {
  assessRollupOutcome,
  buildFollowUpsCommentBody,
  gatherRunFrictionSignals,
  publishFollowUpsRollup,
  resolveFollowUpRepos,
  summarizeSignalCategories,
} from './story-follow-ups.js';

/**
 * Step kinds in execution order.
 *
 * @type {readonly ['follow-up-rollup', 'epic-close']}
 */
export const RUN_EPILOGUE_STEP_KINDS = Object.freeze([
  'follow-up-rollup',
  'epic-close',
]);

/**
 * Report which container Epics are closed vs still open. Read-only: each land
 * tail already derived its container, so a pending Epic here means a tail's
 * rollup declined to close. Unreadable containers are omitted.
 *
 * @param {{ stories: string[], provider: object }} opts
 * @returns {Promise<{ kind: string, closed: number[], pending: number[] }>}
 */
async function executeEpicClose({ stories, provider }) {
  const closed = new Set();
  const pending = new Set();
  // Siblings share a container: report each Epic once.
  const seen = new Set();

  for (const raw of stories) {
    const storyId = Number(raw);
    if (!Number.isInteger(storyId) || storyId <= 0) continue;
    const epic = await readContainerFor({ storyId, provider });
    if (!epic) continue;
    const epicId = Number(epic.id);
    if (!Number.isInteger(epicId) || seen.has(epicId)) continue;
    seen.add(epicId);
    if (String(epic.state ?? '').toLowerCase() === 'closed') {
      closed.add(epicId);
    } else {
      pending.add(epicId);
    }
  }

  return {
    kind: 'epic-close',
    closed: [...closed],
    pending: [...pending],
  };
}

/**
 * Null on any failure or a provider without `getParentIssue` — omitted, never
 * guessed.
 *
 * @param {{ storyId: number, provider: object }} opts
 */
async function readContainerFor({ storyId, provider }) {
  if (typeof provider?.getParentIssue !== 'function') return null;
  try {
    const parent = await provider.getParentIssue(storyId);
    return parent && isEpicTicket(parent) ? parent : null;
  } catch (err) {
    Logger.warn(
      `[run-epilogue] could not read the container for Story #${storyId} ` +
        `(${err?.message ?? err}); omitting it from the Epic report.`,
    );
    return null;
  }
}

/**
 * @param {string|number|{ id?: string|number, slug?: string }} entry
 */
function normalizeStoryId(entry) {
  if (typeof entry === 'string') return entry.trim() || null;
  if (typeof entry === 'number' && Number.isInteger(entry)) {
    return String(entry);
  }
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.id === 'string' || Number.isInteger(entry.id)) {
    return String(entry.id).trim() || null;
  }
  return typeof entry.slug === 'string' ? entry.slug.trim() || null : null;
}

/**
 * @param {Array<string|number|{ id?: string|number, slug?: string }>} stories
 */
function normalizeStoryIds(stories) {
  const list = Array.isArray(stories) ? stories : [];
  const seen = new Set();
  const ids = [];
  for (const entry of list) {
    const id = normalizeStoryId(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * @param {Array<string|number|{ id?: string|number, slug?: string }>} args.stories
 */
export function planRunEpilogue({ planRunId, stories } = {}) {
  const ids = normalizeStoryIds(stories);
  const runId =
    typeof planRunId === 'string' && planRunId.trim() !== ''
      ? planRunId.trim()
      : null;

  if (ids.length <= 1) {
    return {
      applicable: false,
      planRunId: runId,
      stories: ids,
      steps: [],
      reason:
        ids.length === 0
          ? 'no Stories in run'
          : 'single-Story run — per-Story close is the end; no run-scoped epilogue',
    };
  }

  // Positional delivery has no plan-run label: synthesize a stable adhoc id.
  const effectiveRunId =
    runId ??
    `adhoc-${[...ids].sort((a, b) => Number(a) - Number(b)).join('-')}`;

  const steps = [
    {
      kind: 'follow-up-rollup',
      description: `Friction follow-up roll-up for run ${effectiveRunId}`,
      stories: ids,
    },
    {
      kind: 'epic-close',
      description: `Report the container Epic state the land tails of run ${effectiveRunId} left behind`,
      stories: ids,
    },
  ];

  return {
    applicable: true,
    planRunId: effectiveRunId,
    stories: ids,
    steps,
  };
}

function composeRunProposals({
  primaryId,
  planRunId,
  stories,
  signals,
  config,
}) {
  const repos = resolveFollowUpRepos(config);
  return composeRoutedProposals({
    anchorId: Number.isInteger(primaryId) ? primaryId : 1,
    anchorKind: 'run',
    runToken: String(planRunId ?? ''),
    anchorStoryIds: stories,
    frameworkRepo: repos.frameworkRepo,
    consumerRepo: repos.consumerRepo,
    signals,
    unresolvedBlockedEvents: [],
  });
}

function fileRunProposals({
  primaryId,
  proposals,
  provider,
  config,
  cwd,
  graduateFn,
}) {
  const repos = resolveFollowUpRepos(config);
  return graduateFn({
    epicId: primaryId,
    provider,
    config,
    currentRepo: repos.currentRepo,
    frameworkRepo: repos.repos.framework,
    platformRepo: repos.repos.platform,
    routedProposals: proposals,
    cwd,
  });
}

async function executeFollowUpRollup({
  planRunId,
  stories,
  provider,
  config,
  cwd,
  graduateFn = graduateRetroProposals,
}) {
  const { signals, window: frictionWindow } = await gatherRunFrictionSignals(
    stories,
    config,
  );
  const primaryId = Number(stories[0]);
  const proposals = composeRunProposals({
    primaryId,
    planRunId,
    stories,
    signals,
    config,
  });
  const graduated = await fileRunProposals({
    primaryId,
    proposals,
    provider,
    config,
    cwd,
    graduateFn,
  });
  const categories = summarizeSignalCategories(signals);
  // Step result only, never the roll-up comment: telemetry stays local.
  const telemetry = await gatherRunTelemetry(stories, config);
  const proposalCount = proposals.framework.length + proposals.consumer.length;
  const outcome = assessRollupOutcome({
    signalCount: signals.length,
    proposalCount,
    discardedCount: proposals.discarded.length,
    filedCount: graduated.filed?.length ?? 0,
    filingErrors: graduated.errors,
    filingSkipped: graduated.skipped,
  });
  await publishRunRollup({
    primaryId,
    planRunId,
    provider,
    config,
    proposals,
    graduated,
    storyCount: stories.length,
    signalCount: signals.length,
    categories,
    filedCount: graduated.filed?.length ?? 0,
  });
  return buildRollupStepResult({
    signals,
    storyCount: stories.length,
    graduated,
    proposals,
    proposalCount,
    categories,
    outcome,
    frictionWindow,
    telemetry,
  });
}

async function publishRunRollup({
  primaryId,
  planRunId,
  provider,
  config,
  proposals,
  graduated,
  storyCount,
  signalCount,
  categories,
  filedCount,
}) {
  if (!Number.isInteger(primaryId) || primaryId <= 0) return;
  const body = buildFollowUpsCommentBody({
    storyId: primaryId,
    proposals,
    graduated,
    storyCount,
    signalCount,
    categories,
  }).replace(
    `from Story #${primaryId}`,
    `from plan-run \`${planRunId}\` (primary Story #${primaryId})`,
  );
  await publishFollowUpsRollup({
    anchorId: primaryId,
    body,
    filedCount,
    provider,
    config,
  });
}

/**
 * The step result carries every suspect flag so the CLI never regexes the
 * comment body.
 */
function buildRollupStepResult({
  signals,
  storyCount,
  graduated,
  proposals,
  proposalCount,
  categories,
  outcome,
  frictionWindow,
  telemetry = null,
}) {
  return {
    kind: 'follow-up-rollup',
    signalCount: signals.length,
    storyCount,
    filed: graduated.filed?.length ?? 0,
    // What the age window excluded, so a bounded corpus is distinguishable.
    frictionWindow,
    proposalCount,
    categories,
    filingErrors: Array.isArray(graduated.errors) ? graduated.errors : [],
    filingSkipped: outcome.blockingSkipReasons,
    zeroProposalSuspect: outcome.zeroProposals,
    unfiledProposalSuspect: outcome.unfiledProposals,
    discarded: proposals.discarded.map((item) => ({
      category: item.category,
      occurrences: item.occurrences,
      source: item.source,
      storyCount: item.storyCount ?? null,
      tools: item.tools ?? [],
      fingerprint: item.fingerprint ?? null,
    })),
    emptyRollupSuspect: signals.length === 0 && storyCount > 1,
    telemetry,
  };
}

/**
 * Throws only on programmer misuse; step failures collect into `errors[]`.
 *
 * @param {Array<string|number>} args.stories
 * @param {typeof graduateRetroProposals} [args.graduateFn]
 */
export async function runPlanRunEpilogue({
  planRunId,
  stories,
  provider,
  config,
  cwd = process.cwd(),
  graduateFn = graduateRetroProposals,
} = {}) {
  const plan = planRunEpilogue({ planRunId, stories });
  if (!plan.applicable) {
    return { ...plan, results: [], errors: [] };
  }
  if (!provider || typeof provider.getTicket !== 'function') {
    throw new TypeError('runPlanRunEpilogue requires a ticketing provider');
  }

  const results = [];
  const errors = [];
  for (const step of plan.steps) {
    try {
      if (step.kind === 'follow-up-rollup') {
        results.push(
          await executeFollowUpRollup({
            planRunId: plan.planRunId,
            stories: plan.stories,
            provider,
            config,
            cwd,
            graduateFn,
          }),
        );
      } else if (step.kind === 'epic-close') {
        results.push(
          await executeEpicClose({ stories: plan.stories, provider }),
        );
      }
    } catch (err) {
      const message = err?.message ?? String(err);
      Logger.warn(`[run-epilogue] step ${step.kind} failed: ${message}`);
      errors.push({ kind: step.kind, message });
    }
  }

  return {
    applicable: true,
    planRunId: plan.planRunId,
    stories: plan.stories,
    steps: plan.steps,
    results,
    errors,
  };
}
