/**
 * Story body schema validator. String bodies (the canonical serialized form)
 * are parsed before checking. Requires a non-empty `goal`, `acceptance` and
 * `changes`; `references` is optional. A path entry is whatever the body
 * parser accepts. `verify` is not scored. Errors are batched into one throw.
 */

import {
  parsePathEntry,
  parse as parseStoryBody,
  StoryBodyParseError,
} from '../story-body/story-body.js';

/**
 * Non-Stories and empty bodies are skipped; string bodies are NOT.
 */
function shouldSkipTicket(ticket) {
  if (!ticket) return true;
  if (ticket.type !== 'story') return true;
  const body = ticket.body;
  if (body == null) return true;
  if (typeof body === 'string' && body.trim() === '') return true;
  return false;
}

/**
 * @param {object} ticket Story whose body passed `shouldSkipTicket`.
 * @returns {{ body: object|null, error: string|null }} Mutually exclusive.
 */
function resolveStructuredBody(ticket) {
  const raw = ticket.body;
  if (typeof raw !== 'string') {
    return { body: raw, error: null };
  }
  const prefix = `Story "${ticket.title}" (${ticket.slug})`;
  try {
    return { body: parseStoryBody(raw).body, error: null };
  } catch (err) {
    const reason =
      err instanceof StoryBodyParseError ? err.message : String(err);
    return {
      body: null,
      error: `${prefix}: body string could not be parsed as a structured Story body: ${reason}`,
    };
  }
}

const CONTRACT_FIELDS = Object.freeze(['acceptance', 'verify']);

/**
 * Fall back to top-level `acceptance[]` / `verify[]` (the preferred authoring
 * shape): assembly syncs them into the body only after validation. A
 * disagreeing body section is left to the sync, which fails closed.
 */
function resolveContractFieldsFromTopLevel(ticket, bodyObject) {
  const resolved = { ...bodyObject };
  for (const field of CONTRACT_FIELDS) {
    const bodyValue = Array.isArray(resolved[field]) ? resolved[field] : [];
    if (bodyValue.length > 0) continue;
    const topLevel = Array.isArray(ticket?.[field]) ? ticket[field] : [];
    if (topLevel.length === 0) continue;
    resolved[field] = topLevel.map(String);
  }
  return resolved;
}

export function validateTaskBodyShape(ticket) {
  const prefix = `Story "${ticket.title}" (${ticket.slug})`;
  const { body: parsed, error } = resolveStructuredBody(ticket);
  if (error !== null) {
    return [error];
  }
  if (parsed === null || typeof parsed !== 'object') {
    return [`${prefix}: body must be an object, got ${typeof parsed}.`];
  }
  const body = resolveContractFieldsFromTopLevel(ticket, parsed);
  const errors = [];
  if (typeof body.goal !== 'string' || body.goal.trim() === '') {
    errors.push(`${prefix}: body.goal must be a non-empty string.`);
  }
  errors.push(...collectChangesErrors(prefix, body.changes));
  errors.push(...collectAcceptanceErrors(prefix, body.acceptance));
  errors.push(...collectReferencesErrors(prefix, body.references));
  return errors;
}

/**
 * @param {unknown} entry
 * @returns {string|null} Why the entry names no path, or `null` when it does.
 */
function pathEntryProblem(entry) {
  if (
    typeof entry !== 'string' &&
    (entry === null || typeof entry !== 'object')
  )
    return `not a path: ${JSON.stringify(entry)}`;
  try {
    return parsePathEntry(entry) === null ? 'an empty path' : null;
  } catch (err) {
    if (err instanceof StoryBodyParseError) return err.message;
    throw err;
  }
}

/**
 * @param {'changes'|'references'} field
 * @param {unknown[]} entries
 */
function collectPathErrors(prefix, field, entries) {
  return entries
    .map(pathEntryProblem)
    .filter((problem) => problem !== null)
    .map(
      (problem) =>
        `${prefix}: body.${field} entry must be a path (a removal is {"path": "<path>", "assumption": "deletes"}): ${problem}`,
    );
}

function collectChangesErrors(prefix, rawChanges) {
  const changes = Array.isArray(rawChanges) ? rawChanges : [];
  return changes.length === 0
    ? [`${prefix}: body.changes must list at least one bullet.`]
    : collectPathErrors(prefix, 'changes', changes);
}

function collectReferencesErrors(prefix, rawReferences) {
  if (rawReferences === undefined || rawReferences === null) return [];
  if (!Array.isArray(rawReferences)) {
    return [
      `${prefix}: body.references must be an array of paths when present, got ${typeof rawReferences}.`,
    ];
  }
  return collectPathErrors(prefix, 'references', rawReferences);
}

function collectAcceptanceErrors(prefix, rawAcceptance) {
  const acceptance = Array.isArray(rawAcceptance) ? rawAcceptance : [];
  if (acceptance.length === 0) {
    return [
      `${prefix}: acceptance must list at least one criterion — author it at the ticket's top level (preferred) or in the body's ## Acceptance section.`,
    ];
  }
  return [];
}

export function collectTaskBodyErrors(tickets) {
  const errors = [];
  for (const ticket of tickets) {
    if (shouldSkipTicket(ticket)) continue;
    errors.push(...validateTaskBodyShape(ticket));
  }
  return errors;
}

export function validateTaskBodies(tickets) {
  const errs = collectTaskBodyErrors(tickets);
  if (errs.length === 0) return tickets;
  throw new Error(
    `[Decomposer] ${errs.length} story body schema violation(s):\n${errs.map((e) => `  - ${e}`).join('\n')}`,
  );
}
