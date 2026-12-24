import { normalizeOwnedProvenance } from '../findings/provenance-field.js';
import { detectCycle } from '../Graph.js';
import { isExternalDependencyRef } from './plan-persist/external-deps.js';
import { assertStoryBodiesParse } from './story-body-gate.js';

function indexTicketsBySlug(tickets) {
  const ticketBySlug = new Map();
  const stories = [];
  const slugAdjacency = new Map();
  for (const t of tickets) {
    if (t.slug) {
      if (ticketBySlug.has(t.slug)) {
        throw new Error(
          `Cross-Validation Failed: Duplicate slug "${t.slug}" — slugs must be unique across the backlog. Colliding titles: "${ticketBySlug.get(t.slug).title}" and "${t.title}".`,
        );
      }
      ticketBySlug.set(t.slug, t);
    }
    // External `#<id>` refs are tracker issues, not graph nodes — no cycle.
    slugAdjacency.set(
      t.slug,
      (t.depends_on ?? []).filter((d) => !isExternalDependencyRef(d)),
    );
    if (t.type === 'story') stories.push(t);
  }
  return { ticketBySlug, stories, slugAdjacency };
}

function assertAllTicketsAreStories({ tickets, stories }) {
  const nonStories = (tickets ?? []).filter((t) => t.type !== 'story');
  if (nonStories.length > 0) {
    const list = nonStories
      .map((t) => `"${t.title}" (${t.slug ?? '<no slug>'}, type: ${t.type})`)
      .join(', ');
    throw new Error(
      `Cross-Validation Failed: ${nonStories.length} ticket(s) are not Stories: ${list}. ` +
        'The 2-tier hierarchy (Epic → Story) admits type "story" only — there is no Feature or Task tier.',
    );
  }
  if (stories.length === 0)
    throw new Error(
      'Cross-Validation Failed: Backlog must contain at least one Story.',
    );
}

/**
 * Only `acceptance[]` is required: a Story with no criterion is
 * unimplementable, while an empty `verify[]` is merely a warning.
 */
function hasInlineAcceptance(story) {
  if (story === null || typeof story !== 'object') return false;
  const { acceptance } = story;
  return Array.isArray(acceptance) && acceptance.length > 0;
}

function assertEveryStoryHasInlineContract({ stories }) {
  const missing = stories.filter((s) => !hasInlineAcceptance(s));
  if (missing.length === 0) return;
  const list = missing.map((s) => `"${s.title}" (${s.slug})`).join(', ');
  throw new Error(
    `Cross-Validation Failed: ${missing.length} Story/Stories lack an inline acceptance contract: ${list}. Every Story must carry a non-empty top-level acceptance[] — the outcomes a PR reviewer confirms once it lands.`,
  );
}

