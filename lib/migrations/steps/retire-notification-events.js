/**
 * Take the event names Mandrel no longer sends out of a project's explicit
 * notification lists. The retired-key list cannot: a name here is a value in a
 * list, and the schema refuses a name it does not know.
 */

import nodeFs from 'node:fs';
import {
  AGENTRC_FILENAMES,
  readAgentrcConfig,
  writeAgentrcConfig,
} from '../helpers/retire-agentrc-key.js';

/** The retired names per list. Retiring another event is one more name. */
const RETIRED_EVENTS = Object.freeze({
  webhookEvents: ['coordination', 'merge.unlanded', 'merge.flip-failed'],
  commentEvents: ['state-transition'],
});

/**
 * The lists that still name a retired event, each with what stays in it.
 *
 * @returns {Array<{ list: string, removed: string[], kept: unknown[] }>}
 */
function staleLists(config) {
  const lists = config?.github?.notifications;
  return Object.entries(RETIRED_EVENTS).flatMap(([list, retired]) => {
    const events = lists?.[list];
    if (!Array.isArray(events)) return [];
    const removed = events.filter((name) => retired.includes(name));
    const kept = events.filter((name) => !retired.includes(name));
    return removed.length > 0 ? [{ list, removed, kept }] : [];
  });
}

export const retireNotificationEvents = {
  version: '2.149.0',
  description:
    'take the retired event names out of the github.notifications lists',
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs }} [ctx] */
  detect(ctx) {
    const fsImpl = ctx?.fs ?? nodeFs;
    return AGENTRC_FILENAMES.some(
      (name) => staleLists(readAgentrcConfig(ctx, name, fsImpl)).length > 0,
    );
  },
  /**
   * A list left empty stays as `[]`: that sends nothing, while a missing key
   * brings the defaults back.
   *
   * @param {{ projectRoot?: string, fs?: typeof nodeFs, log?: (line: string) => void }} [ctx]
   */
  apply(ctx) {
    const fsImpl = ctx?.fs ?? nodeFs;
    const log = ctx?.log ?? console.log;
    for (const filename of AGENTRC_FILENAMES) {
      const config = readAgentrcConfig(ctx, filename, fsImpl);
      const stale = staleLists(config);
      if (stale.length === 0) continue;
      for (const { list, removed, kept } of stale) {
        config.github.notifications[list] = kept;
        log(
          `  removed ${removed.join(', ')} from ${filename} github.notifications.${list}; nothing sends it any more`,
        );
      }
      writeAgentrcConfig(ctx, filename, config, fsImpl);
    }
  },
};
