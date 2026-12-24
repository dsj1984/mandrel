/**
 * Flat Story persist, in one pass. Hard gates refuse; everything else is a
 * warning. Every check that can refuse runs before the first write: validate →
 * reachability → outward references → supersede partition → wave-collision
 * gate → (a dry run stops here) → create without `agent::ready`, or rewrite a
 * one-for-one `--tickets` source in place → mirror dependency edges → flip to
 * `agent::ready` last, so `ready` implies "the whole plan is on GitHub" →
 * container Epic → close superseded sources (never fails the run) → temp
 * cleanup.
 *
 * @module lib/orchestration/plan-persist/run-plan-persist
 */

import { rm } from 'node:fs/promises';
import { PROJECT_ROOT } from '../../config-resolver.js';
import { Logger } from '../../Logger.js';
import { sweepTempRetention } from '../../temp-retention.js';
import {
  evaluateDraftReachability,
  renderReachabilityOrphans,
} from '../plan-reachability.js';
import { evaluateTextHygiene } from '../plan-text-hygiene.js';
import { stageTitle } from '../run-session-title.js';
import { renderRepair } from './acceptance-handle-repair.js';
import { resolveSeedProvenance, withAuditLabels } from './audit-provenance.js';
import {
  resolveContainerEpic,
  resolveCrossPlanLinks,
} from './cross-plan-links.js';
import { validateTickets } from './persist-helpers.js';
import { resolveRewriteTarget } from './source-rewrite.js';
import {
  assemblePlanStories,
  createStoryIssues,
  markStoriesReady,
} from './story-ops.js';
import { closeSupersededTickets } from './supersede-ops.js';
import { renderVerifyFlagRepair } from './verify-flag-repair.js';
import { assertNoWaveCollisions } from './wave-collision-gate.js';
import { buildWaveTable } from './wave-serialisation.js';

/**
 * @returns {string[]} The rendered repairs, then the validator's warnings.
 */
function enforceTicketValidation(validated) {
  const errors = validated.errors ?? [];
  if (errors.length > 0) {
    throw new Error(
      `[plan-persist] ticket validation failed with ${errors.length} ` +
        `hard error(s):\n${errors.map((error) => `  - ${error}`).join('\n')}`,
    );
  }
  return [
    ...(validated.repairs ?? []).map((repair) =>
      repair.kind === 'verify-flag'
        ? renderVerifyFlagRepair(repair)
        : renderRepair(repair),
    ),
    ...(validated.warnings ?? []),
  ];
}

const TEXT_HYGIENE_LABELS = {
  'open-question': 'open question in body',
  'pinned-identifier': 'pinned identifier in acceptance[]',
};

/**
 * Advisory text-hygiene lints (warnings, never refusals).
 */
function collectTextHygieneWarnings(rawStories) {
  return evaluateTextHygiene({ draftStories: rawStories }).findings.map(
    (finding) =>
      `Story "${finding.slug}": ${
        TEXT_HYGIENE_LABELS[finding.kind] ?? finding.kind
      } — "${finding.evidence}". ${finding.message}`,
  );
}

function logWarnings(warnings) {
  if (warnings.length === 0) return;
  Logger.warn(
    `[plan-persist] ${warnings.length} warning(s) — the persist proceeds; review before delivering:`,
  );
  for (const warning of warnings) {
    Logger.warn(`[plan-persist] warning: ${warning}`);
  }
}

/**
 * Runs after the Stories are live, so an unexpected throw degrades to a
 * reported failure rather than a half-done run.
 *
 * @returns {Promise<import('./supersede-ops.js').SupersedeReport>}
 */
async function runSupersedePhase(args) {
  try {
    return await closeSupersededTickets(args);
  } catch (err) {
    Logger.warn(
      `[plan-persist] supersede close phase failed: ${err.message} — ` +
        'Stories were created; close the source tickets by hand.',
    );
    return {
      enabled: true,
      dryRun: args.dryRun === true,
      reason: `phase-error: ${err.message}`,
      closed: [],
      rewritten: [],
      planned: [],
      epicRollup: { closed: [], pending: [] },
      skipped: [],
      failed: (args.sourceTicketIds ?? []).map((ticket) => ({
        ticket,
        reason: err.message,
      })),
    };
  }
}

/**
 * Reap abandoned `plan-*` directories (failed, abandoned, or dry-run plans)
 * via the shared temp-retention staleness floor, excluding this run's.
 * Best-effort hygiene.
 *
 * @param {{ config?: object, keepDir?: string|null, now?: number }} args
 * @returns {Promise<{ reaped: string[] }>}
 */
export async function reapStalePlanDirs({
  config = {},
  keepDir = null,
  now = Date.now(),
} = {}) {
  const result = await sweepTempRetention({
    config,
    only: ['planDirs'],
    excludePaths: keepDir ? [keepDir] : [],
    now,
    label: 'plan-persist',
  });
  return { reaped: result.purged.map((entry) => entry.path) };
}

