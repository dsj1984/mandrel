/**
 * Add the module-mocks flag to a `node --test` verify entry whose files use
 * `mock.module`, which fails as written without it, and report each rewrite
 * rather than refusing.
 *
 * @module lib/orchestration/plan-persist/verify-flag-repair
 */

import { parseVerifyEntry, withModuleMockFlag } from '../verify-credit.js';

/**
 * @param {unknown} entry
 * @param {string} cwd
 * @returns {string|null} The rewritten entry, or null when it stays as is.
 */
function repairEntry(entry, cwd) {
  if (typeof entry !== 'string') return null;
  const { command } = parseVerifyEntry(entry);
  const next = withModuleMockFlag(command, cwd);
  return next === command ? null : entry.replace(command, next);
}

/**
 * A string body is parsed later, so its bullet must match the top-level
 * entry or the contract sync refuses the mismatch.
 *
 * @param {string} body
 * @param {Map<string, string>} rewrites
 * @returns {string}
 */
function repairStringBody(body, rewrites) {
  return body
    .split('\n')
    .map((line) => {
      const bullet = /^(\s*[-*]\s+)(.*?)\s*$/.exec(line);
      const to = bullet && rewrites.get(bullet[2]);
      return to ? `${bullet[1]}${to}` : line;
    })
    .join('\n');
}

/**
 * @param {object} surface
 * @param {string} cwd
 * @param {Map<string, string>} rewrites Mutated: original entry → rewrite.
 * @returns {void}
 */
function repairSurface(surface, cwd, rewrites) {
  if (!Array.isArray(surface.verify)) return;
  surface.verify = surface.verify.map((entry) => {
    const to = repairEntry(entry, cwd);
    if (to === null) return entry;
    rewrites.set(entry, to);
    return to;
  });
}

/**
 * Covers the top-level array, a structured body and a string body. Mutates
 * `tickets` in place.
 *
 * @param {object[]} tickets
 * @param {{ cwd: string }} opts
 * @returns {Array<{ kind: 'verify-flag', slug: string, from: string, to: string }>}
 */
export function addModuleMockFlags(tickets, { cwd }) {
  const repairs = [];
  for (const ticket of Array.isArray(tickets) ? tickets : []) {
    if (!ticket || typeof ticket !== 'object' || ticket.type !== 'story') {
      continue;
    }
    const slug = ticket.slug ?? ticket.title ?? '<unknown>';
    const rewrites = new Map();
    repairSurface(ticket, cwd, rewrites);
    const body = ticket.body;
    if (body && typeof body === 'object') repairSurface(body, cwd, rewrites);
    if (typeof body === 'string' && rewrites.size > 0) {
      ticket.body = repairStringBody(body, rewrites);
    }
    for (const [from, to] of rewrites) {
      repairs.push({ kind: 'verify-flag', slug, from, to });
    }
  }
  return repairs;
}

/**
 * @param {{ slug: string, from: string, to: string }} repair
 * @returns {string}
 */
export function renderVerifyFlagRepair({ slug, from, to }) {
  return `Story "${slug}": verify[] entry "${from}" runs a mock.module test file — rewritten to "${to}" so it passes as written.`;
}
