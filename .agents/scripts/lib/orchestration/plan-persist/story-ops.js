/**
 * Flat Story creation for plan-persist. Each Story body is the single
 * executable document: the Spec stays inline at any length, and top-level
 * `acceptance[]` / `verify[]` (the machine contract) are synced into it.
 *
 * @module lib/orchestration/plan-persist/story-ops
 */

import {
  normalizeOwnedProvenance,
  ownedProvenanceSource,
} from '../../findings/provenance-field.js';
import { carryProvenanceFooters } from '../../findings/route-finding.js';
import { Logger } from '../../Logger.js';
import { AGENT_LABELS, TYPE_LABELS } from '../../label-constants.js';
import {
  parse as parseStoryBody,
  serialize as serializeStoryBody,
} from '../../story-body/story-body.js';
import {
  concurrentMap,
  FANOUT_CONCURRENCY,
} from '../../util/concurrent-map.js';
import { attributeSeedProvenance } from './audit-attribution.js';
import { isExternalDependencyRef } from './external-deps.js';
import { rewriteSourceTicket } from './source-rewrite.js';
import {
  ensurePersistLabel,
  findOpenStoryByPlanFingerprint,
  indexExistingStories,
  mirrorNativeDependencyEdges,
  warnOnDivergentSameTitleStory,
} from './story-github.js';
import {
  derivePlanRunId,
  PLAN_RUN_LABEL_COLOR,
  PLAN_RUN_LABEL_PREFIX,
  planRunLabel,
  planStoryFingerprint,
} from './story-identity.js';
import {
  adoptedEntry,
  dryRunEntries,
  renderStoryBodyForCreate,
} from './story-render.js';
import {
  normalizeSupersedes,
  resolveSupersedePartition,
} from './supersede-ops.js';

export {
  derivePlanRunId,
  normalizePlanRunId,
  PLAN_RUN_LABEL_PREFIX,
  planRunLabel,
  planStoryFingerprint,
} from './story-identity.js';

/**
 * Label axes the runtime owns (lifecycle, type, cohort) or has retired
 * (persona, route); authored entries on them are dropped.
 */
const FORBIDDEN_LABEL_PREFIXES = Object.freeze([
  'agent::',
  'type::',
  'persona::',
  PLAN_RUN_LABEL_PREFIX,
  'route::',
]);

/** GitHub's own label-name ceiling. */
const MAX_LABEL_LENGTH = 50;

/**
 * Drop runtime-owned and malformed labels, dedupe, and guarantee `type::story`.
 *
 * @param {unknown} rawLabels
 * @param {string} slug
 * @returns {string[]}
 */
export function sanitizeAuthoredLabels(rawLabels, slug) {
  const kept = new Set([TYPE_LABELS.STORY]);
  const dropped = [];
  for (const raw of Array.isArray(rawLabels) ? rawLabels : []) {
    const label = typeof raw === 'string' ? raw.trim() : '';
    if (label === '' || label.length > MAX_LABEL_LENGTH) {
      dropped.push(String(raw));
      continue;
    }
    if (label === TYPE_LABELS.STORY) continue;
    if (FORBIDDEN_LABEL_PREFIXES.some((p) => label.startsWith(p))) {
      dropped.push(label);
      continue;
    }
    kept.add(label);
  }
  if (dropped.length > 0) {
    Logger.warn(
      `[plan-persist] Story "${slug}": dropped ${dropped.length} authored ` +
        `label(s) the runtime owns or cannot apply: ${dropped.join(', ')}.`,
    );
  }
  return [...kept];
}

function bodyObjectFromTicket(ticket) {
  if (typeof ticket.body === 'string') {
    return parseStoryBody(ticket.body).body;
  }
  if (ticket.body && typeof ticket.body === 'object') {
    return parseStoryBody(ticket.body).body;
  }

  // Allow top-level structured fields (goal/changes/…) without a `body` key.
  return parseStoryBody({
    goal: ticket.goal ?? '',
    slicing: ticket.slicing ?? '',
    spec: ticket.spec ?? '',
    context: ticket.context ?? '',
    changes: ticket.changes ?? [],
    acceptance: ticket.acceptance ?? [],
    verify: ticket.verify ?? [],
    references: ticket.references ?? [],
    non_goals: ticket.non_goals ?? [],
    depends_on: ticket.depends_on ?? [],
  }).body;
}