function assertPersistablePlan(rawStories) {
  if (!Array.isArray(rawStories) || rawStories.length === 0) {
    throw new Error(
      '[plan-persist] stories payload must be a non-empty array ' +
        '(--stories <file>). Default is one Story.',
    );
  }
}

/**
 * @param {{ status: string, reasons: string[], orphans?: object[] }} reachability
 * @throws {Error} `PLAN_REACHABILITY_ORPHANS` when the draft orphans a Story.
 */
function enforceReachability(reachability) {
  if (reachability.status === 'orphans') {
    const err = new Error(renderReachabilityOrphans(reachability));
    err.code = 'PLAN_REACHABILITY_ORPHANS';
    err.orphans = reachability.orphans;
    throw err;
  }
  Logger.info(`[plan-persist] reachability: ${reachability.reasons[0]}`);
}

/**
 * @param {{ config: object, planDir: string|null, skipCleanup: boolean }} args
 */
async function cleanupPlanDirs({ config, planDir, skipCleanup }) {
  if (!skipCleanup && planDir) {
    try {
      await rm(planDir, { recursive: true, force: true });
    } catch (err) {
      Logger.warn(`[plan-persist] temp cleanup skipped: ${err.message}`);
    }
  }
  await reapStalePlanDirs({ config, keepDir: skipCleanup ? planDir : null });
}

/**
 * Reads only, so the dry run probes too and reports the planned rewrite. A
 * refused one-for-one lands in the run's warnings.
 *
 * @param {Parameters<typeof resolveRewriteTarget>[0]} args
 * @param {string[]} warnings Appended to in place.
 * @returns {ReturnType<typeof resolveRewriteTarget>}
 */
async function resolveRewrite(args, warnings) {
  const rewrite = await resolveRewriteTarget(args);
  warnings.push(...rewrite.warnings);
  logWarnings(rewrite.warnings);
  return rewrite;
}

/**
 * @param {{ id: number, rewritten?: boolean }} primary
 */
function persistHeadline(created, primary) {
  if (primary.rewritten) {
    return `[plan-persist] Rewrote #${primary.id} in place; it is agent::ready.`;
  }
  return (
    `[plan-persist] Persisted ${created.length} Story(ies)` +
    `; primary #${primary.id} is agent::ready.`
  );
}

/**
 * Names every created or adopted id in delivery order beside the deliver
 * command: for a plan with no container Epic, this is how its Stories are
 * found again.
 *
 * @param {{ created: object[], primary: object }} args
 */
function logPersistEpilogue({ created, primary }) {
  const adopted = created.filter((story) => story.adopted);
  if (adopted.length > 0) {
    Logger.info(
      `[plan-persist] resumed ${adopted.length} of ${created.length} Story(ies) ` +
        `from a previous persist: ${adopted.map((s2) => `#${s2.id}`).join(', ')}.`,
    );
  }
  Logger.info(persistHeadline(created, primary));
  Logger.info(
    '[plan-persist] Delivery order: ' +
      `${created.map((s2) => `#${s2.id} (${s2.slug})`).join(', ')}.`,
  );
  Logger.info(
    `[plan-persist] Deliver with: /mandrel-deliver ${created.map((s2) => s2.id).join(' ')}`,
  );
}

/**
 * A dry run wrote nothing, so it claims no ready flip and offers no deliver
 * command; the per-ticket `dry-run: would …` lines already said what it would do.
 *
 * @param {Parameters<typeof logPersistEpilogue>[0] & { dryRun: boolean }} args
 * @returns {void}
 */
function logRunEpilogue({ dryRun, ...epilogue }) {
  if (!dryRun) {
    logPersistEpilogue(epilogue);
    return;
  }
  Logger.info(
    `[plan-persist] dry-run: validated ${epilogue.created.length} Story(ies); ` +
      'nothing was written to GitHub.',
  );
}

/**
 * @param {{
 *   provider: object,
 *   artifacts: {
 *     stories: Array<object>,
 *     techSpecContent?: string|null,
 *     planContextEnvelope?: object|null,
 *   },
 *   config?: object,
 *   opts?: {
 *     skipCleanup?: boolean,
 *     dryRun?: boolean,
 *     planDir?: string,
 *     gitRunner?: Function,
 *     cwd?: string,
 *     sourceTicketIds?: number[],
 *     sourceTicketOrigin?: 'flag'|'envelope'|'none',
 *     closeSuperseded?: boolean,
 *     rewriteSource?: boolean,
 *   },
 * }} input
 */
