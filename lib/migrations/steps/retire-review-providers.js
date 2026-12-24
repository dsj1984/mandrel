/**
 * Take the review providers Mandrel no longer has out of a project's pinned
 * `delivery.codeReview.providers`. The retired-key list cannot: a name here is
 * a value in a list, and the schema refuses a name it does not know.
 */

import nodeFs from 'node:fs';
import {
  AGENTRC_FILENAMES,
  readAgentrcConfig,
  stripKey,
  writeAgentrcConfig,
} from '../helpers/retire-agentrc-key.js';

const PROVIDERS_PATH = ['delivery', 'codeReview', 'providers'];
const REMOVED_PROVIDERS = ['native', 'security-review', 'ultrareview'];

/** `manualPrompt: true` marked an entry that only printed a suggestion. */
const isRemoved = (entry) =>
  REMOVED_PROVIDERS.includes(entry?.name) || entry?.manualPrompt === true;

const isStale = (entry) =>
  isRemoved(entry) || Object.hasOwn(entry ?? {}, 'manualPrompt');

function providersOf(config) {
  const providers = config?.delivery?.codeReview?.providers;
  return Array.isArray(providers) ? providers : [];
}

/** A kept entry loses only the flag; it was off, so it changed nothing. */
function withoutFlag(entry) {
  if (!isStale(entry)) return entry;
  const { manualPrompt: _flag, ...rest } = entry;
  return rest;
}

export const retireReviewProviders = {
  version: '2.149.0',
  description:
    'take the removed review providers out of delivery.codeReview.providers',
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs }} [ctx] */
  detect(ctx) {
    const fsImpl = ctx?.fs ?? nodeFs;
    return AGENTRC_FILENAMES.some((name) =>
      providersOf(readAgentrcConfig(ctx, name, fsImpl)).some(isStale),
    );
  },
  /**
   * With no entry left the key goes too, which brings the default review back.
   *
   * @param {{ projectRoot?: string, fs?: typeof nodeFs, log?: (line: string) => void }} [ctx]
   */
  apply(ctx) {
    const fsImpl = ctx?.fs ?? nodeFs;
    const log = ctx?.log ?? console.log;
    for (const filename of AGENTRC_FILENAMES) {
      const config = readAgentrcConfig(ctx, filename, fsImpl);
      const providers = providersOf(config);
      if (!providers.some(isStale)) continue;
      const kept = providers.filter((e) => !isRemoved(e)).map(withoutFlag);
      if (kept.length > 0) config.delivery.codeReview.providers = kept;
      else stripKey(config, { path: PROVIDERS_PATH });
      writeAgentrcConfig(ctx, filename, config, fsImpl);
      for (const line of reportLines(providers, kept)) {
        log(`  ${filename} delivery.codeReview.providers: ${line}`);
      }
    }
  },
};

function reportLines(providers, kept) {
  const lines = providers
    .filter(isStale)
    .map((entry) =>
      isRemoved(entry)
        ? `removed ${JSON.stringify(entry)}`
        : `removed the manualPrompt flag from "${entry.name}"`,
    );
  return kept.length > 0
    ? lines
    : [...lines, 'nothing left, so the default model review applies'];
}
