/** Adapt the configured issue provider into the one read port dedup needs. */

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { normaliseIssueHit } from './issues-file.js';

/**
 * Test-only seam: `AUDIT_TO_STORIES_PROVIDER_FIXTURE` names a module whose
 * default export replaces the whole provider adapter, so the real CLI runs
 * with no network.
 */
async function loadFixtureProvider() {
  const fixturePath = process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE;
  if (!fixturePath) return null;
  const mod = await import(pathToFileURL(fixturePath).href);
  return mod.default ?? null;
}

/**
 * List issues once per label (the REST `labels` filter is an AND, we need an
 * OR) and merge them deduplicated.
 *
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
 * @param {{ createProviderImpl?: Function, resolveConfigImpl?: Function }} seams
 * @returns {Promise<object>} the configured provider.
 * @throws {Error} when none can be built, or it cannot list issues by label.
 */
async function constructProvider({ createProviderImpl, resolveConfigImpl }) {
  const resolveConfig =
    resolveConfigImpl ?? (await import('../config-resolver.js')).resolveConfig;
  const config = resolveConfig();
  if (!config?.github?.owner || !config?.github?.repo) {
    throw new Error('github.owner and github.repo must both be set');
  }
  const createProvider =
    createProviderImpl ??
    (await import('../provider-factory.js')).createProvider;
  const provider = createProvider(config);
  if (typeof provider.listIssuesByLabel !== 'function') {
    throw new Error('the configured provider cannot list issues by label');
  }
  return provider;
}

/**
 * `null` when no provider could be adapted: the scan then goes on unchecked
 * and warns. A listing that fails later is not softened here.
 *
 * @param {{ createProviderImpl?: Function, resolveConfigImpl?: Function }} [seams]
 * @returns {Promise<{ listAuditIssues: (labels: string[]) => Promise<Array<object>> }|null>}
 */
export async function loadProviderOrNull(seams = {}) {
  try {
    const fixture = await loadFixtureProvider();
    if (fixture) return fixture;
    const provider = await constructProvider(seams);
    return {
      listAuditIssues: (labels) => listIssuesForLabels(provider, labels),
    };
  } catch (_) {
    return null;
  }
}
