/**
 * Plan-persist identities: the `plan-run::` cohort label and the per-Story
 * content fingerprint the resume path adopts by.
 */

import { createHash } from 'node:crypto';

/**
 * Label prefix grouping the Stories one plan-persist run authored. Metadata
 * only: delivery never reads it as an ordering input.
 */
export const PLAN_RUN_LABEL_PREFIX = 'plan-run::';

export const PLAN_RUN_LABEL_COLOR = '#C5DEF5';

const PLAN_RUN_ID_LENGTH = 8;

/**
 * @param {string} id
 * @returns {string}
 */
export function normalizePlanRunId(id) {
  const token = String(id ?? '')
    .trim()
    .toLowerCase()
    .replace(/^plan-run::/, '')
    .replace(/[^a-z0-9._-]+/g, '-');
  if (!token) {
    throw new Error('plan-run id requires a non-empty planRunId');
  }
  return token;
}

/**
 * Never mints a random token — that would split a resumed persist's cohort
 * across two labels; derive the id via {@link derivePlanRunId}.
 *
 * @param {string} id
 * @returns {string}
 */
export function planRunLabel(id) {
  return `${PLAN_RUN_LABEL_PREFIX}${normalizePlanRunId(id)}`;
}

/**
 * Hash of the sorted per-Story fingerprints, so a resumed persist derives the
 * same label its adopted Stories already carry, independent of creation order.
 *
 * @param {string[]} fingerprints
 * @returns {string}
 */
export function derivePlanRunId(fingerprints) {
  const sorted = (Array.isArray(fingerprints) ? fingerprints : [])
    .map(String)
    .sort();
  return createHash('sha256')
    .update(sorted.join(' '))
    .digest('hex')
    .slice(0, PLAN_RUN_ID_LENGTH);
}

/**
 * Marker prefix stamped into every created body; the resume path adopts an
 * open Story whose marker matches.
 */
const PLAN_FINGERPRINT_MARKER_PREFIX = 'plan-story:';

const PLAN_FINGERPRINT_LENGTH = 16;

/**
 * Content identity of one authored Story: slug + title + the *assembled* body
 * (whose `depends_on` are still slugs, so it is stable across a run and its
 * resume). A hit means the open Story is byte-identical to what this run
 * would author; a reused slug/title or an edited `stories.json` misses and
 * gets a fresh Story instead of a stale adoption.
 *
 * The fields are joined on NUL separators, written as the `\u0000` escape and
 * never as a raw byte — a literal NUL would make git classify this file as
 * binary and silently drop its diffs. NUL cannot occur in any field, so the
 * join is unambiguous.
 *
 * @param {{ slug: string, title: string, body?: string }} story
 * @returns {string}
 */
export function planStoryFingerprint({ slug, title, body = '' }) {
  return createHash('sha256')
    .update(`${slug}\u0000${title}\u0000${body}`)
    .digest('hex')
    .slice(0, PLAN_FINGERPRINT_LENGTH);
}

/**
 * @param {string} fingerprint
 * @returns {string}
 */
export function planFingerprintMarker(fingerprint) {
  return `<!-- ${PLAN_FINGERPRINT_MARKER_PREFIX} ${fingerprint} -->`;
}

const PLAN_FINGERPRINT_MARKER_RE = new RegExp(
  `<!--\\s*${PLAN_FINGERPRINT_MARKER_PREFIX}\\s*([0-9a-f]+)\\s*-->`,
);

/**
 * The single marker reader, shared by the resume index and the create-retry
 * probe so they never disagree on "already created".
 *
 * @param {unknown} body
 * @returns {string|null}
 */
export function extractPlanFingerprint(body) {
  if (typeof body !== 'string') return null;
  const match = body.match(PLAN_FINGERPRINT_MARKER_RE);
  return match ? match[1] : null;
}
