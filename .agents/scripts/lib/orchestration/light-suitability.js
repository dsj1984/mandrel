/**
 * lib/orchestration/light-suitability.js — pure `/deliver-light` decision
 * core (no git/PR/label mutation). Nothing the caller declares about its own
 * size decides: the gate reads risk off predicted paths, and the diff backstop
 * the handoff runs is the only size block.
 *
 * @module lib/orchestration/light-suitability
 */

import { slugifyLabel } from '../util/slug.js';
import { deriveStoryShape, SHAPE_CODES } from './complexity-gate.js';
import { deriveChangeLevel } from './review-depth.js';
import {
  containsTypeHeader,
  splitConventionalSubject,
} from './single-story-close/phases/conventional-subject.js';

/**
 * The sensitive-path classes the light path refuses, read by both the gate
 * and the backstop. Every other class proceeds light: its derived level is
 * still `high`, so close still buys the deep review. Not a config key.
 */
export const LIGHT_REFUSING_SENSITIVE_CLASSES = Object.freeze([
  'security',
  'billing',
  'data-migration',
]);

function selectRefusingClasses(classes) {
  return Array.isArray(classes)
    ? classes.filter((c) => LIGHT_REFUSING_SENSITIVE_CLASSES.includes(c))
    : [];
}

/**
 * Read from the risk shape, not the recorded `code`: first-hit reporting can
 * hide a risk rule behind a fixable one.
 *
 * @param {{ shape?: { sensitiveClasses?: unknown, migrationSpan?: unknown } }} [decision]
 *   A {@link deriveStoryShape} return value.
 * @returns {{
 *   present: boolean,
 *   code: string|null,
 *   classes: string[],
 *   reason: string|null,
 * }}
 */
function deriveUnwaivableRisk(decision) {
  const shape = decision?.shape ?? null;
  const classes = selectRefusingClasses(shape?.sensitiveClasses);
  if (classes.length > 0) {
    return {
      present: true,
      code: SHAPE_CODES.SENSITIVE_PATH,
      classes,
      reason:
        `un-waivable: the predicted footprint intersects sensitive-path ` +
        `class(es) ${classes.join(', ')} — this is risk, not size, so no ` +
        `re-slicing or shrinking satisfies it and the ` +
        `diff backstop would refuse the same footprint after the work is ` +
        `finished; take this to /mandrel-plan now`,
    };
  }
  if (shape?.migrationSpan === true) {
    return {
      present: true,
      code: SHAPE_CODES.MIGRATION_SPAN,
      classes: [],
      reason:
        `un-waivable: the predicted footprint pairs a migration with its ` +
        `consumers — this is risk, not size, so no re-slicing ` +
        `satisfies it; take this to /mandrel-plan now`,
    };
  }
  return { present: false, code: null, classes: [], reason: null };
}

/**
 * Implementation-half ceilings (companions exempt). `maxImplLines` bounds
 * ADDED lines, so a deletion-heavy simplification is not over-size;
 * `maxImplChurn` (additions + deletions) is the wide tripwire a mass
 * deletion still meets. `maxImplFiles` matches `DEFAULT_DIFF_WIDTH.softFiles`.
 * Constants: a widenable ceiling fails silently.
 */
export const LIGHT_DIFF_CEILINGS = Object.freeze({
  maxImplLines: 1000,
  maxImplChurn: 5000,
  maxImplFiles: 15,
});

/**
 * A malformed ceiling falls back to the default, never widens or zeroes.
 */
