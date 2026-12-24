/**
 * body-format-lints.js — SSOT for the deterministic lints that can reject an
 * authored Story body at persist time (rendered into the story-author prompt
 * so a first draft is lint-clean), plus the mechanical `## Changes` fix-it.
 *
 * Imports nothing: story-body.js imports this module, so importing it back
 * would create a cycle.
 */

/** The one label a path carries: this Story removes the file. */
export const DELETES = 'deletes';

/**
 * Written beside a path by older versions; open Stories and hand-written
 * drafts still carry them. Accepted and dropped.
 */
const RETIRED_LABELS = new Set(['creates', 'refactors-existing', 'exists']);

/**
 * @param {unknown} raw
 * @returns {'deletes'|null|undefined} `null` for a plain path, `undefined` for
 *   an unknown word: a mistyped `deletes` must be refused, not dropped.
 */
export function readPathLabel(raw) {
  if (raw === DELETES) return DELETES;
  return raw == null || RETIRED_LABELS.has(raw) ? null : undefined;
}

/**
 * The one definition of a path bullet, shared by the story-body parser and
 * the persist repair pass (which cannot import each other). Any single
 * non-whitespace token, optionally backtick-wrapped — this admits route
 * segments (`app/[slug]/page.tsx`) and extensionless files (`Makefile`) while
 * whitespace still marks prose.
 */
const BARE_PATH_TOKEN_RE = /^(?:`([^\s`]+)`|([^\s`]+))$/;

/**
 * @param {unknown} raw
 * @returns {string|null} The path, with any wrapping backticks peeled.
 */
export function matchBarePathToken(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(BARE_PATH_TOKEN_RE);
  return match ? (match[1] ?? match[2]) : null;
}

/**
 * Prose (carries whitespace) versus a single non-path token — distinct
 * failures with distinct fixes.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isProseBullet(raw) {
  return typeof raw === 'string' && /\s/.test(raw.trim());
}

// Deliberately loose: a false positive only yields an unhelpful fix-it.
const PATH_LIKE_RE = /[\w@*-]*[/.][\w@./*-]*[\w*/]/;

/**
 * The first path-shaped token of a rejected bullet, or `null`.
 *
 * @param {unknown} raw
 * @returns {string|null} e.g. `src/app.js`.
 */
export function suggestPathEntryFix(raw) {
  if (typeof raw !== 'string') return null;
  return raw.match(PATH_LIKE_RE)?.[0] ?? null;
}

/**
 * @typedef {object} BodyFormatLint
 * @property {string}  id          Stable identifier (also the prompt anchor).
 * @property {string}  summary
 * @property {string}  badExample
 * @property {string}  goodExample
 * @property {boolean} autoFixable Whether a refused persist emits a fix-it.
 */

/**
 * Only rules that still refuse; warnings live elsewhere.
 *
 * @type {ReadonlyArray<BodyFormatLint>}
 */
export const BODY_FORMAT_LINTS = Object.freeze([
  {
    id: 'goal-non-empty',
    summary: 'The body opens with a non-empty `## Goal` sentence.',
    badExample: '"goal": ""',
    goodExample:
      '"goal": "Exchange short-lived JWTs so sessions survive a restart."',
    autoFixable: false,
  },
  {
    id: 'changes-path-entry-shape',
    summary:
      'Every `## Changes` and `## References` bullet names a path, never ' +
      'prose. Only a removal carries a label, `deletes`.',
    badExample: '- the routing module and its tests',
    goodExample: '- src/app.js',
    autoFixable: true,
  },
  {
    id: 'changes-non-empty',
    summary: 'At least one `## Changes` bullet.',
    badExample: '## Changes\n\n## Acceptance',
    goodExample: '"changes": ["src/app.js"]',
    autoFixable: false,
  },
  {
    id: 'acceptance-non-empty',
    summary: 'At least one `acceptance[]` item.',
    badExample: '"acceptance": []',
    goodExample: '"acceptance": ["`npm run build` exits 0"]',
    autoFixable: false,
  },
]);
