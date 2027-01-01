#!/usr/bin/env node

/**
 * resolve-stories.js — resolve Story ids into the
 * `{ stories, dag, done, unmetBlockers }` envelope `/mandrel-deliver` sequences from, discovering the graph from live
 * state: footer `blocked by #N` edges union native `blocked_by` edges (read to
 * exhaustion, failing loud), plus each Story's footprint for the overlap
 * guard. Every blocker, in-set or foreign, is checked live, so one that landed
 * in an earlier run lands in `done[]`.
 *
 * Usage:
 *   node .agents/scripts/resolve-stories.js --ids 101,102
 *   node .agents/scripts/resolve-stories.js --ids 101-104        # inclusive range
 *   node .agents/scripts/resolve-stories.js --ids 101,102 --pretty
 *   node .agents/scripts/resolve-stories.js --ids 101 --no-native   # skip the dependencies API
 *   node .agents/scripts/resolve-stories.js --ids 101 --allow-unlabelled
 *   node .agents/scripts/resolve-stories.js --ids 101 --ignore-blockers
 *
 * Exit codes: 0 ok, 1 usage/resolution error, 3 the only Story in the set is
 * waiting on a blocker that is not done (the envelope is still printed).
 */

import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { Logger, routeAllOutputToStderr } from './lib/Logger.js';
import {
  isEpicTicket,
  nativeChildReader,
} from './lib/orchestration/epic-container.js';
import { expandEpicIds } from './lib/orchestration/epic-expansion.js';
import {
  buildStoriesEnvelope,
  parseIds,
  readNativeBlockedBy,
  toStoryRecord,
  withTicketCache,
} from './lib/orchestration/resolve-stories.js';
import { stageTitle } from './lib/orchestration/run-session-title.js';
import {
  FETCH_CONCURRENCY,
  primeFromListing,
} from './lib/orchestration/ticket-reads.js';
import {
  judgeLoneStory,
  listUnmetBlockers,
  resolveForeignBlockers,
} from './lib/orchestration/unmet-blockers.js';
import { createProvider } from './lib/provider-factory.js';
import { concurrentMap } from './lib/util/concurrent-map.js';
import { paginateRest } from './providers/github/request-helpers.js';

export {
  buildStoriesEnvelope,
  // Re-exported, not redefined: expansion and the Epic rollup must share one
  // reader or an Epic becomes expandable but unclosable.
  nativeChildReader,
  parseIds,
  readNativeBlockedBy,
  toStoryRecord,
};

const HELP = `\
Usage:
  resolve-stories.js --ids <n,n,...> [--pretty] [--no-native] [--ignore-blockers]

Resolve Story ids into the { stories, dag, done, unmetBlockers, sessionTitle }
envelope /mandrel-deliver sequences from. Dependencies are discovered from live
state: body edges union native blocked_by edges, with every blocker (in-set or
foreign) resolved against its real issue state. unmetBlockers[] lists each
blocker outside the set that is not done:
{ id, state: "open" | "unreadable", blocks: [<story id>] }.

Options:
  --ids <csv>    Comma-separated Story issue numbers. Required. A token may be
                 a single id (4922) or an inclusive dash range (4922-4926);
                 ranges expand in place and dedupe against the rest. A
                 container Epic id expands to its open child Stories, and may
                 be mixed with Story ids.
  --pretty       Pretty-print the JSON envelope.
  --no-native    Skip the native blocked_by read (body edges only).
  --allow-unlabelled
                 Resolve a Story carrying no agent::* label. Without it such a
                 Story is refused: the audit sweep files Stories without one on
                 purpose, and delivering one means dispatching a worker at
                 unenriched audit prose. Route it through /mandrel-plan first.
  --ignore-blockers
                 Exit 0 with a warning when the only Story in the set has a
                 blocker that is not done, instead of exit 3.
  --help         Show this help.

Exit codes:
  0  resolved
  1  usage or resolution error
  3  the set holds one Story, and a blocker of it is not done. The envelope is
     still printed; stderr names each blocker and the two ways on. A larger
     set exits 0: deliver-run.js reports that case as wedged.
`;

/**
 * @returns {{ provider: object, config: object }}
 */
export function resolveStoriesProvider({
  resolveConfigFn = resolveConfig,
  createProviderFn = createProvider,
} = {}) {
  const config = resolveConfigFn();
  return { provider: createProviderFn(config), config };
}

/** @param {Array<{ epicId: number, childIds: number[] }>} expansions */
function announceEpics(expansions) {
  for (const { epicId, childIds } of expansions) {
    Logger.info(
      `[resolve-stories] Epic #${epicId} → ${childIds.length} open Story(ies): ` +
        childIds.map((c) => `#${c}`).join(', '),
    );
  }
}

