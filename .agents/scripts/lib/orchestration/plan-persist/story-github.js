/**
 * Plan-persist GitHub I/O: the open-Story resume index, label ensure, and
 * native `blocked_by` mirroring — best-effort reads and writes that warn
 * rather than fail.
 */

import { applyBlockedByDependencies } from '../../../providers/github/blocked-by-add.js';
import { describeGhFailure } from '../../gh-exec.js';
import { Logger } from '../../Logger.js';
import { TYPE_LABELS } from '../../label-constants.js';
import { externalDependencyId } from './external-deps.js';
import { extractPlanFingerprint } from './story-identity.js';

/**
 * Index open Stories for resume. `byFingerprint` is the adoption key;
 * `idsByTitle` only warns (a title is not an identity). Best-effort: a
 * missing or failing listing degrades resume, not a first run, so it warns.
 *
 * @param {object} provider
 * @returns {Promise<{
 *   byFingerprint: Map<string, { id: number, title: string, url?: string }>,
 *   idsByTitle: Map<string, number[]>,
 * }>}
 */
export async function indexExistingStories(provider) {
  const byFingerprint = new Map();
  const idsByTitle = new Map();
  if (typeof provider?.listIssuesByLabel !== 'function') {
    Logger.warn(
      '[plan-persist] provider does not expose listIssuesByLabel — cannot ' +
        'check for Stories a previous persist already created. A re-run after ' +
        'a mid-creation failure may duplicate them.',
    );
    return { byFingerprint, idsByTitle };
  }
  let issues;
  try {
    issues = await provider.listIssuesByLabel({
      state: 'open',
      labels: TYPE_LABELS.STORY,
    });
  } catch (err) {
    Logger.warn(
      `[plan-persist] open-Story lookup failed (${err.message}) — proceeding ` +
        'without resume; a re-run may duplicate Stories.',
    );
    return { byFingerprint, idsByTitle };
  }
  for (const issue of Array.isArray(issues) ? issues : []) {
    const id = Number(issue?.number ?? issue?.id);
    if (!Number.isInteger(id)) continue;
    const title = issue?.title ?? '';
    if (title !== '') {
      idsByTitle.set(title, [...(idsByTitle.get(title) ?? []), id]);
    }
    const fingerprint = extractPlanFingerprint(issue?.body);
    if (!fingerprint) continue;
    byFingerprint.set(fingerprint, {
      id,
      title,
      url: issue.html_url ?? issue.url ?? undefined,
    });
  }
  return { byFingerprint, idsByTitle };
}

/**
 * Probe `createIssue` runs before a retry POST: a create whose response was
 * lost already filed the issue, and the posted marker answers that from
 * server state. Best-effort — `null` lets the retry proceed.
 *
 * @param {{ provider: object, fingerprint: string }} args
 * @returns {Promise<object|null>}
 */
export async function findOpenStoryByPlanFingerprint({
  provider,
  fingerprint,
}) {
  if (typeof provider?.listIssuesByLabel !== 'function') return null;
  if (typeof fingerprint !== 'string' || fingerprint.length === 0) return null;
  let issues;
  try {
    issues = await provider.listIssuesByLabel({
      state: 'open',
      labels: TYPE_LABELS.STORY,
    });
  } catch {
    return null;
  }
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (extractPlanFingerprint(issue?.body) === fingerprint) return issue;
  }
  return null;
}

/**
 * Name a same-title open Story whose content differs, so the duplicate a fresh
 * create leaves behind is a visible decision rather than silent litter.
 *
 * @param {{ slug: string, title: string }} story
 * @param {Map<string, number[]>} idsByTitle
 */
export function warnOnDivergentSameTitleStory(story, idsByTitle) {
  const ids = idsByTitle.get(story.title) ?? [];
  if (ids.length === 0) return;
  Logger.warn(
    `[plan-persist] Story "${story.slug}": ${ids.length} open Story(ies) ` +
      `already carry this exact title (${ids.map((id) => `#${id}`).join(', ')}) ` +
      'but none match the authored content, so a new Story is being created ' +
      'rather than silently adopting a stale body. If that is an abandoned ' +
      'plan or a superseded draft, close it.',
  );
}