function normalizeCeiling(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

/**
 * @param {{ maxImplLines?: unknown, maxImplChurn?: unknown, maxImplFiles?: unknown }} [ceilings]
 * @returns {{ maxImplLines: number, maxImplChurn: number, maxImplFiles: number }}
 */
function resolveDiffCeilings(ceilings) {
  return {
    maxImplLines: normalizeCeiling(
      ceilings?.maxImplLines,
      LIGHT_DIFF_CEILINGS.maxImplLines,
    ),
    maxImplChurn: normalizeCeiling(
      ceilings?.maxImplChurn,
      LIGHT_DIFF_CEILINGS.maxImplChurn,
    ),
    maxImplFiles: normalizeCeiling(
      ceilings?.maxImplFiles,
      LIGHT_DIFF_CEILINGS.maxImplFiles,
    ),
  };
}

/**
 * Refuses only on un-waivable risk; size is bounded later by
 * {@link checkLightDiffBackstop}.
 *
 * @param {{
 *   predictedChanges?: unknown,
 *   injectedRules?: object,
 *   selectSensitivePathClassesFn?: Function,
 * }} [args]
 * @returns {{
 *   suitable: boolean,
 *   shape: ReturnType<typeof deriveStoryShape>,
 *   unwaivable: ReturnType<typeof deriveUnwaivableRisk>,
 *   reasons: string[],
 * }}
 */
export function deriveLightSuitability({
  predictedChanges,
  injectedRules,
  selectSensitivePathClassesFn,
} = {}) {
  const shape = deriveStoryShape({
    changes: predictedChanges,
    injectedRules,
    selectSensitivePathClassesFn,
  });
  const unwaivable = deriveUnwaivableRisk(shape);
  const reasons = [`shape: ${shape.reasons[0]}`];
  if (unwaivable.present) reasons.push(unwaivable.reason);
  return { suitable: !unwaivable.present, shape, unwaivable, reasons };
}

/**
 * @param {{
 *   suitability?: { suitable?: boolean, reasons?: string[] },
 * }} [args]
 * @returns {{
 *   action: 'proceed-light'|'escalate-plan',
 *   reasons: string[],
 * }}
 */
export function resolveLightGateOutcome({ suitability } = {}) {
  const reasons = Array.isArray(suitability?.reasons)
    ? [...suitability.reasons]
    : [];

  if (suitability?.suitable === true) {
    return {
      action: 'proceed-light',
      reasons: [
        ...reasons,
        "no un-waivable risk rule fired — proceed light; the handoff's diff backstop bounds the actual change set",
      ],
    };
  }

  return {
    action: 'escalate-plan',
    reasons: [
      ...reasons,
      'an un-waivable risk rule fired — fails closed to /mandrel-plan (never silently proceeds light)',
    ],
  };
}

/**
 * One class per blocked verdict; readers split only on the friction category
 * derived from it. Kept coarse so repeats of one cause coalesce.
 *
 * @typedef {{ reason: string, refusalClass: string }} Objection
 */
export const LIGHT_REFUSAL_CLASSES = Object.freeze({
  CHANGE_SET_UNKNOWN: 'change-set-unknown',
  /** Enumerated-empty: the caller commits and re-runs, nothing is refused. */
  NOTHING_COMMITTED: 'nothing-committed',
  SENSITIVE_PATH: 'sensitive-path',
  SENSITIVITY_UNKNOWN: 'sensitivity-unknown',
  MAGNITUDE_UNKNOWN: 'magnitude-unknown',
  OVER_CEILING: 'over-ceiling',
});

/**
 * Re-check the ACTUAL diff; anything unmeasurable blocks. `changedFiles` is
 * the full set — a companion exempt from the count is never exempt from
 * risk. Shares close's `deriveChangeLevel`, so gate and backstop agree.
 *
 * @param {{
 *   changedFiles?: unknown,
 *   magnitude?: { implFiles?: number, implLines?: number, implAdded?: number }|null,
 *   ceilings?: { maxImplLines?: number, maxImplChurn?: number, maxImplFiles?: number },
 *   injectedRules?: object,
 *   selectSensitivePathClassesFn?: Function,
 * }} [args]
 * @returns {{
 *   blocked: boolean,
 *   level: 'low'|'high'|null,
 *   classes: string[],
 *   fileCount: number|null,
 *   magnitude: { implFiles: number, implLines: number, implAdded: number }|null,
 *   ceilings: { maxImplLines: number, maxImplChurn: number, maxImplFiles: number },
 *   refusalClass: string|null,
 *   reasons: string[],
 * }}
 */
export function checkLightDiffBackstop({
  changedFiles,
  magnitude,
  ceilings,
  injectedRules,
  selectSensitivePathClassesFn,
} = {}) {
  const resolved = resolveDiffCeilings(ceilings);
  const files = Array.isArray(changedFiles)
    ? changedFiles.filter((f) => typeof f === 'string' && f.trim() !== '')
    : null;

  if (files === null || files.length === 0) {
    return {
      blocked: true,
      level: null,
      classes: [],
      fileCount: files === null ? null : 0,
      magnitude: null,
      ceilings: resolved,
      ...describeNoFiles(files),
    };
  }

  const { level, classes } = deriveChangeLevel({
    changedFiles: files,
    injectedRules,
    selectSensitivePathClassesFn,
  });
  const measured = normalizeMagnitude(magnitude);

  const objections = [
    ...describeSensitivity({ level, classes }),
    ...describeMagnitude(measured, resolved),
  ];

  const blocked = objections.length > 0;
  return {
    blocked,
    level,
    classes,
    fileCount: files.length,
    magnitude: measured,
    ceilings: resolved,
    // Order is precedence: sensitivity wins over magnitude, since a ceiling
    // is recalibratable and a sensitive path is not.
    refusalClass: blocked ? objections[0].refusalClass : null,
    reasons: blocked
      ? objections.map((objection) => objection.reason)
      : [
          `diff is light: ${measured.implAdded} added implementation line(s) ≤ ${resolved.maxImplLines} ` +
            `(${measured.implLines} changed ≤ ${resolved.maxImplChurn}) ` +
            `across ${measured.implFiles} implementation file(s) ≤ ${resolved.maxImplFiles} ` +
            `(${files.length} file(s) total, companions exempt), no refusing sensitive-path class — safe to land`,
        ],
  };
}

/** `null` is a diff git could not read: nothing about it is known. */
function describeNoFiles(files) {
  return files === null
    ? {
        refusalClass: LIGHT_REFUSAL_CLASSES.CHANGE_SET_UNKNOWN,
        reasons: [
          'the actual change set could not be read — cannot verify the diff is light; escalate to /mandrel-plan',
        ],
      }
    : {
        refusalClass: LIGHT_REFUSAL_CLASSES.NOTHING_COMMITTED,
        reasons: ['the branch changes no file against its base'],
      };
}

/**
 * A missing or malformed `implAdded` falls back to `implLines`: churn is
 * never smaller than additions, so the fallback can only over-count.
 *
 * @returns {{ implFiles: number, implLines: number, implAdded: number }|null}
 */
function normalizeMagnitude(magnitude) {
  const implFiles = magnitude?.implFiles;
  const implLines = magnitude?.implLines;
  if (!Number.isFinite(implFiles) || !Number.isFinite(implLines)) return null;
  if (implFiles < 0 || implLines < 0) return null;
  return {
    implFiles: Math.floor(implFiles),
    implLines: Math.floor(implLines),
    implAdded: Math.floor(resolveImplAdded(magnitude.implAdded, implLines)),
  };
}

function resolveImplAdded(added, implLines) {
  const valid = Number.isFinite(added) && added >= 0 && added <= implLines;
  return valid ? added : implLines;
}

/**
 * @param {{ level: 'low'|'high'|null, classes: string[] }} derived
 * @returns {Objection[]}
 */
function describeSensitivity({ level, classes }) {
  const refusing = selectRefusingClasses(classes);
  if (refusing.length > 0) {
    return [
      {
        refusalClass: LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH,
        reason: `diff intersects sensitive-path class(es) ${refusing.join(', ')} — escalate to /mandrel-plan (do not land light)`,
      },
    ];
  }
  if (level === null) {
    return [
      {
        refusalClass: LIGHT_REFUSAL_CLASSES.SENSITIVITY_UNKNOWN,
        reason:
          'sensitive-path classification unavailable — cannot verify the diff is non-sensitive; escalate to /mandrel-plan',
      },
    ];
  }
  return [];
}

/**
 * @param {{ implFiles: number, implLines: number, implAdded: number }|null} measured
 * @param {{ maxImplLines: number, maxImplChurn: number, maxImplFiles: number }} ceilings
 * @returns {Objection[]}
 */
function describeMagnitude(measured, ceilings) {
  if (measured === null) {
    return [
      {
        refusalClass: LIGHT_REFUSAL_CLASSES.MAGNITUDE_UNKNOWN,
        reason:
          'change magnitude could not be measured (unreadable or unparseable numstat) — cannot verify the diff is light; escalate to /mandrel-plan',
      },
    ];
  }
  const objections = [];
  const lines = describeLineCeiling(measured, ceilings);
  if (lines) objections.push(lines);
  if (measured.implFiles > ceilings.maxImplFiles) {
    objections.push(
      overCeiling(
        `spans ${measured.implFiles} implementation file(s)`,
        'maxImplFiles',
        ceilings.maxImplFiles,
      ),
    );
  }
  return objections;
}

/**
 * Added lines first; churn only when additions are within their ceiling, so
 * one over-size diff reports one line objection.
 *
 * @param {{ implLines: number, implAdded: number }} measured
 * @param {{ maxImplLines: number, maxImplChurn: number }} ceilings
 * @returns {Objection|null}
 */
function describeLineCeiling(measured, ceilings) {
  if (measured.implAdded > ceilings.maxImplLines) {
    return overCeiling(
      `adds ${measured.implAdded} implementation line(s)`,
      'maxImplLines',
      ceilings.maxImplLines,
    );
  }
  if (measured.implLines > ceilings.maxImplChurn) {
    return overCeiling(
      `changes ${measured.implLines} implementation line(s)`,
      'maxImplChurn',
      ceilings.maxImplChurn,
    );
  }
  return null;
}

/**
 * @returns {Objection}
 */
function overCeiling(measured, name, limit) {
  return {
    refusalClass: LIGHT_REFUSAL_CLASSES.OVER_CEILING,
    reason: `diff ${measured} (> ${name} ${limit}) — escalate to /mandrel-plan (do not land light)`,
  };
}

/** Marks a receipt Story's body, so the handoff knows to measure its diff. */
export const LIGHT_RECEIPT_MARKER = '<!-- light-receipt -->';

const ACCEPTANCE_HEADING_RE = /^## Acceptance\s*$/m;

/**
 * Whether an issue body is a light receipt's. The marker counts only on a line
 * of its own from the acceptance list on: a planned Story that quotes it in
 * its prose is not a receipt.
 */
export function isLightReceipt(body) {
  const lists = body.slice(Math.max(0, body.search(ACCEPTANCE_HEADING_RE)));
  return lists.split('\n').some((line) => line.trim() === LIGHT_RECEIPT_MARKER);
}

const RECEIPT_SLUG_MAX = 48;

function slugifyPrompt(text) {
  return slugifyLabel(text, {
    max: RECEIPT_SLUG_MAX,
    fallback: 'light-change',
  });
}

/** The finished Story title's limit: git hosts fold a longer subject line. */
export const RECEIPT_TITLE_MAX = 72;

/**
 * `#<n>`, `<n>` or a number → positive issue number, else `null`.
 */
function normalizeAmends(amends) {
  if (typeof amends === 'number' && Number.isInteger(amends) && amends > 0) {
    return amends;
  }
  if (typeof amends === 'string') {
    const match = amends.trim().match(/^#?(\d+)$/);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Strip every leading type and mention of the amended issue, in any order,
 * keeping the first type header.
 *
 * @returns {{ header: string|null, description: string }}
 */
function peelTitleLead(title, amendsId) {
  const mention = new RegExp(
    `^(?:amends? #${amendsId}(?!\\d):?|#${amendsId}:)\\s+`,
    'i',
  );
  let header = null;
  let description = title;
  let before;
  do {
    before = description;
    description = description.replace(mention, '');
    const typed = splitConventionalSubject(description);
    if (typed) {
      header ??= typed.header;
      description = typed.description;
    }
  } while (description !== before);
  return { header, description };
}

/**
 * Put the amended issue after the title's type, so the title stays a
 * conventional subject and close adds no second type. The finished title is
 * what is checked: no list of wordings to strip is ever complete.
 */
function nameAmendedIssue(title, amendsId) {
  const { header, description } = peelTitleLead(title, amendsId);
  const mentions = new RegExp(`#${amendsId}(?!\\d)`, 'g');
  const count = (`${header ?? ''} ${description}`.match(mentions) ?? []).length;
  if (count > 1 || containsTypeHeader(description)) {
    throw new Error(
      `[deliver-light] --title cannot be used for an amendment: "${title}" ` +
        `names #${amendsId} more than once, or has a type that is not ` +
        'lowercase at its start. Nothing was created; pass --title ' +
        `"<type>: <outcome>" and the script adds "amend #${amendsId}:"`,
    );
  }
  const lead = header === null ? '' : `${header} `;
  if (count === 1) return `${lead}${description}`;
  return `${lead}${header === null ? 'Amend' : 'amend'} #${amendsId}: ${description}`;
}

/**
 * The receipt Story's title from the one the agent wrote. Throws on a missing
 * or over-limit title and never cuts one: the squash makes it permanent.
 *
 * @param {{ title?: unknown, amends?: unknown }} args
 * @returns {string}
 */
export function resolveReceiptTitle({ title, amends }) {
  const text =
    typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (text === '') {
    throw new Error(
      '[deliver-light] --title <text> is required: write one line that says ' +
        'what the change does, such as "fix: give the shared button a visible ' +
        `outline" (at most ${RECEIPT_TITLE_MAX} characters)`,
    );
  }
  const amendsId = normalizeAmends(amends);
  const full = amendsId === null ? text : nameAmendedIssue(text, amendsId);
  const length = [...full].length;
  if (length > RECEIPT_TITLE_MAX) {
    const counted =
      amendsId === null
        ? ''
        : `, counting the words that name #${amendsId} ("${full}")`;
    throw new Error(
      `[deliver-light] --title is too long: the Story title is ${length} ` +
        `characters${counted} and the limit is ${RECEIPT_TITLE_MAX}. ` +
        'Nothing was created; pass a shorter --title',
    );
  }
  return full;
}

/**
 * @returns {Array<{ path: string }>}
 */
function toReceiptChanges(changedFiles) {
  const list = Array.isArray(changedFiles) ? changedFiles : [];
  const seen = new Set();
  const entries = [];
  for (const f of list) {
    if (typeof f !== 'string' || f.trim() === '' || seen.has(f.trim()))
      continue;
    seen.add(f.trim());
    entries.push({ path: f.trim() });
  }
  return entries;
}

/**
 * Minimal receipt Story in plan-persist's input shape; throws on an empty
 * prompt or an unusable title.
 *
 * @param {{
 *   title?: unknown,
 *   prompt?: unknown,
 *   changedFiles?: unknown,
 *   amends?: unknown,
 * }} [args]
 * @returns {{ slug: string, title: string, body: object, labels: string[] }}
 */
export function buildReceiptStoryTicket({
  title,
  prompt,
  changedFiles,
  amends,
} = {}) {
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (text === '') {
    throw new Error(
      '[light-suitability] a non-empty prompt is required to build a receipt Story',
    );
  }
  const amendsId = normalizeAmends(amends);
  const amendNote = amendsId !== null ? ` Amends #${amendsId}.` : '';

  return {
    slug: slugifyPrompt(text),
    title: resolveReceiptTitle({ title, amends }),
    labels: [],
    body: {
      goal: `${text}${amendNote}`,
      changes: toReceiptChanges(changedFiles),
      // One line: a list entry ends at its line break. Few shared words: the
      // duplicate check compares receipts by theirs.
      acceptance: [`This is done: ${text.replace(/\s+/g, ' ')}${amendNote}`],
      verify: ['npm test'],
    },
  };
}
