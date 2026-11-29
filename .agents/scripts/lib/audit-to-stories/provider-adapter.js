/**
 * Adapt the configured issue provider into the dedup read ports and the bound
 * write ports `--wire-edges` needs.
 */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { searchSemanticCandidates } from '../findings/semantic-issue-search.js';
import { normaliseIssueHit } from './issues-file.js';

/**
 * Test-only seam: `AUDIT_TO_STORIES_PROVIDER_FIXTURE` names a module whose
 * default export replaces the whole provider adapter, so the real CLI runs
 * with no network.
 *
 * @returns {Promise<object|null>}
 */
async function loadFixtureProvider() {
  const fixturePath = process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE;
  if (!fixturePath) return null;
  const mod = await import(pathToFileURL(fixturePath).href);
  return mod.default ?? null;
}

/**
 * Why the live provider could not be adapted. A typed reason lets
 * `--wire-edges`, which cannot degrade, name the missing precondition.
 */
class ProviderUnavailableError extends Error {
  /**
   * @param {'no-config'|'provider-construction-failed'|'no-search-port'} reason
   * @param {string} detail
   */
  constructor(reason, detail) {
    super(detail);
    this.name = 'ProviderUnavailableError';
    this.reason = reason;
  }
}

/**
 * List issues once per label (the REST `labels` filter is an AND, we need an
 * OR) and merge them deduplicated. The list endpoint has a far larger
 * rate-limit budget than search.
 *
 * @param {object} provider
 * @param {string[]} labels
 * @returns {Promise<Array<object>>}
 */
async function listIssuesForLabels(provider, labels) {
  const seen = new Map();
  for (const label of labels) {
    const issues = await provider.listIssuesByLabel({
      state: 'all',
      labels: label,
    });
    for (const raw of issues ?? []) {
      const hit = normaliseIssueHit(raw);
      if (!seen.has(hit.number)) seen.set(hit.number, hit);
    }
  }
  return [...seen.values()];
}

/**
 * The dedupe module's read ports, adapted here so it holds no provider-shape
 * knowledge.
 *
 * @param {object} provider
 * @param {{ owner: string, repo: string }} coords
 * @returns {{ findIssuesByFingerprint: Function, listAuditIssues: Function,
 *   searchCandidates: Function }}
 */
function buildDedupPorts(provider, { owner, repo }) {
  return {
    async findIssuesByFingerprint(sha) {
      const hits = await provider.searchIssues({ query: sha, owner, repo });
      return (hits ?? []).map(normaliseIssueHit);
    },
    /**
     * Every Issue carrying one of the run's `audit::*` labels, for the
     * fingerprint index. `null` (no list port) falls back to per-finding search.
     *
     * @param {string[]} labels
     * @returns {Promise<Array<object>|null>}
     */
    async listAuditIssues(labels) {
      if (typeof provider.listIssuesByLabel !== 'function') return null;
      return listIssuesForLabels(provider, labels);
    },
    async searchCandidates(finding) {
      const search = async (query) => {
        if (!query || query.trim().length === 0) return [];
        const hits = await provider.searchIssues({ query, owner, repo });
        return (hits ?? []).map(normaliseIssueHit);
      };
      return searchSemanticCandidates(finding, { search });
    },
  };
}

/**
 * The provider's write ports, **bound** — `GitHubProvider` delegates off
 * `this`, so an unbound reference throws. A missing port is omitted, not
 * stubbed, so the wire step's per-port degradation still sees it.
 *
 * @param {object} provider
 * @returns {Record<string, Function>}
 */
function bindWritePorts(provider) {
  const ports = {};
  for (const name of PROVIDER_WRITE_PORTS) {
    if (typeof provider[name] === 'function') {
      ports[name] = provider[name].bind(provider);
    }
  }
  return ports;
}

/** The provider ports `--wire-edges` needs on the far side of the adapter. */
const PROVIDER_WRITE_PORTS = [
  'updateTicket',
  'getTicket',
  'getDependencyWriteContext',
];

/**
 * @param {{ createProviderImpl?: Function, resolveConfigImpl?: Function }} seams
 * @returns {Promise<{ config: object, provider: object }>}
 * @throws {ProviderUnavailableError}
 */
async function constructProvider({ createProviderImpl, resolveConfigImpl }) {
  let config;
  try {
    const resolveConfig =
      resolveConfigImpl ??
      (await import('../config-resolver.js')).resolveConfig;
    config = resolveConfig();
  } catch (err) {
    throw new ProviderUnavailableError(
      'no-config',
      `resolving the project config failed: ${err.message}`,
    );
  }
  if (!config?.github?.owner || !config?.github?.repo) {
    throw new ProviderUnavailableError(
      'no-config',
      'github.owner and github.repo must both be set in .agentrc.json',
    );
  }
  try {
    const createProvider =
      createProviderImpl ??
      (await import('../provider-factory.js')).createProvider;
    return { config, provider: createProvider(config) };
  } catch (err) {
    throw new ProviderUnavailableError(
      'provider-construction-failed',
      `constructing the configured provider failed: ${err.message}`,
    );
  }
}

/**
 * Adapt the configured provider: dedup read ports plus bound write ports.
 *
 * @param {{ createProviderImpl?: Function, resolveConfigImpl?: Function }} [seams]
 * @returns {Promise<object>} the adapter (never null).
 * @throws {ProviderUnavailableError} when no live provider could be adapted.
 */
export async function loadProvider({
  createProviderImpl,
  resolveConfigImpl,
} = {}) {
  const fixture = await loadFixtureProvider();
  if (fixture) return fixture;
  const { config, provider } = await constructProvider({
    createProviderImpl,
    resolveConfigImpl,
  });
  if (typeof provider.searchIssues !== 'function') {
    throw new ProviderUnavailableError(
      'no-search-port',
      'the configured provider exposes no searchIssues port',
    );
  }
  return {
    ...buildDedupPorts(provider, {
      owner: config.github.owner,
      repo: config.github.repo,
    }),
    ...bindWritePorts(provider),
  };
}

/**
 * Soft-fail `loadProvider` for dedup, which degrades to create-only and warns.
 *
 * @param {{ createProviderImpl?: Function, resolveConfigImpl?: Function }} [seams]
 * @returns {Promise<object|null>}
 */
export async function loadProviderOrNull(seams = {}) {
  try {
    return await loadProvider(seams);
  } catch (_) {
    return null;
  }
}