const QUOTED_RE = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const DISCARD_RE = /\|\|\s*(?:true|:|break|continue)(?=\s*(?:$|;|done\b|\)))/m;
const LOOP_RE = /(?:^|[;&|(]|\bdo|\bthen)\s*(?:for|while|until)\s/m;
const FAILING_EXIT_RE = /\bexit\s+(?:[1-9]\d*|\$\?)/;

/**
 * True when a verify command can exit 0 after its check failed: a failure
 * branch that discards status, or a loop (status = last iteration's) with no
 * failing `exit`. Quoted strings are ignored. `|| echo …` passes on purpose.
 */
function discardsExitStatus(entry) {
  const code = String(entry ?? '').replace(QUOTED_RE, "''");
  if (DISCARD_RE.test(code)) return true;
  return LOOP_RE.test(code) && !FAILING_EXIT_RE.test(code);
}

function assertVerifyKeepsExitStatus({ stories }) {
  const offenders = stories.flatMap((s) =>
    (Array.isArray(s.verify) ? s.verify : [])
      .filter((entry) => typeof entry === 'string' && discardsExitStatus(entry))
      .map((entry) => `  - ${s.slug}: ${entry}`),
  );
  if (offenders.length === 0) return;
  throw new Error(
    `Cross-Validation Failed: ${offenders.length} verify[] entry/entries can exit 0 after a failure:\n${offenders.join('\n')}\n\n` +
      'Fail the entry with `|| exit 1` instead of discarding the status.',
  );
}

function collectMissingVerifyWarnings(stories) {
  return (stories ?? [])
    .filter((s) => !Array.isArray(s?.verify) || s.verify.length === 0)
    .map(
      (s) =>
        `Story "${s.slug ?? s.title ?? '<unknown>'}" lists no verify[] entry — ` +
        'the handoff has no mechanical check to ' +
        'run. Add the exact command or test path unless the ' +
        'Story genuinely has none.',
    );
}

/**
 * Fail malformed `provenance` here: at the stamper a silent drop looks like a
 * Story owning nothing. Absent is valid (inherits the seed-wide union).
 *
 * @param {{ stories: object[] }} args
 */
function assertStoryProvenanceShape({ stories }) {
  const violations = [];
  for (const story of stories) {
    try {
      normalizeOwnedProvenance(story?.provenance, story?.slug ?? '<unknown>');
    } catch (err) {
      violations.push(`  - ${err.message}`);
    }
  }
  if (violations.length === 0) return;
  throw new Error(
    `Cross-Validation Failed: ${violations.length} Story provenance field(s) ` +
      `are malformed:\n${violations.join('\n')}\n\nAuthor provenance as ` +
      '{ "fingerprints": ["<40-char sha1>"], "semanticKeys": ["<area␟path>"] }, ' +
      'or omit it entirely to inherit the seed-wide union.',
  );
}

function assertNoUnknownDeps({ tickets, ticketBySlug }) {
  const unknownDeps = [];
  for (const t of tickets) {
    for (const depSlug of t.depends_on ?? []) {
      // External refs resolve against the tracker at persist.
      if (isExternalDependencyRef(depSlug)) continue;
      if (!ticketBySlug.has(depSlug)) {
        unknownDeps.push({ slug: t.slug, title: t.title, dep: depSlug });
      }
    }
  }
  if (unknownDeps.length === 0) return;
  const list = unknownDeps
    .map((u) => `"${u.title}" (${u.slug}) → "${u.dep}"`)
    .join(', ');
  throw new Error(
    `Cross-Validation Failed: ${unknownDeps.length} depends_on reference(s) use unknown slugs: ${list}. Every slug in depends_on must match a slug present in the backlog.`,
  );
}

function assertAcyclic(slugAdjacency) {
  const cycle = detectCycle(slugAdjacency);
  if (cycle) {
    throw new Error(
      `Cross-Validation Failed: Circular dependency detected: ${cycle.join(' → ')}.`,
    );
  }
}

/**
 * Structural checks on the ticket set; every violation throws.
 *
 * @param {object[]} tickets
 * @returns {object[] & { warnings: string[] }} The same array, with the
 *   warnings as a non-enumerable property.
 */
export function validateAndNormalizeTickets(tickets) {
  const { ticketBySlug, stories, slugAdjacency } = indexTicketsBySlug(tickets);

  assertAllTicketsAreStories({ tickets, stories });
  assertEveryStoryHasInlineContract({ stories });
  assertVerifyKeepsExitStatus({ stories });
  assertStoryProvenanceShape({ stories });
  assertNoUnknownDeps({ tickets, ticketBySlug });
  assertAcyclic(slugAdjacency);
  assertStoryBodiesParse({ tickets });

  Object.defineProperty(tickets, 'warnings', {
    value: collectMissingVerifyWarnings(stories),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return tickets;
}

export const _internal = {
  assertStoryBodiesParse,
  indexTicketsBySlug,
  assertAllTicketsAreStories,
  assertEveryStoryHasInlineContract,
  assertVerifyKeepsExitStatus,
  discardsExitStatus,
  assertStoryProvenanceShape,
  assertNoUnknownDeps,
  assertAcyclic,
  hasInlineAcceptance,
  collectMissingVerifyWarnings,
};