export async function runPlanPersist({
  provider,
  artifacts,
  config = {},
  opts = {},
}) {
  const {
    stories: rawStories = null,
    techSpecContent = null,
    planContextEnvelope = null,
  } = artifacts ?? {};
  const {
    skipCleanup = false,
    dryRun = false,
    planDir = null,
    gitRunner = undefined,
    cwd = PROJECT_ROOT,
    sourceTicketIds = [],
    sourceTicketOrigin = 'none',
    closeSuperseded = true,
    // One-for-one plans rewrite their source in place unless opted out.
    rewriteSource = true,
    // Optional container Epic; only set when the operator confirmed one.
    epic = null,
  } = opts;

  assertPersistablePlan(rawStories);
  // Before any write: a truncated seed that lost its footers refuses here.
  const seedProvenance = resolveSeedProvenance(planContextEnvelope);

  Logger.info(
    `[plan-persist] Running cross-validation on ${rawStories.length} Story ticket(s)...`,
  );
  const validated = validateTickets(rawStories, config, { cwd, gitRunner });
  const warnings = [
    ...enforceTicketValidation(validated),
    ...collectTextHygieneWarnings(rawStories),
  ];
  logWarnings(warnings);

  const reachability = evaluateDraftReachability({
    tickets: rawStories,
    config,
  });
  enforceReachability(reachability);

  // Outward references (`--epic <id>`, `#<id>` blockers) resolve before the
  // first create, dry run included.
  const adoptionTarget = await resolveCrossPlanLinks({
    provider,
    stories: rawStories,
    epicId: opts.adoptEpicId ?? null,
  });

  const { stories: assembled, warnings: supersedeWarnings } =
    assemblePlanStories(rawStories, {
      sharedSpec: techSpecContent,
      sourceTicketIds,
      // Audit footers for every Story without an authored `provenance`: an
      // N>1 draft over a record-carrying seed attributes them per Story by
      // `changes[]` coverage (unattributed findings ride on all and surface
      // in `warnings`); otherwise the seed union. Empty for `--tickets`.
      provenanceSource: seedProvenance,
    });

  warnings.push(...supersedeWarnings);
  logWarnings(supersedeWarnings);

  // The dedup corpus is listed by `audit::*` label; footers alone leave the
  // Story invisible to an indexed sweep. Labels follow the stamped findings.
  const stories = withAuditLabels(assembled, seedProvenance);

  const waveTable = buildWaveTable(
    stories.map((s) => ({
      slug: s.slug,
      title: s.title,
      depends_on: s.depends_on,
    })),
  );

  // The dispatcher's own predicate over the assembled bodies, so a draft it
  // would serialize is refused here rather than promised as parallel.
  assertNoWaveCollisions(waveTable, stories);

  const rewrite = await resolveRewrite(
    {
      provider,
      storyCount: stories.length,
      sourceTicketIds,
      rewriteSource,
      closeSuperseded,
    },
    warnings,
  );

  // The first write. A check that can refuse belongs above this line.
  const { created } = await createStoryIssues({
    provider,
    stories,
    opts: { dryRun, rewriteTarget: rewrite.target },
  });

  const primary = created[0];

  if (!dryRun) await markStoriesReady({ provider, created });

  // Last among the writes: the Epic needs the children's numbers and database
  // ids. Never load-bearing — a failure degrades to "no container".
  const containerEpic = await resolveContainerEpic({
    provider,
    adoptionTarget,
    epic,
    created,
    opts: { dryRun },
  });

  const supersede = await runSupersedePhase({
    provider,
    stories,
    created,
    sourceTicketIds,
    // Closing a source ticket re-derives its container Epic's rollup.
    config,
    dryRun,
    closeSuperseded,
  });
  // Lets a run that superseded nothing say why.
  supersede.sourceTicketOrigin = sourceTicketOrigin;

  await cleanupPlanDirs({ config, planDir, skipCleanup });
  logRunEpilogue({ created, primary, dryRun });

  return {
    stories: created,
    primaryStoryId: primary.id,
    reachability,
    warnings,
    repairs: validated.repairs ?? [],
    waveTable,
    assumptionNormalizations: validated.normalizations ?? [],
    supersede,
    rewrite: {
      ticket: rewrite.ticketId,
      reason: rewrite.reason,
      preservedMarker: Boolean(rewrite.target?.trailingMarker),
    },
    epic: containerEpic,
    sessionTitle: plannedTitle({ config, dryRun, containerEpic, created }),
    nextActions: plannedNextActions({ dryRun, containerEpic, created }),
  };
}

/**
 * The closing question's choices: deliver the Epic when one groups the run,
 * else the created Stories; none on a dry run. Independent of session titles.
 *
 * @returns {Array<{ label: string, command: string }>}
 */
function plannedNextActions({ dryRun, containerEpic, created }) {
  if (dryRun || created.length === 0) return [];
  const ids = containerEpic ? [containerEpic.id] : created.map((s) => s.id);
  return [
    { label: 'Deliver now', command: `/mandrel-deliver ${ids.join(' ')}` },
  ];
}

/**
 * `planned` over the container Epic when one groups the run, else the
 * created Stories; null on a dry run, which persisted nothing to title.
 *
 * @returns {{ title: string, apply: true } | null}
 */
function plannedTitle({ config, dryRun, containerEpic, created }) {
  if (dryRun) return null;
  const titled = containerEpic ? [containerEpic] : created;
  return stageTitle(config, 'planned', {
    ids: titled.map((ticket) => ticket.id),
    ticketTitle: titled[0]?.title,
  });
}
