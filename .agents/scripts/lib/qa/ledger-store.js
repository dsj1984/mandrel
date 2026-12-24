/**
 * Every write to a QA session ledger. An item is redacted before it is
 * validated and validated before it is written, and a line the ledger cannot
 * parse is carried through each rewrite as it stands.
 */

import fs from 'node:fs';
import path from 'node:path';

import { createAjv } from '../util/ajv.js';
import { writeFileAtomic } from '../util/atomic-write.js';
import { withFileLock } from '../util/file-lock.js';
import { parseLedgerLine } from './qa-session.js';
import { redactEvidence } from './redact-evidence.js';

const SCHEMA_URL = new URL(
  '../../../schemas/qa-ledger.schema.json',
  import.meta.url,
);

/** Set by the command or by triage, never by whoever captured the item. */
const RESERVED_FIELDS = Object.freeze(['id', 'disposition', 'routedTo']);

const ID_RE = /"id"\s*:\s*"L(\d+)"/g;

let validator = null;
function itemValidator() {
  validator ??= createAjv({ allErrors: true, strict: false }).compile(
    JSON.parse(fs.readFileSync(SCHEMA_URL, 'utf8')),
  );
  return validator;
}

/**
 * Every string in `value` redacted, at any depth. Other types pass through,
 * so a wrong-typed field still reaches the schema and is named by it.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function redactItem(value) {
  if (typeof value === 'string') return redactEvidence(value);
  if (Array.isArray(value)) return value.map(redactItem);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, redactItem(entry)]),
  );
}

/** @param {import('ajv').ErrorObject} err */
function describeError({ instancePath, params, message }) {
  if (params.missingProperty)
    return `\`${params.missingProperty}\` is required`;
  if (params.additionalProperty) {
    return `\`${params.additionalProperty}\` is not a ledger field`;
  }
  const field = instancePath.slice(1).replaceAll('/', '.');
  const allowed = params.allowedValues
    ? ` (${params.allowedValues.filter(Boolean).join(', ')})`
    : '';
  return `\`${field}\` ${message}${allowed}`;
}

/** @returns {string[]} What is wrong with a captured item, field by field. */
function problemsWith(input, id) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return ['is not an object'];
  }
  const problems = RESERVED_FIELDS.filter((key) => key in input).map(
    (key) => `\`${key}\` is set by the ledger, not by the item`,
  );
  if (input.title === undefined) problems.push('`title` is required');
  const validate = itemValidator();
  if (!validate({ ...input, id })) {
    problems.push(...validate.errors.map(describeError));
  }
  return problems;
}

/** Counts ids on lines that do not parse too, so none is ever reused. */
function highestId(raw) {
  return Math.max(0, ...[...raw.matchAll(ID_RE)].map((m) => Number(m[1])));
}

function readRaw(ledgerPath) {
  return fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : '';
}

function locked(ledgerPath, fn) {
  return withFileLock(`${ledgerPath}.lock`, fn);
}

/**
 * Append captured items. One bad item rejects them all and writes nothing.
 *
 * @param {string} ledgerPath
 * @param {object[]} inputs
 * @returns {object[]} The items as recorded.
 * @throws {Error} Naming each bad item by position and field.
 */
export function appendItems(ledgerPath, inputs) {
  const redacted = inputs.map(redactItem);
  const problems = redacted.flatMap((input, i) =>
    problemsWith(input, 'L1').map((problem) => `item ${i + 1}: ${problem}`),
  );
  if (problems.length > 0) {
    throw new Error(`nothing was recorded — ${problems.join('; ')}`);
  }
  if (redacted.length === 0) return [];
  return locked(ledgerPath, () => {
    const raw = readRaw(ledgerPath);
    const next = highestId(raw) + 1;
    const items = redacted.map((input, i) => ({
      id: `L${next + i}`,
      ...input,
    }));
    // A crashed run can leave a partial last line; joining it would lose both.
    const gap = raw.length > 0 && !raw.endsWith('\n') ? '\n' : '';
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(
      ledgerPath,
      gap + items.map((item) => `${JSON.stringify(item)}\n`).join(''),
    );
    return items;
  });
}

function assertOneEach(items, ids) {
  for (const id of ids) {
    const count = items.filter((item) => item.id === id).length;
    if (count !== 1) {
      throw new Error(
        `nothing was recorded — ${id} matches ${count} items on the ledger`,
      );
    }
  }
}

/** A linked item already has its Story; a new decision would file it twice. */
function assertUndecided(items, patches) {
  for (const { id, routedTo } of items) {
    if (routedTo && patches.has(id) && !patches.get(id).routedTo) {
      throw new Error(
        `nothing was recorded — ${id} already became #${routedTo.issue}`,
      );
    }
  }
}

/**
 * Merge a patch into each named item and rewrite the ledger atomically.
 *
 * @param {string} ledgerPath
 * @param {Map<string, object>} patches Patch per item id.
 * @param {(items: object[]) => void} [beforeWrite] Runs on the patched items
 *   once every id is known to be good; a throw leaves the ledger as it was.
 * @returns {object[]} The patched items, in ledger order.
 */
export function patchItems(ledgerPath, patches, beforeWrite = () => {}) {
  return locked(ledgerPath, () => {
    const lines = readRaw(ledgerPath)
      .split('\n')
      .map((text) => ({ text, item: parseLedgerLine(text) }));
    const items = lines.map((line) => line.item).filter(Boolean);
    assertOneEach(items, patches.keys());
    assertUndecided(items, patches);
    const patched = [];
    const next = lines.map(({ text, item }) => {
      const patch = item && patches.get(item.id);
      if (!patch) return text;
      patched.push({ ...redactItem(item), ...patch });
      return JSON.stringify(patched.at(-1));
    });
    beforeWrite(patched);
    writeFileAtomic(ledgerPath, next.join('\n'));
    return patched;
  });
}
