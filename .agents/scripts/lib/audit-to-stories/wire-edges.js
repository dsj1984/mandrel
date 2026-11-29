/**
 * `--wire-edges`: resolve a plan's group edges to `blocked by #N` footers on
 * the Stories the create pass opened.
 */

import fs from 'node:fs';
import { loadProvider } from './provider-adapter.js';
import { wireAuditStoryEdges } from './wire-dependencies.js';

/**
 * The unmet precondition, keyed by `loadProvider`'s refusal reason.
 * `--wire-edges` cannot degrade, so its error must name which one.
 */
const WIRE_EDGES_PRECONDITIONS = {
  'no-config': 'github.owner and github.repo are not both set in .agentrc.json',
  'provider-construction-failed':
    'the configured provider could not be constructed — check GH_TOKEN / gh auth',
  'no-search-port': 'the configured provider exposes no issue ports',
  'fixture-no-write-port':
    'AUDIT_TO_STORIES_PROVIDER_FIXTURE names a fixture provider with no updateTicket port',
};

/**
 * @param {string} reason  A `ProviderUnavailableError.reason`, `'fixture-no-write-port'`,
 *   or `'unknown'` for a refusal that carried no reason at all.
 * @param {string} [detail]
 * @returns {Error}
 */
function wireEdgesPreconditionError(reason, detail) {
  const named =
    WIRE_EDGES_PRECONDITIONS[reason] ??
    `the provider could not be loaded (${reason})`;
  return new Error(
    '--wire-edges needs a provider exposing updateTicket to rewrite the ' +
      `Story bodies with their \`blocked by #N\` footers, but ${named}.` +
      (detail ? ` [${detail}]` : ''),
  );
}

/**
 * Second pass after `--emit-stories`: given the opened `groupKey →
 * issueNumber` map, re-render each Story with `blocked by #N` footers, mirror
 * them as native `blocked_by`. Writes nothing to disk.
 *
 * @param {object} params
 * @param {object} params.plan   A `--scan` plan envelope.
 * @param {Record<string, number>} params.issueByGroupKey
 * @param {object} [deps]
 * @param {Function} [deps.loadProviderImpl]
 * @param {Function} [deps.wireImpl]
 * @returns {Promise<object>} the wiring summary.
 */
export async function wireEdges({ plan, issueByGroupKey }, deps = {}) {
  const { loadProviderImpl = loadProvider, wireImpl = wireAuditStoryEdges } =
    deps;
  const groups = (plan.classifications ?? [])
    .filter((c) => c.action === 'create')
    .map((c) => c.group);

  let provider;
  try {
    provider = await loadProviderImpl();
  } catch (err) {
    throw wireEdgesPreconditionError(err.reason ?? 'unknown', err.message);
  }
  if (typeof provider?.updateTicket !== 'function') {
    throw wireEdgesPreconditionError('fixture-no-write-port');
  }
  return wireImpl({
    groups,
    edges: plan.edges ?? [],
    issueByGroupKey,
    provider,
    updateBody: (issueNumber, body) =>
      provider.updateTicket(issueNumber, { body }),
  });
}

/**
 * `--ids`: inline JSON `{ groupKey: issueNumber }` or a path to one.
 *
 * @param {string|undefined} raw
 * @returns {Record<string, number>}
 */
export function parseIssueMap(raw) {
  if (!raw) {
    throw new Error(
      '--wire-edges requires --ids \'{"<groupKey>": <issueNumber>, ...}\' ' +
        '(or a path to a JSON file with that shape) — the issue numbers the ' +
        'create pass opened. Without them there is nothing to resolve the ' +
        'group edges against.',
    );
  }
  const text = raw.trimStart().startsWith('{')
    ? raw
    : fs.readFileSync(raw, 'utf8');
  const parsed = JSON.parse(text);
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(
        `--ids: "${key}" maps to ${JSON.stringify(value)}, which is not a positive issue number.`,
      );
    }
    out[key] = n;
  }
  return out;
}
