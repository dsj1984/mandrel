import { GitHubProvider } from '../providers/github.js';

/**
 * @param {{ gh?: object, verifyIdentity?: boolean }} [opts] test seams.
 * @returns {GitHubProvider}
 */
export function createProvider(config, opts = {}) {
  if (!config) {
    throw new Error(
      '[ProviderFactory] config is missing. ' +
        'Pass the resolved config from resolveConfig().',
    );
  }
  if (!config.github) {
    throw new Error(
      '[ProviderFactory] config has no "github" block. ' +
        'Add one with "owner" and "repo" to .agentrc.json.',
    );
  }
  return new GitHubProvider(config.github, opts);
}