function normalizeDependsOn(ticket, bodyObject) {
  if (Array.isArray(ticket.depends_on)) {
    return ticket.depends_on.filter((d) => typeof d === 'string');
  }
  return Array.isArray(bodyObject.depends_on) ? bodyObject.depends_on : [];
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Sync a top-level contract field into the body; fail closed when both are
 * set and disagree.
 *
 * @param {object} ticket
 * @param {object} bodyObject
 * @param {'acceptance'|'verify'} field
 */
function syncContractFieldFromTopLevel(ticket, bodyObject, field) {
  if (!Array.isArray(ticket[field])) return;
  const topLevel = ticket[field].map(String);
  const bodyValue = Array.isArray(bodyObject[field])
    ? bodyObject[field].map(String)
    : [];
  if (bodyValue.length > 0 && !arraysEqual(topLevel, bodyValue)) {
    throw new Error(
      `[plan-persist] Story "${ticket.slug ?? ticket.title ?? 'unknown'}" has mismatched top-level and body ${field} arrays`,
    );
  }
  bodyObject[field] = topLevel;
}

/**
 * `supersedes[]` and `provenance` are top-level-only: planning bookkeeping and
 * footer input respectively, never serialized as body sections.
 *
 * @param {object} ticket
 * @returns {{ slug: string, title: string, bodyObject: object, depends_on: string[], labels: string[], supersedes: Array<{ id: number, note: string|null }>, provenance: { fingerprints: string[], semanticKeys: string[] }|null }}
 */
export function normalizeStoryTicket(ticket) {
  if (!ticket || typeof ticket !== 'object') {
    throw new Error('[plan-persist] each story ticket must be an object');
  }
  const slug =
    typeof ticket.slug === 'string' && ticket.slug.trim() !== ''
      ? ticket.slug.trim()
      : null;
  if (!slug) {
    throw new Error(
      '[plan-persist] each story ticket requires a non-empty slug',
    );
  }
  const title =
    typeof ticket.title === 'string' && ticket.title.trim() !== ''
      ? ticket.title.trim()
      : `Story ${slug}`;
  const bodyObject = bodyObjectFromTicket(ticket);
  syncContractFieldFromTopLevel(ticket, bodyObject, 'acceptance');
  syncContractFieldFromTopLevel(ticket, bodyObject, 'verify');
  const depends_on = normalizeDependsOn(ticket, bodyObject);
  const supersedes = normalizeSupersedes(ticket, slug);
  const labels = sanitizeAuthoredLabels(ticket.labels, slug);
  let provenance;
  try {
    provenance = normalizeOwnedProvenance(ticket.provenance, slug);
  } catch (err) {
    throw new Error(`[plan-persist] ${err.message}`);
  }

  return {
    slug,
    title,
    bodyObject,
    depends_on,
    labels,
    supersedes,
    provenance,
  };
}

/**
 * Per-Story `body.spec` wins; otherwise `sharedSpec` (N===1 only).
 *
 * @param {object} bodyObject
 * @param {string} slug
 * @param {object} [opts]
 * @param {string|null} [opts.sharedSpec]
 * @returns {{ bodyObject: object }}
 */
export function foldSpecIntoStoryBody(bodyObject, slug, opts = {}) {
  const { sharedSpec = null } = opts;

  const next = {
    ...bodyObject,
    references: Array.isArray(bodyObject.references)
      ? [...bodyObject.references]
      : [],
  };

  const inline =
    typeof next.spec === 'string' && next.spec.trim() !== ''
      ? next.spec.trim()
      : typeof sharedSpec === 'string' && sharedSpec.trim() !== ''
        ? sharedSpec.trim()
        : '';

  if (inline === '') {
    return { bodyObject: next };
  }

  next.spec = inline;
  return { bodyObject: next };
}

/**
 * An authored `provenance` stamps exactly the identities this Story owns;
 * otherwise the source `attributeSeedProvenance` resolved — the findings path
 * attribution gave this Story, or the whole seed's union. Keep that union
 * fallback: without it a non-attributing plan persists Stories with no
 * provenance and the next audit sweep re-files planned work.
 *
 * @param {{ fingerprints: string[], semanticKeys: string[] }|null} provenance
 * @param {string} resolved
 * @returns {string}
 */
function resolveProvenanceSource(provenance, resolved) {
  if (provenance !== null) return ownedProvenanceSource(provenance);
  return resolved;
}

function assembleOnePlanStory(normalized, attributed, opts) {
  const {
    slug,
    title,
    bodyObject,
    depends_on,
    labels,
    supersedes,
    provenance,
  } = normalized;
  const { bodyObject: folded } = foldSpecIntoStoryBody(bodyObject, slug, {
    sharedSpec: opts.sharedSpec ?? null,
  });
  const serialized = serializeStoryBody({ ...folded, depends_on });
  // Mechanical on purpose: the authoring agent is not asked to hand-carry
  // audit footers. A non-audit seed has none, so this is a no-op there.
  const { body } = carryProvenanceFooters({
    from: resolveProvenanceSource(provenance, attributed),
    into: serialized,
  });
  const fingerprint = planStoryFingerprint({ slug, title, body });
  return {
    story: {
      slug,
      title,
      body,
      bodyObject: { ...folded, depends_on },
      acceptance: Array.isArray(folded.acceptance) ? folded.acceptance : [],
      depends_on,
      labels,
      fingerprint,
      supersedes,
    },
  };
}

/**
 * @param {object[]} tickets
 * @param {string|null|undefined} sharedSpec
 */
function assertSharedSpecAllowed(tickets, sharedSpec) {
  if (tickets.length <= 1) return;
  if (typeof sharedSpec !== 'string' || sharedSpec.trim() === '') return;
  throw new Error(
    '[plan-persist] a shared techspec.md cannot be folded into N>1 Stories — ' +
      "put each Story's approach in its own ## Spec so every Story stays a " +
      'complete executable document.',
  );
}

/**
 * Normalize → fold spec → dependency-order → supersede partition, all before
 * any GitHub write. The dependency sort runs here only, so `stories[0]` is the
 * one primary Story every consumer sees; an unknown sibling or cycle fails
 * this write-free pass.
 *
 * @param {object[]} tickets
 * @param {object} [opts]
 * @param {string|null} [opts.sharedSpec]
 * @param {number[]} [opts.sourceTicketIds] Ids passed to `/mandrel-plan --tickets`.
 * @param {string} [opts.provenanceSource] The seed's provenance footers; an
 *   N>1 draft attributes its `audit-finding` records per Story.
 * @returns {{ stories: Array<{ slug: string, title: string, body: string, acceptance: string[], depends_on: string[], supersedes: Array<{ id: number, note: string|null }> }>, warnings: string[] }}
 */
export function assemblePlanStories(tickets, opts = {}) {
  if (!Array.isArray(tickets) || tickets.length === 0) {
    throw new Error(
      '[plan-persist] stories payload must be a non-empty array — author at least one Story (default-single).',
    );
  }

  assertSharedSpecAllowed(tickets, opts.sharedSpec);

  const normalized = tickets.map(normalizeStoryTicket);
  const attribution = attributeSeedProvenance(
    normalized.map((n) => ({
      provenance: n.provenance,
      changes: n.bodyObject.changes,
    })),
    opts.provenanceSource,
  );
  const stories = orderStoriesByDependencies(
    normalized.map(
      (n, i) => assembleOnePlanStory(n, attribution.sources[i], opts).story,
    ),
  );

  const warnings = [
    ...attribution.warnings,
    ...resolveSupersedePartition(stories, opts.sourceTicketIds ?? []),
  ];

  return { stories, warnings };
}

function orderStoriesByDependencies(stories) {
  const list = Array.isArray(stories) ? stories : [];
  const known = new Set(list.map((story) => story.slug));
  for (const story of list) {
    const unknown = story.depends_on.filter(
      (slug) => !isExternalDependencyRef(slug) && !known.has(slug),
    );
    if (unknown.length > 0) {
      throw new Error(
        `[plan-persist] Story "${story.slug}" depends on unknown sibling(s): ${unknown.join(', ')}`,
      );
    }
  }
  const ordered = [];
  const scheduled = new Set();
  const pending = [...list];
  while (pending.length > 0) {
    // External refs are already live, never "scheduled" here; counting them
    // would wedge the sort into a false cycle.
    const index = pending.findIndex((story) =>
      story.depends_on
        .filter((slug) => !isExternalDependencyRef(slug))
        .every((slug) => scheduled.has(slug)),
    );
    if (index === -1) {
      throw new Error(
        `[plan-persist] dependency cycle prevents Story creation: ${pending.map((story) => story.slug).join(', ')}`,
      );
    }
    const [story] = pending.splice(index, 1);
    ordered.push(story);
    scheduled.add(story.slug);
  }
  return ordered;
}

/**
 * Label mutations for a rewritten source: the Story's labels on, and every
 * `agent::*` plus any earlier run's cohort label off — the source now belongs
 * to this run and is not deliverable until the terminal ready flip.
 *
 * @param {string[]} currentLabels
 * @param {string[]} add
 * @returns {{ add: string[], remove: string[] }}
 */
function rewriteLabelMutations(currentLabels, add) {
  const agentLabels = Object.values(AGENT_LABELS);
  const remove = (currentLabels ?? []).filter(
    (label) =>
      !add.includes(label) &&
      (agentLabels.includes(label) || label.startsWith(PLAN_RUN_LABEL_PREFIX)),
  );
  return { add, remove };
}

/**
 * @param {object} args
 * @param {object} args.provider
 * @param {object} args.story
 * @param {{ id: number, ticket: object, trailingMarker?: string|null }} args.rewriting
 * @param {string[]} args.labels
 * @param {Map<string, number>} args.idBySlug
 * @returns {Promise<object>} The `created[]` entry.
 */
async function rewriteInPlace({
  provider,
  story,
  rewriting,
  labels,
  idBySlug,
}) {
  await rewriteSourceTicket({
    provider,
    target: rewriting,
    title: story.title,
    body: renderStoryBodyForCreate(story, idBySlug),
    labels: rewriteLabelMutations(rewriting.ticket.labels, labels),
  });
  Logger.info(
    `[plan-persist] rewrote source ticket #${rewriting.id} in place as ` +
      `Story "${story.slug}" — no new issue filed.`,
  );
  return {
    slug: story.slug,
    id: rewriting.id,
    title: story.title,
    url: rewriting.ticket.url,
    internalId: rewriting.ticket.internalId,
    adopted: false,
    rewritten: true,
  };
}

/**
 * POST one Story, adopting a lost-response first attempt by fingerprint.
 *
 * @param {object} args
 * @param {object} args.provider
 * @param {object} args.story
 * @param {string[]} args.labels
 * @param {Map<string, number>} args.idBySlug
 * @param {Map<string, number[]>} args.idsByTitle
 * @returns {Promise<object>} The `created[]` entry.
 */
async function createOneStory({
  provider,
  story,
  labels,
  idBySlug,
  idsByTitle,
}) {
  warnOnDivergentSameTitleStory(story, idsByTitle);
  const result = await provider.createIssue({
    title: story.title,
    body: renderStoryBodyForCreate(story, idBySlug),
    labels,
    findExisting: () =>
      findOpenStoryByPlanFingerprint({
        provider,
        fingerprint: story.fingerprint,
      }),
  });
  const id = result?.id ?? result?.number;
  if (!Number.isInteger(id)) {
    throw new Error(
      `[plan-persist] createIssue for slug "${story.slug}" did not return a numeric id`,
    );
  }
  return {
    slug: story.slug,
    id,
    title: story.title,
    url: result.url,
    // The database id — the only id the native sub-issue write accepts.
    internalId: result.internalId,
    // True when the retry probe adopted a lost-response first attempt.
    adopted: result.adopted === true,
  };
}

/**
 * Create Story issues resumably, adopting any open Story whose fingerprint
 * matches. Stories are born without `agent::ready`; `markStoriesReady` flips
 * it last, once every plan comment is on the ticket.
 *
 * With `opts.rewriteTarget` (a one-for-one plan), the single Story is written
 * over that source ticket instead of POSTed; its entry carries
 * `rewritten: true` and the source's id.
 *
 * The loop stays serial: `idBySlug` is filled in loop order by the POSTs, and
 * a concurrent create would render `#undefined` dependency refs.
 *
 * @param {object} args
 * @param {object} args.provider
 * @param {ReturnType<typeof assemblePlanStories>['stories']} args.stories
 * @param {object} [args.opts]
 * @param {boolean} [args.opts.dryRun=false]
 * @param {{ id: number, ticket: object, trailingMarker?: string|null }|null} [args.opts.rewriteTarget=null]
 * @returns {Promise<{
 *   created: Array<{ slug: string, id: number, url?: string, title: string, adopted: boolean, rewritten?: boolean }>,
 *   dependencyEdges: { edgesAdded: number, edgesSkipped: number, edgesFailed: number, storiesProcessed: number }|null,
 *   planRunLabel: string,
 *   planRunLabelApplied: boolean,
 * }>}
 */
export async function createStoryIssues({ provider, stories, opts = {} }) {
  if (typeof provider?.createIssue !== 'function') {
    throw new Error(
      '[plan-persist] provider does not expose createIssue; cannot persist Stories.',
    );
  }

  const list = Array.isArray(stories) ? stories : [];
  const rewriting = list.length === 1 ? (opts.rewriteTarget ?? null) : null;

  const cohortLabel = planRunLabel(
    derivePlanRunId(list.map((story) => story.fingerprint)),
  );

  if (opts.dryRun) {
    return {
      created: dryRunEntries(list, rewriting),
      dependencyEdges: null,
      planRunLabel: cohortLabel,
      planRunLabelApplied: false,
    };
  }

  const applyCohortLabel = await ensurePersistLabel({
    provider,
    label: cohortLabel,
    color: PLAN_RUN_LABEL_COLOR,
    description:
      'Groups the Stories one /mandrel-plan persist run authored — ' +
      'metadata only, never a deliver input.',
    role: 'cohort',
  });
  const { byFingerprint, idsByTitle } = await indexExistingStories(provider);
  const created = [];
  const idBySlug = new Map();
  const cohortLabels = applyCohortLabel ? [cohortLabel] : [];

  // Already dependency-ordered; re-sorting would disagree on the primary.
  for (const story of list) {
    const already = byFingerprint.get(story.fingerprint);
    if (already) {
      Logger.info(
        `[plan-persist] resuming: Story "${story.slug}" already exists as ` +
          `#${already.id} with byte-identical authored content ` +
          `(plan fingerprint ${story.fingerprint}) — skipping create.`,
      );
      created.push(adoptedEntry(story, already, rewriting));
      idBySlug.set(story.slug, already.id);
      continue;
    }

    const args = {
      provider,
      story,
      labels: [...story.labels, ...cohortLabels],
      idBySlug,
    };
    const entry = rewriting
      ? await rewriteInPlace({ ...args, rewriting })
      : await createOneStory({ ...args, idsByTitle });
    created.push(entry);
    idBySlug.set(story.slug, entry.id);
  }

  // Includes adopted ids, so a resume mirrors the whole cohort (idempotent).
  const dependencyEdges = await mirrorNativeDependencyEdges({
    provider,
    stories: list,
    idBySlug,
  });

  return {
    created,
    dependencyEdges,
    // Check the flag before advertising a `label:` filter that may match nothing.
    planRunLabel: cohortLabel,
    planRunLabelApplied: applyCohortLabel,
  };
}

/**
 * Terminal step: flip every created Story to `agent::ready`, so the label
 * means "fully persisted". Fails closed, but attempts every Story first — the
 * mapper absorbs its own rejection so the error names the complete set of ids
 * still needing the label.
 *
 * @param {object} args
 * @param {object} args.provider
 * @param {Array<{ id: number, slug: string }>} args.created
 * @returns {Promise<{ readied: number[] }>}
 */
export async function markStoriesReady({ provider, created }) {
  if (typeof provider?.updateTicket !== 'function') {
    throw new Error(
      '[plan-persist] provider does not expose updateTicket; cannot flip ' +
        'Stories to agent::ready.',
    );
  }
  const outcomes = await concurrentMap(
    created,
    async (story) => {
      try {
        await provider.updateTicket(story.id, {
          labels: { add: [AGENT_LABELS.READY] },
        });
        return { id: story.id, failure: null };
      } catch (err) {
        return {
          id: story.id,
          failure: `#${story.id} (${story.slug}): ${err.message}`,
        };
      }
    },
    { concurrency: FANOUT_CONCURRENCY },
  );
  const readied = outcomes
    .filter((outcome) => outcome.failure === null)
    .map((outcome) => outcome.id);
  const failed = outcomes
    .filter((outcome) => outcome.failure !== null)
    .map((outcome) => outcome.failure);
  if (failed.length > 0) {
    throw new Error(
      `[plan-persist] ${failed.length} Story(ies) were created with their ` +
        'plan comments but could not be flipped to agent::ready:\n' +
        `${failed.map((f) => `  - ${f}`).join('\n')}\n` +
        'They are invisible to /mandrel-deliver until the label lands. Re-run persist ' +
        '(it resumes rather than duplicating) or add the label by hand.',
    );
  }
  return { readied };
}