/**
 * Container Epics expand to their open child Stories first; fails on the
 * first id that is not a deliverable Story.
 *
 * @param {{ allowUnlabelled?: boolean,
 *   onExpanded?: (expansions: object[], ids: number[]) => void }} [options]
 *   `onExpanded` sees each Epic's children and the resulting ids, and may throw.
 */
export async function fetchStories(
  provider,
  ids,
  { allowUnlabelled, onExpanded = announceEpics } = {},
) {
  const {
    ids: resolvedIds,
    tickets,
    expansions,
  } = await expandEpicIds({
    ids,
    getTicket: (id) => provider.getTicket(id),
    readNativeChildIds: nativeChildReader(provider),
    warn: (m) => Logger.warn(m),
  });

  onExpanded(expansions, resolvedIds);

  return resolvedIds.map((id, i) =>
    toStoryRecord(tickets[i], id, { allowUnlabelled }),
  );
}

/**
 * `paginate` must walk every page; stopping at one silently drops gates. A
 * Story whose blocker total is a known 0 has no edge to read.
 *
 * @returns {Promise<Map<number, number[]>>}
 */
export async function readNativeEdges({
  provider,
  stories,
  owner,
  repo,
  paginate = paginateRest,
  warn = (m) => Logger.warn(m),
}) {
  const entries = await concurrentMap(
    stories.filter((story) => story.blockedByTotal !== 0),
    async (story) => [
      story.id,
      await readNativeBlockedBy({
        gh: provider._gh,
        owner,
        repo,
        issueNumber: story.id,
        paginate,
        warn,
      }),
    ],
    { concurrency: FETCH_CONCURRENCY },
  );
  return new Map(entries);
}

/**
 * Foreign blockers read off a provisional graph that warns once about what
 * the final envelope will drop silently.
 */
async function foreignBlockersFor({ provider, stories, nativeEdges }) {
  const provisional = buildStoriesEnvelope({
    stories,
    nativeEdges,
    warn: (m) => Logger.warn(m),
  });
  return resolveForeignBlockers({
    provider,
    dag: provisional.dag,
    inSetIds: new Set(stories.map((s) => s.id)),
  });
}

/**
 * @param {{ ids: string, native?: boolean, pretty?: boolean,
 *   allowUnlabelled?: boolean, ignoreBlockers?: boolean }} args
 * @param {{ provider: object, config: object,
 *   stdout?: { write(s: string): void }, stderr?: { write(s: string): void } }} deps
 * @returns {Promise<number>} Exit code.
 */
export async function runResolveStories(
  args,
  { provider, config, stdout = process.stdout, stderr = process.stderr },
) {
  const { native = true, pretty = false, allowUnlabelled } = args;
  const ids = parseIds(args.ids);
  provider = withTicketCache(provider);
  await primeFromListing(provider, ids);
  const owner = config.github?.owner;
  const repo = config.github?.repo;

  const stories = await fetchStories(provider, ids, { allowUnlabelled });
  const nativeEdges = native
    ? await readNativeEdges({ provider, stories, owner, repo })
    : new Map();

  const foreign = await foreignBlockersFor({ provider, stories, nativeEdges });
  const envelope = buildStoriesEnvelope({
    stories,
    nativeEdges,
    foreignDone: foreign.done,
    warn: () => {},
  });
  envelope.unmetBlockers = listUnmetBlockers(envelope, foreign.unreadable);
  const firstTicket = await provider.getTicket(ids[0]);
  envelope.sessionTitle = stageTitle(config, 'deliver', {
    ids,
    ticketTitle: firstTicket?.title,
    epic: isEpicTicket(firstTicket),
  });

  stdout.write(`${JSON.stringify(envelope, null, pretty ? 2 : 0)}\n`);
  return judgeLoneStory(envelope, { ...args, ids }, stderr);
}

/**
 * @param {Record<string, unknown>} values
 * @returns {{ ids: string, native: boolean, pretty: boolean,
 *   allowUnlabelled: boolean, ignoreBlockers: boolean }}
 */
function toRunOptions(values) {
  return {
    ids: values.ids,
    native: values.native,
    pretty: values.pretty,
    allowUnlabelled: values['allow-unlabelled'],
    ignoreBlockers: values['ignore-blockers'],
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      ids: { type: 'string' },
      pretty: { type: 'boolean', default: false },
      native: { type: 'boolean', default: true },
      'allow-unlabelled': { type: 'boolean', default: false },
      'ignore-blockers': { type: 'boolean', default: false },
    },
    // Required for `--no-native` to parse.
    allowNegative: true,
    allowPositionals: false,
  });

  if (!values.ids) {
    process.stderr.write(HELP);
    throw new Error('[resolve-stories] --ids <n,n,...> is required');
  }

  // stdout is a JSON stream.
  routeAllOutputToStderr();

  return runResolveStories(toRunOptions(values), resolveStoriesProvider());
}

runAsCli(import.meta.url, main, {
  source: 'resolve-stories',
  propagateExitCode: true,
  usage: HELP,
});
