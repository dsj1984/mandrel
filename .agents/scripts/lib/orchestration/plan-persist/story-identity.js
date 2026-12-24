/**
 * Plan-persist identities: the per-Story content fingerprint the resume path
 * adopts by, and the retired `plan-run::` label prefix.
 */

import { createHash } from 'node:crypto';

/**
 * Retired grouping label. Nothing applies one; persist drops an authored one
 * and strips an old one from a ticket it rewrites, so leftovers do not spread.
 */
export const PLAN_RUN_LABEL_PREFIX = 'plan-run::';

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
 */
export function planStoryFingerprint({ slug, title, body = '' }) {
  return createHash('sha256')
    .update(`${slug}\u0000${title}\u0000${body}`)
    .digest('hex')
    .slice(0, PLAN_FINGERPRINT_LENGTH);
}

export function planFingerprintMarker(fingerprint) {
  return `<!-- ${PLAN_FINGERPRINT_MARKER_PREFIX} ${fingerprint} -->`;
}

const PLAN_FINGERPRINT_MARKER_RE = new RegExp(
  `<!--\\s*${PLAN_FINGERPRINT_MARKER_PREFIX}\\s*([0-9a-f]+)\\s*-->`,
);

/**
 * The single marker reader, shared by the resume index and the create-retry
 * probe so they never disagree on "already created".
 */
export function extractPlanFingerprint(body) {
  if (typeof body !== 'string') return null;
  const match = body.match(PLAN_FINGERPRINT_MARKER_RE);
  return match ? match[1] : null;
}