/**
 * Mirror sibling `depends_on` into native `blocked_by` edges. Non-fatal: the
 * `blocked by #N` body footer already carries the ordering.
 *
 * `applyBlockedByDependencies` indexes `slugToIssueNumber` by property access
 * and reads `dependsOn`, so the Map must be flattened to an object and the key
 * renamed — either miss silently skips every edge and reports success.
 *
 * @param {object} args
 * @param {object} args.provider
 * @param {Array<{ slug: string, depends_on: string[] }>} args.stories
 * @param {Map<string, number>} args.idBySlug
 * @returns {Promise<{ edgesAdded: number, edgesSkipped: number, edgesFailed: number, storiesProcessed: number }|null>}
 */
export async function mirrorNativeDependencyEdges({
  provider,
  stories,
  idBySlug,
}) {
  const withEdges = stories.filter((story) => story.depends_on.length > 0);
  if (withEdges.length === 0) return null;

  if (
    typeof provider?.getDependencyWriteContext !== 'function' ||
    typeof provider?.getTicket !== 'function'
  ) {
    Logger.warn(
      '[plan-persist] provider exposes no getDependencyWriteContext/getTicket — ' +
        'skipping native blocked_by edges. Ordering survives in the ' +
        '`blocked by #N` body footers.',
    );
    return null;
  }

  try {
    const { gh, owner, repo } = provider.getDependencyWriteContext();
    // An external `#<id>` ref needs only an identity entry here.
    const slugToIssueNumber = Object.fromEntries(idBySlug);
    for (const story of stories) {
      for (const entry of story.depends_on) {
        const externalId = externalDependencyId(entry);
        if (externalId !== null) slugToIssueNumber[entry.trim()] = externalId;
      }
    }
    const summary = await applyBlockedByDependencies({
      stories: stories.map((story) => ({
        slug: story.slug,
        dependsOn: story.depends_on,
      })),
      slugToIssueNumber,
      getTicket: (issueNumber) => provider.getTicket(issueNumber),
      owner,
      repo,
      gh,
    });
    if (summary.edgesFailed > 0) {
      Logger.warn(
        `[plan-persist] ${summary.edgesFailed} native blocked_by edge(s) could ` +
          'not be written. Ordering survives in the `blocked by #N` body ' +
          'footers; add the edges by hand if you want them in the GitHub UI.',
      );
    } else {
      Logger.info(
        `[plan-persist] native blocked_by edges: ${summary.edgesAdded} added, ` +
          `${summary.edgesSkipped} already present.`,
      );
    }
    return summary;
  } catch (err) {
    Logger.warn(
      `[plan-persist] native blocked_by mirroring failed (${err.message}) — ` +
        'ordering survives in the `blocked by #N` body footers.',
    );
    return null;
  }
}

/**
 * Ensure a label exists before it is applied (create-issue does not always
 * auto-create). Non-fatal: on failure the Stories are created without it,
 * since an unensured label could fail the create itself.
 *
 * @param {object} args
 * @param {object} args.provider
 * @param {string} args.label
 * @param {string} args.color
 * @param {string} args.description
 * @param {string} args.role
 * @returns {Promise<boolean>} Whether to apply the label.
 */
export async function ensurePersistLabel({
  provider,
  label,
  color,
  description,
  role,
}) {
  if (typeof provider?.ensureLabels !== 'function') {
    return true;
  }
  try {
    const result = await provider.ensureLabels([
      { name: label, color, description },
    ]);
    if (Array.isArray(result?.missing) && result.missing.includes(label)) {
      Logger.warn(
        `[plan-persist] ${role} label "${label}" could not be verified ` +
          'on the remote — creating the Stories without it. Add the label ' +
          'by hand if you want it.',
      );
      return false;
    }
    return true;
  } catch (err) {
    Logger.warn(
      `[plan-persist] ${role} label ensure failed (${describeGhFailure(err)})` +
        ' — creating the Stories without it. Add the label by hand if you ' +
        'want it.',
    );
    return false;
  }
}
