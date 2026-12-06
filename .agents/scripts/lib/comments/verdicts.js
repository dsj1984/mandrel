// Verdict files: schema and table validation, the trim-subset check, the
// effective verdict per comment, and the skeptic's batches.

import nodeFs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAjv } from '../util/ajv.js';
import { packBatches } from './batching.js';
import { commentBody } from './preclass.js';

const SCHEMA_PATH = fileURLToPath(
  new URL('../../../schemas/comment-verdict.schema.json', import.meta.url),
);

/** The category fixes the action; any other pair is a schema error. */
const ACTIONS = Object.freeze({
  valuable: ['keep', 'trim'],
  tautology: ['delete'],
  frivolous: ['delete'],
  stale: ['delete', 'trim'],
  excuse: ['delete'],
  'decision-record': ['keep', 'delete'],
});
const SKEPTIC_CATEGORIES = Object.freeze([
  'excuse',
  'decision-record',
  'stale',
]);

let validateShape;
function shapeErrors(doc) {
  validateShape ??= createAjv({ allErrors: true }).compile(
    JSON.parse(nodeFs.readFileSync(SCHEMA_PATH, 'utf8')),
  );
  if (validateShape(doc)) return [];
  return validateShape.errors.map(
    (e) => `${e.instancePath || '/'} ${e.message}`,
  );
}

function decisionActionError(v) {
  if (v.category !== 'decision-record' || !v.decision) return null;
  const expected = v.decision.significant ? 'delete' : 'keep';
  return v.action === expected
    ? null
    : `decision-record with significant=${v.decision.significant} takes ${expected}`;
}

function verdictErrors(v) {
  const errors = [];
  if (!ACTIONS[v.category].includes(v.action)) {
    errors.push(`${v.category} cannot take ${v.action}`);
  }
  if ((v.action === 'trim') !== (typeof v.text === 'string')) {
    errors.push('text is required with trim and forbidden otherwise');
  }
  if ((v.category === 'excuse') !== Boolean(v.excuse)) {
    errors.push('excuse is required for excuse and forbidden otherwise');
  }
  if ((v.category === 'decision-record') !== Boolean(v.decision)) {
    errors.push('decision is required for decision-record only');
  }
  const decision = decisionActionError(v);
  if (decision) errors.push(decision);
  return errors.map((e) => `${v.id}: ${e}`);
}

function idErrors(verdicts, batchIds) {
  const seen = new Set();
  const errors = [];
  for (const { id } of verdicts) {
    if (seen.has(id)) errors.push(`${id}: duplicate verdict`);
    else if (!batchIds.has(id)) errors.push(`${id}: not in the batch`);
    seen.add(id);
  }
  for (const id of batchIds) {
    if (!seen.has(id)) errors.push(`${id}: no verdict`);
  }
  return errors;
}

/**
 * @param {unknown} doc a parsed verdict file
 * @param {Set<string>} batchIds the ids the batch holds
 * @returns {string[]} empty when the file is valid
 */
function validateVerdictFile(doc, batchIds) {
  const shape = shapeErrors(doc);
  if (shape.length > 0) return shape;
  return [
    ...idErrors(doc.verdicts, batchIds),
    ...doc.verdicts.flatMap(verdictErrors),
  ];
}

function wordCounts(text) {
  const counts = new Map();
  const words = commentBody(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}_$@]+/gu);
  for (const word of words ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

/**
 * A trim may only remove words: every word of `trimmed` occurs at least as
 * often in `original`. Case and comment delimiters are ignored.
 *
 * @param {string} original
 * @param {string} trimmed
 */
export function isWordSubset(original, trimmed) {
  const have = wordCounts(original);
  for (const [word, count] of wordCounts(trimmed)) {
    if ((have.get(word) ?? 0) < count) return false;
  }
  return true;
}

function readJson(fs, file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readBatches(fs, dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^batch-\d+\.json$/.test(name))
    .sort()
    .map((name) => readJson(fs, path.join(dir, name)))
    .filter(Boolean);
}

/**
 * Read one pass's verdicts against its batches.
 *
 * @param {string} runDir
 * @param {'classify' | 'skeptic'} pass
 * @param {typeof nodeFs} [fs]
 * @returns {{ verdicts: Map<string, object>, missing: string[], invalid: Array<{ batch: string, errors: string[] }> }}
 */
export function loadPass(runDir, pass, fs = nodeFs) {
  const [batchDir, verdictDir] =
    pass === 'classify'
      ? ['batches', 'verdicts']
      : ['skeptic', 'skeptic-verdicts'];
  const out = { verdicts: new Map(), missing: [], invalid: [] };
  for (const batch of readBatches(fs, path.join(runDir, batchDir))) {
    const file = path.join(runDir, verdictDir, `${batch.batch}.json`);
    if (!fs.existsSync(file)) {
      out.missing.push(batch.batch);
      continue;
    }
    const ids = new Set(batch.comments.map((c) => c.id));
    const doc = readJson(fs, file);
    const errors = doc ? validateVerdictFile(doc, ids) : ['not valid JSON'];
    if (errors.length > 0) out.invalid.push({ batch: batch.batch, errors });
    else for (const v of doc.verdicts) out.verdicts.set(v.id, v);
  }
  return out;
}

/**
 * The verdict that governs each comment: the skeptic's where one exists. A
 * consequential classifier verdict the skeptic has not confirmed governs
 * nothing, so its comment is kept and listed as `unreviewed`.
 *
 * @param {string} runDir
 * @param {typeof nodeFs} [fs]
 */
export function effectiveVerdicts(runDir, fs = nodeFs) {
  const classify = loadPass(runDir, 'classify', fs);
  const skeptic = loadPass(runDir, 'skeptic', fs);
  const unreviewed = [...classify.verdicts.values()]
    .filter(
      (v) =>
        SKEPTIC_CATEGORIES.includes(v.category) && !skeptic.verdicts.has(v.id),
    )
    .map((v) => v.id);
  const verdicts = new Map([...classify.verdicts, ...skeptic.verdicts]);
  for (const id of unreviewed) verdicts.delete(id);
  return { verdicts, unreviewed, classify, skeptic };
}

/**
 * Batches for the maker-blind skeptic: only the consequential categories, the
 * claimed category kept and the classifier's reason dropped.
 *
 * @param {string} runDir
 * @param {Map<string, object>} verdicts the classifier's
 * @param {typeof nodeFs} [fs]
 */
export function buildSkepticBatches(runDir, verdicts, fs = nodeFs) {
  const entries = readBatches(fs, path.join(runDir, 'batches'))
    .flatMap((batch) => batch.comments)
    .filter((c) => SKEPTIC_CATEGORIES.includes(verdicts.get(c.id)?.category))
    .map((c) => ({ ...c, claimed: verdicts.get(c.id).category }));
  return packBatches(entries);
}
